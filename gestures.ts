// Fingers on a screen's picture that point where they touch (`trackpad.ts` is the other way): a tap clicks, a tap and a
// tap held drags, a long press clicks right, two fingers scroll or zoom, one finger moves the zoomed picture, else the
// pointer. A state machine without a page: it takes fingers and times, and says what to do.

/** A point on the page, in its pixels. */
export type Point = { readonly x: number; readonly y: number };

/** What a gesture asks for. */
export type Act =
	| { readonly do: "tap"; readonly at: Point; readonly clicks: number }
	| { readonly do: "right"; readonly at: Point }
	| { readonly do: "move"; readonly at: Point }
	| { readonly do: "down" | "drag" | "up"; readonly at: Point }
	| { readonly do: "scroll"; readonly at: Point; readonly dx: number; readonly dy: number }
	| { readonly do: "pan"; readonly dx: number; readonly dy: number }
	| { readonly do: "zoom"; readonly from: Point; readonly to: Point; readonly scale: number };

/** How far a finger moves before it is no tap, how long it rests to click right, how soon a second tap follows. */
const SLOP = 10;
export const LONG_MS = 500;
const DOUBLE_MS = 350;

/** How much two fingers spread or close before they zoom instead of scrolling. */
const SPREAD = 0.12;

type State =
	| { readonly kind: "none" }
	| { readonly kind: "resting"; readonly start: Point; readonly again: boolean }
	| { readonly kind: "one"; readonly last: Point }
	| { readonly kind: "dragging" }
	| ({ readonly kind: "two" } & Two)
	// A right click was made, or fingers are leaving: nothing until all are up.
	| { readonly kind: "done" };

/** Two fingers: the middle of them, how far apart they are, and what they do once that is known. */
export type Two = { readonly middle: Point; readonly distance: number; readonly mode?: "scroll" | "zoom" };

/** Fingers `a` and `b` as two that begin. */
export function spread([a, b]: readonly [Point, Point]): Two {
	return { middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, apart(a, b)) };
}

/** What two fingers do that were `before` and are `now`; none while they have hardly moved. */
export function modeOf(before: Two, now: Two): "scroll" | "zoom" | undefined {
	if (Math.abs(now.distance / before.distance - 1) > SPREAD) return "zoom";
	return apart(now.middle, before.middle) > SLOP ? "scroll" : undefined;
}

/** The fingers down and what they are doing. */
export class Gestures {
	readonly #act: (act: Act) => void;
	/** Whether one finger moves the picture (it is zoomed) instead of the pointer. */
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
			this.#state = { kind: "two", ...this.#pair() };
		}
	}

	/** The finger has rested for `LONG_MS`: call it that long after a `down`. */
	rested(): void {
		if (this.#state.kind !== "resting") return;
		this.#act({ do: "right", at: this.#state.start });
		this.#state = { kind: "done" };
	}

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
				} else {
					this.#state = { kind: "one", last: state.start };
					this.#one(state.start, at);
				}
				return;
			case "one":
				this.#one(state.last, at);
				return;
			case "dragging":
				this.#act({ do: "drag", at });
				return;
			case "two":
				this.#two(state);
				return;
		}
	}

	up(id: number, at: Point, time: number): void {
		if (!this.#fingers.delete(id)) return;
		const state = this.#state;
		if (state.kind === "resting") {
			const clicks = state.again ? Math.min((this.#lastTap?.clicks ?? 0) + 1, 3) : 1;
			this.#lastTap = { at: state.start, time, clicks };
			this.#act({ do: "tap", at: state.start, clicks });
		} else {
			this.#lastTap = undefined;
			if (state.kind === "dragging") this.#act({ do: "up", at });
		}
		this.#state = this.#fingers.size === 0 ? { kind: "none" } : { kind: "done" };
	}

	/** The system took the fingers away: what was held is let go. */
	cancel(): void {
		if (this.#state.kind === "dragging") this.#act({ do: "up", at: this.#only() });
		this.#fingers.clear();
		this.#state = { kind: "none" };
		this.#lastTap = undefined;
	}

	#one(from: Point, to: Point): void {
		if (this.#pans()) this.#act({ do: "pan", dx: to.x - from.x, dy: to.y - from.y });
		else this.#act({ do: "move", at: to });
		this.#state = { kind: "one", last: to };
	}

	#two(before: Extract<State, { kind: "two" }>): void {
		const { middle, distance } = this.#pair();
		const mode = before.mode ?? modeOf(before, { middle, distance });
		if (mode === undefined) return;
		if (mode === "zoom") {
			this.#act({ do: "zoom", from: before.middle, to: middle, scale: distance / before.distance });
		}
		// The page follows the fingers: they move up to see what is below.
		else this.#act({ do: "scroll", at: middle, dx: before.middle.x - middle.x, dy: before.middle.y - middle.y });
		this.#state = { kind: "two", middle, distance, mode };
	}

	#pair(): Two {
		return spread([...this.#fingers.values()] as [Point, Point]);
	}

	/** Where the first finger is. */
	#only(): Point {
		return [...this.#fingers.values()][0]!;
	}
}

export function apart(a: Point, b: Point): number {
	return Math.hypot(a.x - b.x, a.y - b.y);
}

/** How the picture is magnified in its pane: its zoom, and its shift from the middle in the page's pixels. */
export type Zoom = { readonly scale: number; readonly x: number; readonly y: number };

export const UNZOOMED: Zoom = { scale: 1, x: 0, y: 0 };

const ZOOM_MAX = 8;

type Size = { readonly width: number; readonly height: number };

/** `zoom` kept so that `picture` (as large as unzoomed) covers `pane` where it is larger, and is centred where not. */
export function keptIn(zoom: Zoom, picture: Size, pane: Size): Zoom {
	const scale = Math.min(Math.max(zoom.scale, 1), ZOOM_MAX);
	const most = (length: number, room: number) => Math.max(0, (length * scale - room) / 2);
	const held = (shift: number, limit: number) => Math.min(Math.max(shift, -limit), limit);
	return {
		scale,
		x: held(zoom.x, most(picture.width, pane.width)),
		y: held(zoom.y, most(picture.height, pane.height)),
	};
}

/** `zoom` after two fingers moved from `from` to `to` (from the pane's middle) and spread by `scale`. */
export function pinched(zoom: Zoom, from: Point, to: Point, scale: number): Zoom {
	const next = Math.min(Math.max(zoom.scale * scale, 1), ZOOM_MAX);
	const grown = next / zoom.scale;
	return { scale: next, x: to.x - (from.x - zoom.x) * grown, y: to.y - (from.y - zoom.y) * grown };
}

/** How near the edge of the pane the pointer comes before a zoomed picture moves along, as a part of the pane. */
const EDGE = 0.15;

/** `zoom` moved just so far that `spot` of `picture` is not at the edge of `pane`: the picture follows the pointer. */
export function followed(zoom: Zoom, spot: Point, picture: Size, pane: Size): Zoom {
	const along = (shift: number, at: number, length: number, room: number) => {
		const from = (at - 0.5) * length * zoom.scale + shift;
		const most = room * (0.5 - EDGE);
		return shift + Math.min(Math.max(from, -most), most) - from;
	};
	const moved = {
		scale: zoom.scale,
		x: along(zoom.x, spot.x, picture.width, pane.width),
		y: along(zoom.y, spot.y, picture.height, pane.height),
	};
	return keptIn(moved, picture, pane);
}
