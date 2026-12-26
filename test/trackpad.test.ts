// Fingers on a trackpad become what the person means: the pointer goes from where it is, a tap clicks, one that rests or
// follows a tap drags, two and three have buttons of their own, and nobody's finger leaves a button down.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { type PadAct, Trackpad } from "../trackpad.ts";

let acts: PadAct[];
let pad: Trackpad;
beforeEach(() => {
	acts = [];
	pad = new Trackpad((act) => acts.push(act));
});

const at = (x: number, y: number) => ({ x, y });
const kinds = () => acts.map((act) => act.do);
/** How far the pointer went by all moves. */
const way = () => acts.reduce((sum, act) => sum + (act.do === "by" ? act.dx : 0), 0);
/** A tap of finger `id` at `time`. */
const tap = (time: number, ...ids: number[]) => {
	for (const id of ids) pad.down(id, at(id * 50, 10), time);
	for (const id of ids) pad.up(id, time + 80);
};

describe("one finger", () => {
	it("moves the pointer as it goes, slowly just as far and fast farther", () => {
		pad.down(1, at(10, 10), 0);
		for (let turn = 1; turn <= 20; turn++) pad.move(1, at(10 + turn, 10), turn * 50);
		const slow = way();
		assert.ok(slow > 11 && slow < 15, String(slow));
		pad.up(1, 1100);
		acts = [];
		pad.down(1, at(10, 10), 2000);
		for (let turn = 1; turn <= 5; turn++) pad.move(1, at(10 + turn * 40, 10), 2000 + turn * 16);
		assert.ok(way() > 160 * 2, String(way()));
		assert.deepEqual(new Set(kinds()), new Set(["by"]));
	});

	it("clicks when it taps, a little trembling included, and counts what follows", () => {
		pad.down(1, at(10, 10), 0);
		pad.move(1, at(13, 12), 30);
		pad.up(1, 80);
		tap(200, 1);
		tap(5000, 1);
		assert.deepEqual(acts, [
			{ do: "click", button: 0, clicks: 1 },
			{ do: "click", button: 0, clicks: 2 },
			{ do: "click", button: 0, clicks: 1 },
		]);
	});

	it("drags once it rested, and right after a tap, until it lifts", () => {
		pad.down(1, at(10, 10), 0);
		pad.rested(500);
		pad.move(1, at(30, 10), 700);
		pad.up(1, 800);
		assert.deepEqual(kinds(), ["hold", "by", "release"]);
		acts = [];
		tap(2000, 1);
		pad.down(1, at(10, 10), 2200);
		pad.move(1, at(30, 10), 2230);
		pad.move(1, at(40, 10), 2260);
		pad.up(1, 2300);
		assert.deepEqual(kinds(), ["click", "hold", "by", "release"]);
	});

	it("lets go of what it dragged when the system takes it away, and keeps it whatever other fingers do", () => {
		pad.down(1, at(10, 10), 0);
		pad.rested(500);
		pad.down(2, at(90, 10), 600);
		pad.move(2, at(90, 90), 620);
		pad.up(2, 640);
		pad.move(1, at(20, 10), 660);
		assert.deepEqual(kinds(), ["hold", "by"]);
		pad.cancel();
		assert.deepEqual(kinds(), ["hold", "by", "release"]);
		tap(5000, 1);
		assert.equal(kinds().at(-1), "click");
	});
});

describe("a finger that holds still", () => {
	it("holds the button though it trembled first, and not before it is still", () => {
		pad.down(1, at(100, 100), 0);
		// Farther than a tap allows: the pointer went a little.
		for (const [turn, x] of [104, 109, 112, 111].entries()) pad.move(1, at(x, 101), 40 + turn * 60);
		pad.move(1, at(103, 101), 290);
		assert.equal(pad.rested(350), true, "it moved a moment ago");
		assert.equal(kinds().includes("hold"), false);
		pad.move(1, at(104, 102), 380);
		assert.equal(pad.rested(450), false);
		assert.equal(kinds().at(-1), "hold");
		pad.move(1, at(160, 102), 500);
		pad.up(1, 600);
		assert.deepEqual(kinds().slice(-3), ["hold", "by", "release"]);
	});

	it("only moves the pointer when it goes on slowly, or stops far from where it came down", () => {
		pad.down(1, at(100, 100), 0);
		for (let turn = 1; turn <= 40; turn++) {
			pad.move(1, at(100 + turn * 1.5, 100), turn * 20);
			if (turn >= 17) assert.equal(pad.rested(turn * 20 + 1), turn * 1.5 <= 16);
		}
		assert.equal(pad.rested(2000), false);
		assert.equal(kinds().includes("hold"), false);
	});
});

describe("more fingers", () => {
	it("tap for the right button and the middle one, in whatever order they lift", () => {
		tap(0, 1, 2);
		tap(1000, 3, 2, 1);
		assert.deepEqual(acts, [
			{ do: "click", button: 1, clicks: 1 },
			{ do: "click", button: 2, clicks: 1 },
		]);
		acts = [];
		// Four mean nothing, and neither do two that stay.
		tap(2000, 1, 2, 3, 4);
		pad.down(1, at(10, 10), 3000);
		pad.down(2, at(60, 10), 3010);
		pad.rested(3500);
		pad.up(1, 3800);
		pad.up(2, 3810);
		assert.deepEqual(acts, []);
	});

	it("scroll or have the picture, also from one that moved already, and the one that stays does nothing", () => {
		pad.down(1, at(10, 100), 0);
		pad.move(1, at(30, 100), 20);
		pad.down(2, at(130, 100), 40);
		acts = [];
		for (let turn = 1; turn <= 4; turn++) {
			pad.move(1, at(30, 100 - turn * 10), 40 + turn * 20);
			pad.move(2, at(130, 100 - turn * 10), 40 + turn * 20);
			pad.frame();
		}
		assert.deepEqual(new Set(kinds()), new Set(["scroll"]));
		assert.equal(
			acts.reduce((sum, act) => sum + (act.do === "scroll" ? act.dy : 0), 0),
			40,
		);
		pad.up(1, 200);
		acts = [];
		pad.move(2, at(10, 10), 220);
		pad.frame();
		pad.up(2, 240);
		assert.deepEqual(acts, []);
		pad.down(1, at(100, 100), 1000);
		pad.down(2, at(140, 100), 1000);
		pad.move(2, at(200, 100), 1020);
		pad.frame();
		pad.move(2, at(200, 180), 1040);
		pad.frame();
		pad.up(2, 1060);
		// The one that stays has the picture until it leaves too; the next touch is the pointer's again.
		pad.move(1, at(90, 90), 1080);
		pad.up(1, 1100);
		assert.deepEqual(kinds(), ["zoom", "zoom", "zoom", "leave"]);
		assert.deepEqual(acts[2], { do: "zoom", begins: true, from: at(100, 100), to: at(90, 90), scale: 1 });
		pad.down(1, at(100, 100), 2000);
		pad.move(1, at(120, 100), 2020);
		pad.move(1, at(130, 100), 2040);
		assert.equal(kinds().at(-1), "by");
	});
});
