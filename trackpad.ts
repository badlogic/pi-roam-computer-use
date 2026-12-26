// Fingers on the picture as on a trackpad: they move the pointer from where it is, wherever they touch, and tap, drag and
// scroll there. One finger moves it, a tap clicks, one that rests first or comes right after a tap drags; two fingers
// scroll or zoom, and tap for the right button, three for the middle one. A state machine without a page, as
// `gestures.ts`: it takes fingers and times, and says what to do.

import { LONG_MS, type Point } from "./gestures.ts";
import type { MouseButton } from "./screen-input.ts";
import { apart, type TwoAct, TwoFingers } from "./two-fingers.ts";

/** What fingers ask for; all but `zoom` where the pointer is, scrolling too. */
export type PadAct =
	/** Moves the pointer by so many of the page's pixels. */
	| { readonly do: "by"; readonly dx: number; readonly dy: number }
	| { readonly do: "click"; readonly button: MouseButton; readonly clicks: number }
	/** The left button goes down, or up. */
	| { readonly do: "hold" | "release" }
	| TwoAct
	/** The fingers let go of the picture. */
	| { readonly do: "leave" };

/** How far fingers move before it is no tap, how long one takes at most, and how soon another counts with it. */
const SLOP = 8;
const TAP_MS = 300;
const AGAIN_MS = 300;

/** How much farther the pointer goes than a fast finger: this much for each pixel a millisecond, up to the most. */
const FASTER = 0.9;
const FASTEST = 3;

/** The buttons a tap of one, two and three fingers presses. */
const TAPS: readonly MouseButton[] = [0, 1, 2];

type State =
	| { readonly kind: "none" }
	/** Fingers that have not moved yet: a tap of so many, a drag if it rests or comes `again`, or the start of either below. */
	| { readonly kind: "resting"; readonly since: number; readonly most: number; readonly again: boolean }
	| { readonly kind: "moving" }
	/** The left button is down, for as long as finger `by` is. */
	| { readonly kind: "dragging"; readonly by: number }
	| { readonly kind: "two"; readonly fingers: TwoFingers }
	/** One of two that had the picture stays: it goes on moving it, since it was at `start`. */
	| { readonly kind: "panning"; readonly start: Point; readonly begins: boolean }
	/** One of two left that scrolled: the other does nothing, but may get company again. */
	| { readonly kind: "left" }
	/** Fingers are leaving, or there are more than mean anything: nothing until all are up. */
	| { readonly kind: "done" };

type Finger = { readonly from: Point; readonly at: Point; readonly time: number };

/** The fingers down and what they are doing. */
export class Trackpad {
	readonly #act: (act: PadAct) => void;
	readonly #fingers = new Map<number, Finger>();
	#state: State = { kind: "none" };
	#lastTap: { readonly time: number; readonly clicks: number } | undefined;

	constructor(act: (act: PadAct) => void) {
		this.#act = act;
	}

	down(id: number, at: Point, time: number): void {
		this.#fingers.set(id, { from: at, at, time });
		const count = this.#fingers.size;
		const state = this.#state;
		if (state.kind === "none") {
			const again = this.#lastTap !== undefined && time - this.#lastTap.time < AGAIN_MS;
			this.#state = { kind: "resting", since: time, most: 1, again };
		} else if (state.kind === "resting") {
			this.#state = count > TAPS.length ? { kind: "done" } : { ...state, most: Math.max(state.most, count) };
		} else if ((state.kind === "moving" || state.kind === "left") && count === 2) this.#two("at");
		else if (state.kind === "panning" && count === 2) this.#two("at", true);
		// A drag stays its finger's, whatever else touches the picture.
		else if (state.kind !== "dragging") {
			this.#leave();
			this.#state = { kind: "done" };
		}
	}

	/** One finger has rested for `LONG_MS`: call it that long after each `down`. */
	rested(): void {
		if (this.#state.kind === "resting" && this.#state.most === 1) this.#hold();
	}

	/** A finger moved. Two of them count together, at the next `frame`: each comes in an event of its own. */
	move(id: number, at: Point, time: number): void {
		const finger = this.#fingers.get(id);
		if (finger === undefined) return;
		this.#fingers.set(id, { ...finger, at, time });
		const state = this.#state;
		switch (state.kind) {
			case "resting":
				if (apart(finger.from, at) >= SLOP) this.#begin(state);
				return;
			case "moving":
				this.#by(finger, at, time);
				return;
			case "panning":
				this.#act({ do: "zoom", begins: state.begins, from: state.start, to: at, scale: 1 });
				this.#state = { ...state, begins: false };
				return;
			case "dragging":
				if (id === state.by) this.#by(finger, at, time);
				return;
		}
	}

	/** Everything that moved is told: call it once for each picture the page draws, while fingers move. */
	frame(): void {
		if (this.#state.kind !== "two" || this.#fingers.size !== 2) return;
		const act = this.#state.fingers.at(this.#places("at"));
		if (act !== undefined) this.#act(act);
	}

	up(id: number, time: number): void {
		if (!this.#fingers.has(id)) return;
		this.frame();
		this.#fingers.delete(id);
		const state = this.#state;
		const isLast = this.#fingers.size === 0;
		if (state.kind === "dragging") {
			if (id !== state.by) return;
			this.#act({ do: "release" });
		} else if (state.kind === "resting") {
			if (!isLast) return;
			this.#tap(state, time);
		}
		if (state.kind !== "resting") this.#lastTap = undefined;
		const goesOn = this.#fingers.size === 1 && this.#hasPicture();
		if (!goesOn) this.#leave();
		if (isLast) this.#state = { kind: "none" };
		else if (goesOn) this.#state = { kind: "panning", start: [...this.#fingers.values()][0]!.at, begins: true };
		else if (this.#fingers.size === 1 && (state.kind === "two" || state.kind === "left"))
			this.#state = { kind: "left" };
		else this.#state = { kind: "done" };
	}

	/** The system took the fingers away: what was held is let go. */
	cancel(): void {
		if (this.#state.kind === "dragging") this.#act({ do: "release" });
		this.#leave();
		this.#fingers.clear();
		this.#state = { kind: "none" };
		this.#lastTap = undefined;
	}

	#tap({ since, most, again }: Extract<State, { kind: "resting" }>, time: number): void {
		const clicks = again && most === 1 ? Math.min(this.#lastTap!.clicks + 1, 3) : 1;
		this.#lastTap = undefined;
		if (time - since > Math.max(TAP_MS, most === 1 ? LONG_MS : 0)) return;
		this.#act({ do: "click", button: TAPS[most - 1]!, clicks });
		if (most === 1) this.#lastTap = { time, clicks };
	}

	/** Fingers that rested move now: as many as are down say what it is. */
	#begin({ again, most }: Extract<State, { kind: "resting" }>): void {
		// One of them has left already: what is still down moves nothing.
		if (this.#fingers.size < most) this.#state = { kind: "done" };
		// From where they came down: what they did until now is a part of it.
		else if (this.#fingers.size === 2) this.#two("from");
		else if (this.#fingers.size > 2) this.#state = { kind: "done" };
		else if (again) this.#hold();
		else this.#state = { kind: "moving" };
	}

	#hold(): void {
		this.#act({ do: "hold" });
		this.#state = { kind: "dragging", by: [...this.#fingers.keys()][0]! };
	}

	/** Moves the pointer as `before` moved to `at`: farther the faster it was, so that both a letter and a corner are near. */
	#by(before: Finger, at: Point, time: number): void {
		const speed = apart(before.at, at) / Math.max(1, time - before.time);
		const farther = Math.min(1 + speed * FASTER, FASTEST);
		this.#act({ do: "by", dx: (at.x - before.at.x) * farther, dy: (at.y - before.at.y) * farther });
	}

	/** Two fingers begin, from where they are or came down. */
	#two(which: "at" | "from", freely = false): void {
		this.#state = { kind: "two", fingers: new TwoFingers(this.#places(which), freely) };
	}

	#hasPicture(): boolean {
		const state = this.#state;
		return state.kind === "panning" || (state.kind === "two" && state.fingers.zooms);
	}

	#leave(): void {
		if (this.#hasPicture()) this.#act({ do: "leave" });
	}

	/** Where the two fingers are, or came down. */
	#places(which: "at" | "from"): readonly [Point, Point] {
		const [a, b] = [...this.#fingers.values()] as [Finger, Finger];
		return [a[which], b[which]];
	}
}
