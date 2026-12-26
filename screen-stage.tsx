// The picture of a screen and everything the person does on it: mouse and wheel, touch, keys and text. Text comes through
// a field no one sees, where umlauts, dead keys, emoji, dictation and a phone's keyboard end up as what they write.

import {
	type ClipboardEvent,
	type FormEvent,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	type RefObject,
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type Act, Gestures, LONG_MS, type Point } from "./gestures.ts";
import styles from "./screen.module.css";
import { drawPointer, OwnPointer } from "./screen-cursors.tsx";
import {
	forWindows,
	keyRecord,
	letGo,
	type MouseButton,
	moveTo,
	press,
	pressKey,
	type Spot,
	scrollBy,
	shortcut,
} from "./screen-input.ts";
import type { Size } from "./screen-session.ts";
import { HOLD_MS, type PadAct, Trackpad } from "./trackpad.ts";
import { ZoomedPicture } from "./zoomed-picture.ts";

/** Keys held on the page's own key row: added to the next key, letter or click, then let go. */
export type HeldKeys = { readonly value: number; clear(): void };

/** How soon and how near a click follows another to count as a double click. */
const DOUBLE_MS = 400;
const DOUBLE_PX = 5;

/** The mouse's buttons, by the browser's bit of each (`PointerEvent.buttons`). */
const BUTTONS: readonly (readonly [bit: number, button: MouseButton])[] = [
	[1, 0],
	[2, 1],
	[4, 2],
];

/** How long the others see where a finger touched. */
const TOUCHED_MS = 3000;

/** In the field at all times, so that a phone's keyboard has something to delete. */
const FILLER = "\u200b";

/**
 * The canvas of a screen `size` large, and the hands on it. `input` sends a record, `type` a text, `point` says where the person points
 * whether they control it or not, `resized` that it shows larger. `over` lies on the picture and moves with it, given how
 * much it is zoomed.
 */
/** So long after the person moved it their pointer is where they put it, whatever the computer says. */
const OWN_MS = 800;

/** How often it is looked again whether a finger that trembled holds still now. */
const LOOK_MS = 50;

/** What others do with the picture. */
export type StageHandle = {
	/** Fills the height with it, or shows all of it again. */
	fit(): void;
	isFitted(): boolean;
	/** The computer's own pointer is at `at` now, and looks like `shape`. */
	moved(at: Spot, shape: string): void;
	/** Presses the left button where the pointer is, or lets it go. */
	hold(isDown: boolean): void;
};

export function ScreenStage({
	canvas,
	field,
	size,
	mayUse,
	controls,
	held,
	use,
	input,
	type,
	point,
	resized,
	label,
	alone,
	over,
	isTrackpad,
	windows,
	caret,
	handle,
	near,
	isHeld,
}: {
	readonly canvas: RefObject<HTMLCanvasElement | null>;
	readonly field: RefObject<HTMLTextAreaElement | null>;
	readonly size: Size | undefined;
	/** The person may work it: what they do in the picture takes the control of it (`use`). */
	readonly mayUse: boolean;
	/** They control it, or it is on its way. */
	readonly controls: boolean;
	readonly held: HeldKeys;
	readonly use: () => void;
	readonly input: (record: Uint8Array) => void;
	readonly type: (text: string) => void;
	readonly point: (at: Spot | undefined) => void;
	readonly resized: () => void;
	readonly label: string;
	/** Nobody else controls it: the pointer in the picture is the person's own. */
	readonly alone: boolean;
	readonly over: ReactNode;
	/** Fingers move the pointer from where it is, instead of pointing where they touch; once the person controls it. */
	readonly isTrackpad: boolean;
	/** The computer runs Windows. */
	readonly windows: boolean;
	readonly handle: Ref<StageHandle>;
	/** The left button is held by a button of the page, until that is pressed again. */
	readonly isHeld: boolean;
	/** The pointer is at this place of the page now. */
	readonly near: (at: Point) => void;
	/** Where the text cursor is, where it is known. */
	readonly caret: Spot | undefined;
}) {
	const stage = useRef<HTMLDivElement>(null);
	const picture = useRef<HTMLDivElement>(null);
	/** Where the person's pointer is, by the last they did here; drawn while fingers move it. */
	const pointer = useRef<Spot>({ x: 0.5, y: 0.5 });
	const ownMove = useRef(Number.NEGATIVE_INFINITY);
	const drawnPointer = useRef<HTMLDivElement>(null);
	const fingersDown = useRef(new Set<number>());
	/** Where they clicked last: what they type goes there. */
	const clicked = useRef<Spot>(undefined);
	// A larger zoom shows more of the picture's pixels: the computer sends them, once it rests.
	const rested = useEffectEvent(resized);
	const [zoomed] = useState(
		() =>
			new ZoomedPicture(
				() => (stage.current && picture.current ? { pane: stage.current, picture: picture.current } : undefined),
				() => rested(),
			),
	);
	const fits = useEffectEvent(() => {
		const isTyping = document.activeElement === field.current;
		zoomed.resized(isTyping ? (caret ?? clicked.current ?? pointer.current) : undefined);
	});
	// It went out of sight under the keyboard: so does the picture's place change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: looked at each time the cursor is somewhere else.
	useEffect(() => {
		if (zoomed.isLifted) fits();
	}, [caret?.x, caret?.y]);
	useEffect(() => {
		const observer = new ResizeObserver(() => fits());
		observer.observe(stage.current!);
		return () => {
			observer.disconnect();
			zoomed.close();
		};
	}, [zoomed]);

	useImperativeHandle(
		handle,
		() => ({
			fit: () => zoomed.fit(clicked.current ?? pointer.current),
			isFitted: () => zoomed.isFitted,
			moved: (at, shape) => {
				if (drawnPointer.current !== null) drawnPointer.current.dataset.shape = shape;
				// What it says of the person's own moves comes late: only another's count.
				if (fingersDown.current.size > 0 || performance.now() - ownMove.current < OWN_MS) return;
				pointer.current = at;
				if (drawnPointer.current?.hidden === false) drawPointer(drawnPointer.current, at);
			},
			hold: (isDown) => {
				if (isDown) use();
				input(press(0, isDown, 1, pointer.current));
			},
		}),
		[zoomed, input, use],
	);
	// Upright on a phone it stands higher than the middle: said once its size is known.
	// biome-ignore lint/correctness/useExhaustiveDependencies: another picture's size is another place.
	useLayoutEffect(() => zoomed.placed(), [size?.width, size?.height]);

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
			clicked.current = spot(at);
			input(press(button, true, clicks, spot(at)));
			input(press(button, false, clicks, spot(at)));
		});
	const act = (what: Act) => {
		if (what.do !== "zoom" && what.do !== "leave") use();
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
			case "zoom":
				return zoomed.pinch(what.begins, what.from, what.to, what.scale);
			case "leave":
				return zoomed.leave();
		}
	};
	const [holds, setHolds] = useState(false);
	/** Puts the person's pointer at `at`, there and here. */
	const pointTo = (at: Spot) => {
		pointer.current = at;
		ownMove.current = performance.now();
		drawPointer(drawnPointer.current, at);
		const box = canvas.current!.getBoundingClientRect();
		near({ x: box.left + at.x * box.width, y: box.top + at.y * box.height });
		point(at);
		input(moveTo(at));
	};
	const padAct = (what: PadAct) => {
		if (what.do !== "zoom" && what.do !== "leave") use();
		switch (what.do) {
			case "by": {
				const box = canvas.current!.getBoundingClientRect();
				const along = (from: number, by: number, length: number) =>
					Math.min(Math.max(from + by / Math.max(1, length), 0), 1);
				const { x, y } = pointer.current;
				pointTo({ x: along(x, what.dx, box.width), y: along(y, what.dy, box.height) });
				return zoomed.follow(pointer.current);
			}
			case "click":
				clicked.current = pointer.current;
				return withHeld(() => {
					input(press(what.button, true, what.clicks, pointer.current));
					input(press(what.button, false, what.clicks, pointer.current));
				});
			case "hold":
			case "release":
				// The button beside the keyboard's holds it already.
				if (isHeld) return;
				setHolds(what.do === "hold");
				// Nothing else tells a finger that something is held under it.
				if (what.do === "hold") navigator.vibrate?.(15);
				return input(press(0, what.do === "hold", 1, pointer.current));
			case "scroll":
				return input(scrollBy(what.dx * pixels(), what.dy * pixels(), pointer.current));
			case "zoom":
				return act(what);
			case "leave": {
				zoomed.leave();
				// The picture went on without the pointer: it comes along, or the next move would jump back to it.
				const { current: before } = pointer;
				const at = zoomed.inSight(before);
				if (at.x !== before.x || at.y !== before.y) pointTo(at);
				return;
			}
		}
	};
	/** How far the picture scrolls for a pixel of the page: it follows the finger. */
	const pixels = () => (size === undefined ? 1 : size.width / 2 / canvas.current!.getBoundingClientRect().width);
	const doAct = useRef(act);
	const doPadAct = useRef(padAct);
	const doPans = useRef<() => boolean>(() => false);
	useEffect(() => {
		doAct.current = act;
		doPadAct.current = padAct;
		doPans.current = () => zoomed.zoom.scale > 1 || !mayUse;
	});
	const [gestures] = useState(
		() =>
			new Gestures(
				(what) => doAct.current(what),
				() => doPans.current(),
			),
	);
	const [pad] = useState(() => new Trackpad((what) => doPadAct.current(what)));
	/** Whether the fingers down now are the trackpad's: decided by the first, whatever changes meanwhile. */
	const onPad = useRef(false);
	/** The last thing on the picture was a finger, not a mouse; on a phone it will be one. */
	const [byFinger, setByFinger] = useState(() => matchMedia("(pointer: coarse)").matches);
	const showsPointer = mayUse && isTrackpad && byFinger;
	const pointNowhere = useEffectEvent(() => point(undefined));
	useEffect(() => {
		if (!showsPointer) return;
		setHolds(false);
		// Fingers that are up point nowhere of their own: the pointer stays where they left it, until it is no longer theirs.
		return () => pointNowhere();
	}, [showsPointer]);
	/** Two fingers move in an event each: what they do is worked out once both are heard, as the page draws. */
	const drawing = useRef<number>(undefined);
	const atFrame = () => {
		drawing.current ??= requestAnimationFrame(() => {
			drawing.current = undefined;
			gestures.frame();
			pad.frame();
		});
	};
	const resting = useRef<ReturnType<typeof setTimeout>>(undefined);
	const pointed = useRef<ReturnType<typeof setTimeout>>(undefined);
	/** The mouse's buttons as they were said last, as the browser's bits. */
	const buttonsDown = useRef(0);
	const lastDown = useRef({ at: { x: 0, y: 0 }, time: 0, clicks: 0, button: 0 });

	const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		event.currentTarget.setPointerCapture?.(event.pointerId);
		setByFinger(event.pointerType === "touch");
		if (event.pointerType === "touch") {
			clearTimeout(resting.current);
			clearTimeout(pointed.current);
			// The first finger on the picture. One that is there still was lost somewhere: with it no two would ever be two.
			if (event.isPrimary || fingersDown.current.size === 0) {
				gestures.cancel();
				pad.cancel();
				fingersDown.current.clear();
				onPad.current = mayUse && isTrackpad;
			}
			fingersDown.current.add(event.pointerId);
			if (onPad.current) {
				pad.down(event.pointerId, at, event.timeStamp);
				const look = () => {
					if (pad.rested(performance.now())) resting.current = setTimeout(look, LOOK_MS);
				};
				resting.current = setTimeout(look, HOLD_MS);
				return;
			}
			gestures.down(event.pointerId, at, event.timeStamp);
			resting.current = setTimeout(() => gestures.rested(), LONG_MS);
			point(spot(at));
			return;
		}
		point(spot(at));
		event.preventDefault();
		field.current?.focus({ preventScroll: true });
		use();
		const { current: last } = lastDown;
		const again =
			event.timeStamp - last.time < DOUBLE_MS &&
			event.button === last.button &&
			Math.hypot(at.x - last.at.x, at.y - last.at.y) < DOUBLE_PX;
		const clicks = again ? Math.min(last.clicks + 1, 3) : 1;
		lastDown.current = { at, time: event.timeStamp, clicks, button: event.button };
		pressed(event);
	};
	/**
	 * Presses and lets go what `event` says of the mouse's buttons. A second button down or up while another is held comes as
	 * a move, so only all of them together are true.
	 */
	const pressed = ({ buttons, clientX, clientY }: { buttons: number; clientX: number; clientY: number }) => {
		for (const [bit, button] of BUTTONS) {
			const down = (buttons & bit) !== 0;
			if (down === ((buttonsDown.current & bit) !== 0)) continue;
			input(press(button, down, lastDown.current.clicks, spot({ x: clientX, y: clientY })));
		}
		if (buttons !== 0) clicked.current = spot({ x: clientX, y: clientY });
		buttonsDown.current = buttons;
	};
	const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		if (event.pointerType === "touch") atFrame();
		if (event.pointerType === "touch" && onPad.current) return pad.move(event.pointerId, at, event.timeStamp);
		point(spot(at));
		if (event.pointerType === "touch") gestures.move(event.pointerId, at);
		else {
			pointer.current = spot(at);
			near(at);
			// A button that went down elsewhere and is dragged in here is no press of the picture.
			if (buttonsDown.current !== 0) pressed(event);
			if (controls) input(moveTo(spot(at)));
		}
	};
	const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
		const at = { x: event.clientX, y: event.clientY };
		if (event.pointerType === "touch") {
			clearTimeout(resting.current);
			fingersDown.current.delete(event.pointerId);
			if (onPad.current) return pad.up(event.pointerId, event.timeStamp);
			pointed.current = setTimeout(() => point(undefined), TOUCHED_MS);
			gestures.up(event.pointerId, at, event.timeStamp);
			return;
		}
		pressed(event);
	};
	// React's own wheel listener can't keep the page from scrolling.
	const wheel = useEffectEvent((event: WheelEvent) => {
		// Only passing over it: the page scrolls.
		if (!controls && !event.ctrlKey) return;
		event.preventDefault();
		if (event.ctrlKey) {
			// A trackpad's pinch comes as a wheel with Ctrl.
			return zoomed.wheel({ x: event.clientX, y: event.clientY }, Math.exp(-event.deltaY / 100));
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
		const pressed = windows && ON_MAC ? forWindows(native) : native;
		const record = keyRecord(pressed, down, held.value);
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
		} else type(text);
		event.currentTarget.value = FILLER;
	};
	const pasted = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		event.preventDefault();
		type(event.clipboardData.getData("text/plain"));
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
				pad.cancel();
				fingersDown.current.clear();
				buttonsDown.current = 0;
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
				ref={picture}
				style={{
					// As large as fits the stage both ways: a maximum of its height alone would squash it.
					width: size === undefined ? "100%" : `min(100cqw, ${(100 * size.width) / size.height}cqh)`,
					height: size === undefined ? "100%" : `min(100cqh, ${(100 * size.height) / size.width}cqw)`,
				}}
			>
				<canvas ref={canvas} />
				{over}
				{showsPointer ? <OwnPointer element={drawnPointer} holds={holds || isHeld} /> : null}
			</div>
			<textarea
				aria-label={label}
				autoCapitalize="none"
				autoComplete="off"
				autoCorrect="off"
				className={styles.typed}
				defaultValue={FILLER}
				onBlur={(event) => {
					const { currentTarget: typed } = event;
					// A second mouse button takes the focus from the field: it comes back, and nothing is let go for that.
					if (buttonsDown.current !== 0 && document.hasFocus())
						setTimeout(() => typed.focus({ preventScroll: true }));
					// Off the screen a held key would never come up.
					else input(letGo());
				}}
				onCompositionEnd={(event) => {
					type(event.data);
					event.currentTarget.value = FILLER;
				}}
				onInput={typed}
				onKeyDown={(event) => key(event, true)}
				onKeyUp={(event) => key(event, false)}
				onPaste={pasted}
				readOnly={!mayUse}
				ref={field}
				spellCheck={false}
			/>
		</div>
	);
}

/** Whether this browser runs on a Mac, an iPad or an iPhone: their keyboards have Command. */
const ON_MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
