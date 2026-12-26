// Fingers on a screen's picture that point where they touch (`trackpad.ts` is the other way): a tap clicks, a tap and a
// tap held drags, a long press clicks right, two fingers scroll or zoom, and where the picture is zoomed or only watched any
// fingers move it. A state machine without a page: it takes fingers and times, and says what to do.

import { apart, type TwoAct, TwoFingers } from "./two-fingers.ts";

/** A point on the page, in its pixels. */
export type Point = { readonly x: number; readonly y: number };

/** What a gesture asks for. */
export type Act =
	| { readonly do: "tap"; readonly at: Point; readonly clicks: number }
	| { readonly do: "right"; readonly at: Point }
	| { readonly do: "move"; readonly at: Point }
	| { readonly do: "down" | "drag" | "up"; readonly at: Point }
	| TwoAct
	/** The fingers let go of the picture. */
	| { readonly do: "leave" };

/** How far a finger moves before it is no tap, how long it rests to click right, how soon a second tap follows. */
const SLOP = 10;
export const LONG_MS = 500;
const DOUBLE_MS = 350;

type State =
	| { readonly kind: "none" }
	| { readonly kind: "resting"; readonly start: Point; readonly again: boolean }
	| { readonly kind: "moving" }
	/** One finger has the picture, since it was at `start`: that moves it from its first move on (`begins`). */
	| { readonly kind: "panning"; readonly start: Point; readonly begins: boolean }
	| { readonly kind: "dragging" }
	| { readonly kind: "two"; readonly fingers: TwoFingers }
	/** One of two left that scrolled: the other does nothing, but may get company again. */
	| { readonly kind: "left" }
	/** A right click was made, or something ended: nothing until all are up. */
	| { readonly kind: "done" };

/** The fingers down and what they are doing. */
export class Gestures {
	readonly #act: (act: Act) => void;
	/** Whether fingers move the picture (it is zoomed, or only watched) instead of the pointer. */
	readonly #pans: () => boolean;
	readonly #fingers = new Map<number, Point>();
	#state: State = { kind: "none" };
	#lastTap: { readonly at: Point; readonly time: number; readonly clicks: number } | undefined;

	constructor(act: (act: Act) => void, pans: () => boolean) {
		this.#act = act;
		this.#pans = pans;
	}

	down(id: number, at: Point, time: number): void {
		this.#fingers.set(id, at);
		if (this.#fingers.size === 1) {
			const tap = this.#lastTap;
			const again = tap !== undefined && time - tap.time < DOUBLE_MS && apart(tap.at, at) < 3 * SLOP;
			this.#state = { kind: "resting", start: at, again };
		} else if (this.#fingers.size === 2 && this.#state.kind !== "done") {
			if (this.#state.kind === "dragging") this.#act({ do: "up", at: this.#only() });
			// They have the picture already where one of them did: nothing to scroll in between.
			const freely = this.#state.kind === "panning" || this.#pans();
			this.#state = { kind: "two", fingers: new TwoFingers(this.#both(), freely) };
		}
	}

	/** The finger has rested for `LONG_MS`: call it that long after a `down`. */
	rested(): void {
		if (this.#state.kind !== "resting") return;
		this.#act({ do: "right", at: this.#state.start });
		this.#state = { kind: "done" };
	}

	/** A finger moved. Two of them count together, at the next `frame`: each comes in an event of its own. */
	move(id: number, at: Point): void {
		if (!this.#fingers.has(id)) return;
		this.#fingers.set(id, at);
		const state = this.#state;
		switch (state.kind) {
			case "resting":
				if (apart(state.start, at) < SLOP) return;
				if (state.again) {
					this.#act({ do: "down", at: state.start });
					this.#act({ do: "drag", at });
					this.#state = { kind: "dragging" };
				} else if (this.#pans()) {
					this.#state = { kind: "panning", start: state.start, begins: false };
					this.#act({ do: "zoom", begins: true, from: state.start, to: at, scale: 1 });
				} else {
					this.#state = { kind: "moving" };
					this.#act({ do: "move", at });
				}
				return;
			case "moving":
				this.#act({ do: "move", at });
				return;
			case "panning":
				this.#act({ do: "zoom", begins: state.begins, from: state.start, to: at, scale: 1 });
				this.#state = { ...state, begins: false };
				return;
			case "dragging":
				this.#act({ do: "drag", at });
				return;
		}
	}

	/** Everything that moved is told: call it once for each picture the page draws, while fingers move. */
	frame(): void {
		if (this.#state.kind !== "two" || this.#fingers.size !== 2) return;
		const act = this.#state.fingers.at(this.#both());
		if (act !== undefined) this.#act(act);
	}

	up(id: number, at: Point, time: number): void {
		if (!this.#fingers.has(id)) return;
		this.frame();
		this.#fingers.delete(id);
		const state = this.#state;
		if (state.kind === "resting") {
			const clicks = state.again ? Math.min((this.#lastTap?.clicks ?? 0) + 1, 3) : 1;
			this.#lastTap = { at: state.start, time, clicks };
			this.#act({ do: "tap", at: state.start, clicks });
		} else {
			this.#lastTap = undefined;
			if (state.kind === "dragging") this.#act({ do: "up", at });
			if (this.#fingers.size !== 1) this.#leave();
		}
		if (this.#fingers.size === 0) this.#state = { kind: "none" };
		// The finger that stays goes on with the picture, from where it is.
		else if (this.#fingers.size === 1 && this.#hasPicture()) {
			this.#state = { kind: "panning", start: this.#only(), begins: true };
		} else if (this.#fingers.size === 1 && (state.kind === "two" || state.kind === "left"))
			this.#state = { kind: "left" };
		else this.#state = { kind: "done" };
	}

	/** The system took the fingers away: what was held is let go. */
	cancel(): void {
		if (this.#state.kind === "dragging") this.#act({ do: "up", at: this.#only() });
		this.#leave();
		this.#fingers.clear();
		this.#state = { kind: "none" };
		this.#lastTap = undefined;
	}

	#hasPicture(): boolean {
		const state = this.#state;
		return state.kind === "panning" || (state.kind === "two" && state.fingers.zooms);
	}

	#leave(): void {
		if (this.#hasPicture()) this.#act({ do: "leave" });
	}

	#both(): readonly [Point, Point] {
		return [...this.#fingers.values()] as [Point, Point];
	}

	/** Where the first finger is. */
	#only(): Point {
		return [...this.#fingers.values()][0]!;
	}
}
