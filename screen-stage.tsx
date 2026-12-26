// The picture of a screen and everything the person does on it: mouse and wheel, touch, keys and text. Text comes through
// a field no one sees, where umlauts, dead keys, emoji, dictation and a phone's keyboard end up as what they write.

import {
	type ClipboardEvent,
	type FormEvent,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";
import { type Act, Gestures, keptIn, LONG_MS, type Point, pinched, UNZOOMED, type Zoom } from "./gestures.ts";
import styles from "./screen.module.css";
import {
	type KeyLike,
	keyRecord,
	letGo,
	type MouseButton,
	moveTo,
	press,
	pressKey,
	type Spot,
	scrollBy,
	shortcut,
	typeText,
} from "./screen-input.ts";
import type { Size } from "./screen-session.ts";

/** Keys held on the page's own key row: added to the next key, letter or click, then let go. */
export type HeldKeys = { readonly value: number; clear(): void };

/** How soon and how near a click follows another to count as a double click. */
const DOUBLE_MS = 400;
const DOUBLE_PX = 5;

/** How long the others see where a finger touched. */
const TOUCHED_MS = 3000;

/** In the field at all times, so that a phone's keyboard has something to delete. */
const FILLER = "\u200b";

/**
 * The canvas of a screen `size` large, and the hands on it. `input` sends a record, `point` says where the person points
 * whether they control it or not, `resized` that it shows larger. `over` lies on the picture and moves with it, given how
 * much it is zoomed.
 */
export function ScreenStage({
	canvas,
	field,
	size,
	controls,
	held,
	input,
	point,
	resized,
	label,
	alone,
	over,
}: {
	readonly canvas: RefObject<HTMLCanvasElement | null>;
	readonly field: RefObject<HTMLTextAreaElement | null>;
	readonly size: Size | undefined;
	readonly controls: boolean;
	readonly held: HeldKeys;
	readonly input: (record: Uint8Array) => void;
	readonly point: (at: Spot | undefined) => void;
	readonly resized: () => void;
	readonly label: string;
	/** Nobody else controls it: the pointer in the picture is the person's own. */
	readonly alone: boolean;
	readonly over: (zoom: number) => ReactNode;
}) {
	const stage = useRef<HTMLDivElement>(null);
	const [zoom, setZoom] = useState<Zoom>(UNZOOMED);
	const changed = useEffectEvent(resized);
	useEffect(() => {
		const observer = new ResizeObserver(() => changed());
		observer.observe(stage.current!);
		return () => observer.disconnect();
	}, []);
	// A larger zoom shows more of the picture's pixels: the computer sends them.
	// biome-ignore lint/correctness/useExhaustiveDependencies: told at each change of the zoom.
	useEffect(() => changed(), [zoom.scale]);

	const spot = ({ x, y }: Point): Spot => {
		const box = canvas.current!.getBoundingClientRect();
		return { x: (x - box.left) / Math.max(1, box.width), y: (y - box.top) / Math.max(1, box.height) };
	};
	/** Runs `act` with the keys held on the key row down. */
	const withHeld = (act: () => void) => {
		const usages = [0xe1, 0xe0, 0xe2, 0xe3].filter((_, bit) => (held.value & (1 << bit)) !== 0);
		for (const usage of usages) input(pressKey(usage, true, 0));
		act();
		for (const usage of usages) input(pressKey(usage, false, 0));
		if (held.value !== 0) held.clear();
	};
	const click = (at: Point, button: MouseButton, clicks: number) =>
		withHeld(() => {
			input(press(button, true, clicks, spot(at)));
			input(press(button, false, clicks, spot(at)));
		});
	const fromMiddle = ({ x, y }: Point): Point => {
		const box = stage.current!.getBoundingClientRect();
		return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
	};
	/** Changes the zoom from what it is by then: fingers move more often than the page draws. */
	const zoomTo = (next: (before: Zoom) => Zoom) => {
		const { offsetWidth: width, offsetHeight: height } = canvas.current!;
		const { clientWidth, clientHeight } = stage.current!;
		setZoom((before) => keptIn(next(before), { width, height }, { width: clientWidth, height: clientHeight }));
	};
	const act = (what: Act) => {
		switch (what.do) {
			case "tap":
				return click(what.at, 0, what.clicks);
			case "right":
				return click(what.at, 1, 1);
			case "move":
			case "drag":
				return input(moveTo(spot(what.at)));
			case "down":
			case "up":
				return input(press(0, what.do === "down", 1, spot(what.at)));
			case "scroll":
				return input(scrollBy(what.dx * pixels(), what.dy * pixels(), spot(what.at)));
			case "pan":
				return zoomTo((before) => ({ ...before, x: before.x + what.dx, y: before.y + what.dy }));
			case "zoom": {
				const [from, to] = [fromMiddle(what.from), fromMiddle(what.to)];
				return zoomTo((before) => pinched(before, from, to, what.scale));
			}
		}
	};
	/** How far the picture scrolls for a pixel of the page: it follows the finger. */
	const pixels = () => (size === undefined ? 1 : size.width / 2 / canvas.current!.getBoundingClientRect().width);
	const doAct = useRef(act);
	const doPans = useRef<() => boolean>(() => false);
	useEffect(() => {
		doAct.current = act;
		doPans.current = () => zoom.scale > 1 || !controls;
	});
	const [gestures] = useState(
		() =>
			new Gestures(
				(what) => doAct.current(what),
				() => doPans.current(),
			),
	);
	const resting = useRef<ReturnType<typeof setTimeout>>(undefined);
	const pointed = useRef<ReturnType<typeof setTimeout>>(undefined);
	const lastDown = useRef({ at: { x: 0, y: 0 }, time: 0, clicks: 0, button: 0 });

	const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		point(spot(at));
		event.currentTarget.setPointerCapture?.(event.pointerId);
		if (event.pointerType === "touch") {
			clearTimeout(resting.current);
			clearTimeout(pointed.current);
			gestures.down(event.pointerId, at, event.timeStamp);
			resting.current = setTimeout(() => gestures.rested(), LONG_MS);
			return;
		}
		event.preventDefault();
		field.current?.focus({ preventScroll: true });
		const button = buttonOf(event.button);
		if (button === undefined) return;
		const { current: last } = lastDown;
		const again =
			event.timeStamp - last.time < DOUBLE_MS &&
			button === last.button &&
			Math.hypot(at.x - last.at.x, at.y - last.at.y) < DOUBLE_PX;
		const clicks = again ? Math.min(last.clicks + 1, 3) : 1;
		lastDown.current = { at, time: event.timeStamp, clicks, button };
		input(press(button, true, clicks, spot(at)));
	};
	const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		point(spot(at));
		if (event.pointerType === "touch") gestures.move(event.pointerId, at);
		else if (controls) input(moveTo(spot(at)));
	};
	const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		if (event.pointerType === "touch") {
			clearTimeout(resting.current);
			pointed.current = setTimeout(() => point(undefined), TOUCHED_MS);
			gestures.up(event.pointerId, at, event.timeStamp);
			return;
		}
		const button = buttonOf(event.button);
		if (button !== undefined) input(press(button, false, lastDown.current.clicks, spot(at)));
	};
	// React's own wheel listener can't keep the page from scrolling.
	const wheel = useEffectEvent((event: WheelEvent) => {
		event.preventDefault();
		if (event.ctrlKey) {
			// A trackpad's pinch comes as a wheel with Ctrl.
			const at = fromMiddle({ x: event.clientX, y: event.clientY });
			return zoomTo((before) => pinched(before, at, at, Math.exp(-event.deltaY / 100)));
		}
		const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
		input(scrollBy(event.deltaX * unit, event.deltaY * unit, spot({ x: event.clientX, y: event.clientY })));
	});
	useEffect(() => {
		const element = stage.current!;
		const listener = (event: WheelEvent) => wheel(event);
		element.addEventListener("wheel", listener, { passive: false });
		return () => element.removeEventListener("wheel", listener);
	}, []);

	const key = (event: KeyboardEvent<HTMLTextAreaElement>, down: boolean) => {
		if (!controls) return;
		const native = event.nativeEvent;
		// Pasting is the browser's: the text comes with it.
		if ((native.metaKey || native.ctrlKey) && native.key.toLowerCase() === "v") return;
		const record = keyRecord(keyOf(native), down, held.value);
		if (record === undefined) return;
		event.preventDefault();
		event.stopPropagation();
		input(record);
		if (down && held.value !== 0 && !native.code.match(/Shift|Control|Alt|Meta/)) held.clear();
	};
	const typed = (event: FormEvent<HTMLTextAreaElement>) => {
		const native = event.nativeEvent as InputEvent;
		if (native.isComposing) return;
		const text = event.currentTarget.value.replaceAll(FILLER, "");
		// Without a key event (a phone's keyboard) a deletion shows only by what is gone.
		if (native.inputType?.startsWith("delete") === true) {
			input(pressKey(0x2a, true, 0));
			input(pressKey(0x2a, false, 0));
		} else if (held.value !== 0 && [...text].length === 1) {
			input(shortcut(held.value, text.toLowerCase()));
			held.clear();
		} else for (const record of typeText(text)) input(record);
		event.currentTarget.value = FILLER;
	};
	const pasted = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		event.preventDefault();
		for (const record of typeText(event.clipboardData.getData("text/plain"))) input(record);
	};
	return (
		<div
			aria-label={label}
			className={styles.stage}
			data-alone={alone}
			data-controls={controls}
			data-screen-stage=""
			onContextMenu={(event) => event.preventDefault()}
			onPointerCancel={() => {
				clearTimeout(resting.current);
				gestures.cancel();
				input(letGo());
			}}
			onPointerDown={pointerDown}
			onPointerLeave={(event) => {
				// A finger that went up pointed there a moment ago: that stays for a while (`TOUCHED_MS`).
				if (event.pointerType !== "touch") point(undefined);
			}}
			onPointerMove={pointerMove}
			onPointerUp={pointerUp}
			ref={stage}
			role="application"
		>
			<div
				className={styles.picture}
				style={{
					// As large as fits the stage both ways: a maximum of its height alone would squash it.
					width: size === undefined ? "100%" : `min(100cqw, ${(100 * size.width) / size.height}cqh)`,
					height: size === undefined ? "100%" : `min(100cqh, ${(100 * size.height) / size.width}cqw)`,
					transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
				}}
			>
				<canvas ref={canvas} />
				{over(zoom.scale)}
			</div>
			<textarea
				aria-label={label}
				autoCapitalize="none"
				autoComplete="off"
				autoCorrect="off"
				className={styles.typed}
				defaultValue={FILLER}
				// Off the screen a held key would never come up.
				onBlur={() => input(letGo())}
				onCompositionEnd={(event) => {
					for (const record of typeText(event.data)) input(record);
					event.currentTarget.value = FILLER;
				}}
				onInput={typed}
				onKeyDown={(event) => key(event, true)}
				onKeyUp={(event) => key(event, false)}
				onPaste={pasted}
				readOnly={!controls}
				ref={field}
				spellCheck={false}
			/>
		</div>
	);
}

/** The protocol's number of a browser's mouse button; none for more than three. */
function buttonOf(button: number): MouseButton | undefined {
	return ([0, 2, 1] as const)[button];
}

function keyOf(event: globalThis.KeyboardEvent): KeyLike {
	return event;
}
