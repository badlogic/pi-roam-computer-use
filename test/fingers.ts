// Fingers for the tests: hands as they are, made up (they drift, one finger does more than the other, each comes in an event
// of its own, 60 to 120 times a second), and those a person recorded (`finger-trace.ts`).

import type { Point } from "../gestures.ts";

/** Where both fingers are at one moment. */
export type Both = readonly [Point, Point];

/** Numbers that look like chance and are the same each time. */
function chance(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648 - 0.5;
	};
}

/**
 * A hand from `start` on for `ms`, `hertz` times a second: its middle goes by `drift`, the fingers' distance grows `scale`
 * times. `uneven` is how much of that the second finger does; both tremble.
 */
export function hand(
	start: Both,
	{
		drift = { x: 0, y: 0 },
		scale = 1,
		uneven = 0.5,
		ms = 400,
		hertz = 60,
		seed = 1,
	}: {
		readonly drift?: Point;
		readonly scale?: number;
		readonly uneven?: number;
		readonly ms?: number;
		readonly hertz?: number;
		readonly seed?: number;
	},
): Both[] {
	const next = chance(seed);
	const steps = Math.round((ms * hertz) / 1000);
	const [a, b] = start;
	const apart = { x: (b.x - a.x) * (scale - 1), y: (b.y - a.y) * (scale - 1) };
	return Array.from({ length: steps }, (_, step) => {
		// Slow, fast, slow.
		const part = (1 - Math.cos((Math.PI * (step + 1)) / steps)) / 2;
		const at = (from: Point, share: number): Point => ({
			x: from.x + (drift.x + apart.x * share) * part + next(),
			y: from.y + (drift.y + apart.y * share) * part + next(),
		});
		return [at(a, uneven - 1), at(b, uneven)];
	});
}

/** One line of a recording: what a finger did, or how the picture was magnified then. */
export type Traced =
	| {
			readonly kind: "down" | "move" | "up" | "cancel";
			readonly finger: number;
			readonly time: number;
			readonly at: Point;
	  }
	| { readonly kind: "zoom"; readonly time: number; readonly scale: number; readonly x: number; readonly y: number };

const KINDS = { d: "down", m: "move", u: "up", c: "cancel" } as const;

/** The recording `text` says, with its sizes. */
export function traceOf(text: string): {
	readonly sizes: { readonly pane: readonly [number, number]; readonly picture: readonly [number, number] };
	readonly events: Traced[];
} {
	const [head, sizes, events] = text.split("\n");
	if (head !== "fingers 1") throw new Error("no recording of fingers");
	const places = new Map<number, Point>();
	let time = 0;
	return {
		sizes: JSON.parse(sizes!),
		events: events!
			.split(";")
			.filter((one) => one !== "")
			.map((one): Traced => {
				const [what, ...rest] = one.split(",");
				const [later, first, second, third] = rest.map(Number) as [number, number, number, number];
				time += later;
				if (what === "z") return { kind: "zoom", time, scale: first, x: second, y: third };
				const finger = Number(what!.slice(1));
				const kind = KINDS[what![0] as keyof typeof KINDS];
				const before = kind === "down" ? { x: 0, y: 0 } : places.get(finger)!;
				const at = { x: before.x + first / 10, y: before.y + second / 10 };
				places.set(finger, at);
				return { kind, finger, time, at };
			}),
	};
}
