// Two fingers of hands as they are: a pinch is a pinch though the hand drifts, a scroll a scroll though the fingers do not
// stay as far apart; and what was between them when they got the picture stays there, whatever the edges take away.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Point } from "../gestures.ts";
import { type TwoAct, TwoFingers } from "../two-fingers.ts";
import { followed, inSight, pinched, type Room, resting, UNZOOMED, type Zoom } from "../zoom.ts";
import { type Both, hand } from "./fingers.ts";

const at = (x: number, y: number): Point => ({ x, y });
/** Thumb and first finger, one above the other; and two beside each other. */
const PINCHING: Both = [at(150, 420), at(210, 330)];
const BESIDE: Both = [at(140, 400), at(215, 385)];

const done = (start: Both, moves: readonly Both[], freely = false): TwoAct[] => {
	const fingers = new TwoFingers(start, freely);
	return moves.flatMap((both) => fingers.at(both) ?? []);
};
const kinds = (acts: readonly TwoAct[]) => [...new Set(acts.map((act) => act.do))];

describe("what two fingers do", () => {
	for (const hertz of [60, 120])
		it(`is a pinch, though the hand drifts or one finger does it all, at ${hertz} Hz`, () => {
			for (const [seed, uneven] of [0.5, 0.7, 1, 0].entries())
				for (const drift of [at(0, 0), at(12, 18), at(-20, 10)])
					for (const scale of [1.8, 2.6, 0.45]) {
						const start: Both = scale < 1 ? [at(80, 560), at(300, 200)] : PINCHING;
						const acts = done(start, hand(start, { drift, scale, uneven, hertz, seed: seed + 1 }));
						assert.deepEqual(kinds(acts), ["zoom"], `${uneven} ${drift.x} ${scale}`);
					}
		});

	it("is scrolling, though the fingers do not stay as far apart, up and down and sideways", () => {
		for (const start of [PINCHING, BESIDE])
			for (const drift of [at(6, 160), at(-10, -220), at(120, 8)])
				for (const scale of [1, 1.12, 0.9])
					assert.deepEqual(kinds(done(start, hand(start, { drift, scale, seed: 3 }))), ["scroll"]);
	});

	it("turns from scrolling into a pinch in its first moments, not later", () => {
		const first = hand(PINCHING, { drift: at(0, 18), ms: 60 });
		const early = [...first, ...hand(first.at(-1)!, { scale: 2 })];
		assert.deepEqual(kinds(done(PINCHING, early)), ["scroll", "zoom"]);
		const long = hand(PINCHING, { drift: at(0, 150) });
		assert.deepEqual(kinds(done(PINCHING, [...long, ...hand(long.at(-1)!, { scale: 2 })])), ["scroll"]);
	});

	it("scrolls all the way the fingers went", () => {
		const moves = hand(BESIDE, { drift: at(0, -200) });
		const way = done(BESIDE, moves).reduce((sum, act) => sum + (act.do === "scroll" ? act.dy : 0), 0);
		assert.ok(Math.abs(way - 200) < 2, String(way));
	});
});

describe("the picture", () => {
	const upright: Room = { pane: { width: 390, height: 640 }, picture: { width: 390, height: 252 } };
	/** Where a point of the picture is in the pane, both from the middle. */
	const shown = (zoom: Zoom, point: Point) => at(point.x * zoom.scale + zoom.x, point.y * zoom.scale + zoom.y);
	const beneath = (zoom: Zoom, point: Point) => at((point.x - zoom.x) / zoom.scale, (point.y - zoom.y) / zoom.scale);

	it("stays under the fingers at every step of a pinch that drifts", () => {
		const start: Both = [at(-40, 30), at(40, -40)];
		let [base, zoom] = [UNZOOMED, UNZOOMED];
		let under: Point | undefined;
		for (const act of done(start, hand(start, { drift: at(15, 20), scale: 3.2, uneven: 0.8, hertz: 120 }))) {
			assert.equal(act.do, "zoom");
			if (act.do !== "zoom") continue;
			if (act.begins) base = zoom;
			under ??= beneath(base, act.from);
			zoom = pinched(base, act.from, act.to, act.scale, upright);
			const now = shown(zoom, under);
			assert.ok(Math.hypot(now.x - act.to.x, now.y - act.to.y) < 1, `${now.x - act.to.x}, ${now.y - act.to.y}`);
		}
		assert.ok(zoom.scale > 2.5);
		// Where it comes to rest is near.
		const rest = resting(zoom, upright);
		assert.ok(Math.hypot(rest.x - zoom.x, rest.y - zoom.y) < 60, JSON.stringify([rest, zoom]));
	});

	it("gives a little at its edges, comes back to the fingers, and rests where it may stay", () => {
		const base: Zoom = { scale: 2, x: 195, y: 0 };
		const beyond = pinched(base, at(0, 0), at(90, 0), 1, upright);
		assert.ok(beyond.x > 195 && beyond.x < 195 + 65, String(beyond.x));
		assert.deepEqual(resting(beyond, upright), base);
		// The way back is the way there: nothing of it was lost at the edge.
		assert.equal(pinched(base, at(0, 0), at(-10, 0), 1, upright).x, 185);
		const small = pinched(UNZOOMED, at(0, 0), at(0, 0), 0.5, upright);
		assert.ok(small.scale < 1 && small.scale > 0.75, String(small.scale));
		// Upright it stands higher than the middle: a third of the empty room is above it.
		const rest = resting(small, upright);
		assert.deepEqual([rest.scale, rest.x], [1, 0]);
		assert.ok(Math.abs((640 - 252) / 2 + rest.y - (640 - 252) / 3) < 0.01, String(rest.y));
		assert.equal(resting({ scale: 99, x: 0, y: 0 }, upright).scale, 8);
	});

	it("follows the pointer only at the edge, no farther than its own, and not after a pinch", () => {
		const room: Room = { pane: { width: 400, height: 600 }, picture: { width: 400, height: 250 } };
		const zoom: Zoom = { scale: 4, x: 0, y: 0 };
		assert.deepEqual(followed(zoom, at(0.55, 0.5), room), zoom);
		// At 0.65 it is 240 from the middle, of 140 it may be: so much farther goes the picture.
		assert.equal(Math.round(followed(zoom, at(0.65, 0.5), room).x), -100);
		assert.equal(followed(zoom, at(1, 0.5), room).x, -600);
		for (const [scale, x, y] of [
			[4, 500, -190],
			[4, -600, 200],
			[1.5, 60, 100],
			[2.2, -240, 25],
		] as const)
			for (const spot of [at(0.5, 0.5), at(0, 1), at(1, 0), at(0.9, 0.8)]) {
				const pinchedTo = resting({ scale, x, y }, room);
				const after = followed(pinchedTo, inSight(pinchedTo, spot, room), room);
				assert.ok(Math.abs(after.x - pinchedTo.x) < 0.01 && Math.abs(after.y - pinchedTo.y) < 0.01);
			}
	});
});
