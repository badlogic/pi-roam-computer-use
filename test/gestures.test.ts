// Fingers become what the person means: a tap, two in a row, a tap held and drawn, a long press, two fingers that scroll
// or spread (`two-fingers.test.ts` has more of those).

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { type Act, Gestures } from "../gestures.ts";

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

	it("moves the pointer; the picture where it is zoomed, from where it came down", () => {
		gestures.down(1, at(0, 0), 0);
		gestures.move(1, at(30, 0));
		gestures.up(1, at(30, 0), 50);
		pans = true;
		gestures.down(1, at(0, 0), 1000);
		gestures.move(1, at(30, 0));
		gestures.move(1, at(30, 20));
		gestures.up(1, at(30, 20), 1100);
		assert.deepEqual(acts, [
			{ do: "move", at: at(30, 0) },
			{ do: "zoom", begins: true, from: at(0, 0), to: at(30, 0), scale: 1 },
			{ do: "zoom", begins: false, from: at(0, 0), to: at(30, 20), scale: 1 },
			{ do: "leave" },
		]);
	});
});

describe("two fingers", () => {
	const both = (y: number, apart: number) => {
		gestures.move(1, at(100 - apart, y));
		gestures.move(2, at(100 + apart, y));
		gestures.frame();
	};

	it("scroll the computer, or have the picture at once where it is zoomed", () => {
		gestures.down(1, at(60, 100), 0);
		gestures.down(2, at(140, 100), 10);
		both(80, 40);
		both(60, 42);
		assert.deepEqual(
			acts.map((act) => act.do),
			["scroll", "scroll"],
		);
		gestures.cancel();
		acts = [];
		pans = true;
		gestures.down(1, at(60, 100), 0);
		gestures.down(2, at(140, 100), 10);
		both(97, 40);
		assert.deepEqual(acts, [{ do: "zoom", begins: true, from: at(100, 100), to: at(100, 97), scale: 1 }]);
	});

	it("leave one behind that goes on with the picture, and pinches again with another", () => {
		pans = true;
		gestures.down(1, at(60, 100), 0);
		gestures.down(2, at(140, 100), 10);
		both(80, 60);
		acts = [];
		gestures.up(1, at(40, 80), 300);
		assert.deepEqual(acts, []);
		gestures.move(2, at(150, 90));
		gestures.move(2, at(110, 10));
		gestures.down(3, at(210, 10), 400);
		gestures.move(3, at(310, 10));
		gestures.frame();
		gestures.up(3, at(310, 10), 500);
		gestures.up(2, at(110, 10), 510);
		assert.deepEqual(acts, [
			{ do: "zoom", begins: true, from: at(160, 80), to: at(150, 90), scale: 1 },
			{ do: "zoom", begins: false, from: at(160, 80), to: at(110, 10), scale: 1 },
			{ do: "zoom", begins: true, from: at(160, 10), to: at(210, 10), scale: 2 },
			{ do: "leave" },
		]);
	});
});
