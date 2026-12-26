// The picture's element as fingers move and magnify it. A finger moves up to 120 times a second: that goes straight to the
// element, at most once for each picture the page draws, and never through React. The computer hears how large the picture is
// once it rests: at each other size its video starts over.

import type { Point } from "./gestures.ts";
import { followed, inSight, pinched, type Room, resting, UNZOOMED, type Zoom } from "./zoom.ts";

/** How long it takes back to where it may stay, and how long it rests before the computer hears its size. */
const BACK_MS = 160;
const RESTED_MS = 250;

/** The picture's element and its pane's; none before React made them. */
type Elements = () => { readonly picture: HTMLElement; readonly pane: HTMLElement } | undefined;

/** One stage's picture. */
export class ZoomedPicture {
	readonly #element: Elements;
	readonly #onRested: () => void;
	#zoom = UNZOOMED;
	/** What it was when the fingers got it; none while they don't have it. */
	#start: Zoom | undefined;
	#frame: number | undefined;
	#rested: ReturnType<typeof setTimeout> | undefined;

	constructor(element: Elements, onRested: () => void) {
		this.#element = element;
		this.#onRested = onRested;
	}

	get zoom(): Zoom {
		return this.#zoom;
	}

	/** Fingers have it: what was at `from` when they got it (`begins`) is at `to`, both on the page. */
	pinch(begins: boolean, from: Point, to: Point, scale: number): void {
		if (begins || this.#start === undefined) this.#start = this.#zoom;
		clearTimeout(this.#rested);
		this.#set(pinched(this.#start, this.#fromMiddle(from), this.#fromMiddle(to), scale, this.#room()));
	}

	/** The fingers left it: it goes where it may stay. */
	leave(): void {
		if (this.#start === undefined) return;
		this.#start = undefined;
		this.#set(resting(this.#zoom, this.#room()), true);
		this.changed();
	}

	/** Magnifies it by `scale` around `at`, as a wheel does. */
	wheel(at: Point, scale: number): void {
		const middle = this.#fromMiddle(at);
		const room = this.#room();
		this.#set(resting(pinched(this.#zoom, middle, middle, scale, room), room));
		this.changed();
	}

	/** Moves along so that `spot` is in sight. */
	follow(spot: Point): void {
		if (this.#start === undefined) this.#set(followed(this.#zoom, spot, this.#room()));
	}

	/** `spot`, or the nearest one in sight. */
	inSight(spot: Point): Point {
		return inSight(this.#zoom, spot, this.#room());
	}

	/** The pane or the picture is another size: the computer hears it, once the fingers left and nothing changes any more. */
	changed(): void {
		clearTimeout(this.#rested);
		this.#rested = setTimeout(() => {
			if (this.#start !== undefined) return;
			this.#set(resting(this.#zoom, this.#room()));
			this.#onRested();
		}, RESTED_MS);
	}

	close(): void {
		clearTimeout(this.#rested);
		if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
		this.#frame = undefined;
	}

	#set(zoom: Zoom, back = false): void {
		if (!back && zoom.scale === this.#zoom.scale && zoom.x === this.#zoom.x && zoom.y === this.#zoom.y) return;
		this.#zoom = zoom;
		const picture = this.#element()?.picture;
		if (picture !== undefined) picture.style.transition = back ? `transform ${BACK_MS}ms ease-out` : "";
		this.#frame ??= requestAnimationFrame(() => {
			this.#frame = undefined;
			this.#draw();
		});
	}

	#draw(): void {
		const picture = this.#element()?.picture;
		if (picture === undefined) return;
		const { scale, x, y } = this.#zoom;
		picture.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
		// The pointers in it stay as large as they are.
		picture.style.setProperty("--zoom", String(scale));
	}

	#room(): Room {
		const { picture, pane } = this.#element()!;
		return {
			pane: { width: pane.clientWidth, height: pane.clientHeight },
			picture: { width: picture.offsetWidth, height: picture.offsetHeight },
		};
	}

	#fromMiddle({ x, y }: Point): Point {
		const box = this.#element()!.pane.getBoundingClientRect();
		return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
	}
}
