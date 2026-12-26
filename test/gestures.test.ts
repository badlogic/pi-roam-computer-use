// Fingers become what the person means: a tap, two in a row, a tap held and drawn, a long press, two fingers that scroll
// or spread; and the zoomed picture stays under the fingers and over its pane.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { type Act, Gestures, keptIn, pinched, UNZOOMED } from "../gestures.ts";

let acts: Act[];
let pans: boolean;
let gestures: Gestures;
beforeEach(() => {
	acts = [];
	pans = false;
	gestures = new Gestures(
		(act) => acts.push(act),
		() => pans,
	);
});

const at = (x: number, y: number) => ({ x, y });

describe("one finger", () => {
	it("taps, a little trembling included, and counts taps that follow at the same place", () => {
		gestures.down(1, at(10, 10), 0);
		gestures.move(1, at(13, 12));
		gestures.up(1, at(13, 12), 80);
		gestures.down(1, at(12, 11), 200);
		gestures.up(1, at(12, 11), 260);
		gestures.down(1, at(12, 11), 2000);
		gestures.up(1, at(12, 11), 2060);
		assert.deepEqual(acts, [
			{ do: "tap", at: at(10, 10), clicks: 1 },
			{ do: "tap", at: at(12, 11), clicks: 2 },
			{ do: "tap", at: at(12, 11), clicks: 1 },
		]);
	});

	it("drags after a tap, and lets go where it lifts or is taken away", () => {
		gestures.down(1, at(10, 10), 0);
		gestures.up(1, at(10, 10), 50);
		gestures.down(1, at(10, 10), 150);
		gestures.move(1, at(50, 10));
		gestures.cancel();
		assert.deepEqual(acts.slice(1), [
			{ do: "down", at: at(10, 10) },
			{ do: "drag", at: at(50, 10) },
			{ do: "up", at: at(50, 10) },
		]);
	});

	it("clicks right when it rests, and does nothing more until it is lifted", () => {
		gestures.down(1, at(10, 10), 0);
		gestures.rested();
		gestures.move(1, at(90, 90));
		gestures.up(1, at(90, 90), 900);
		assert.deepEqual(acts, [{ do: "right", at: at(10, 10) }]);
	});

	it("moves the pointer, or the picture where it is zoomed", () => {
		gestures.down(1, at(0, 0), 0);
		gestures.move(1, at(30, 0));
		pans = true;
		gestures.move(1, at(30, 20));
		assert.deepEqual(acts, [
			{ do: "move", at: at(30, 0) },
			{ do: "pan", dx: 0, dy: 20 },
		]);
	});
});

describe("two fingers", () => {
	const both = (y: number, apart: number) => {
		gestures.move(1, at(100 - apart, y));
		gestures.move(2, at(100 + apart, y));
	};
	beforeEach(() => {
		gestures.down(1, at(60, 100), 0);
		gestures.down(2, at(140, 100), 10);
	});

	it("scroll the way a page follows them, and never zoom once they scroll", () => {
		both(80, 40);
		both(60, 60);
		const moved = acts.reduce((sum, act) => sum + (act.do === "scroll" ? act.dy : Number.NaN), 0);
		assert.equal(moved, 40);
	});

	it("zoom when they spread, and never scroll once they zoom", () => {
		both(100, 80);
		both(60, 80);
		assert.ok(acts.every((act) => act.do === "zoom"));
		const scale = acts.reduce((product, act) => product * (act.do === "zoom" ? act.scale : 1), 1);
		assert.ok(Math.abs(scale - 2) < 0.03, String(scale));
	});

	it("leave no finger behind that clicks", () => {
		both(80, 40);
		acts = [];
		gestures.up(1, at(60, 80), 300);
		gestures.move(2, at(10, 10));
		gestures.up(2, at(10, 10), 400);
		assert.deepEqual(acts, []);
	});
});

describe("the zoom", () => {
	const picture = { width: 400, height: 250 };
	const pane = { width: 400, height: 600 };

	it("keeps what is under the fingers there", () => {
		const zoom = pinched(UNZOOMED, at(50, 20), at(50, 20), 2);
		// A point p of the picture shows at p * scale + shift.
		assert.deepEqual([50 * zoom.scale + zoom.x, 20 * zoom.scale + zoom.y], [50, 20]);
		assert.deepEqual([zoom.x, zoom.y], [-50, -20]);
	});

	it("never leaves the pane's edge bare where the picture is larger, centres it where not, and has its limits", () => {
		assert.deepEqual(keptIn({ scale: 2, x: 900, y: 90 }, picture, pane), { scale: 2, x: 200, y: 0 });
		assert.deepEqual(keptIn({ scale: 0.4, x: 5, y: 5 }, picture, pane), { scale: 1, x: 0, y: 0 });
		assert.equal(keptIn({ scale: 99, x: 0, y: 0 }, picture, pane).scale, 8);
	});
});
