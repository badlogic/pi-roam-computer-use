// The turns at a computer several people control, by the rules `turns.ts` begins with. With a clock of the test's own, and
// a driver that is done with what it gets at once unless the test says otherwise.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { records } from "../protocol.ts";
import { letGo, moveTo, press, pressKey, scrollBy, shortcut, typeText } from "../screen-input.ts";
import { HELD_MS, POINTER_MS, type Seat, Turns, TYPING_MS, WAIT_MS } from "../turns.ts";

const at = { x: 0.5, y: 0.5 };
const [down, up] = [press(0, true, 1, at), press(0, false, 1, at)];
const [tab, tabUp] = [pressKey(0x2b, true, 0), pressKey(0x2b, false, 0)];
const shift = pressKey(0xe1, true, 0);
const move = (x: number) => moveTo({ x, y: 0 });
/** Typing `text`: its record. */
const text = (what: string) => {
	const record = typeText(what);
	assert.ok(record instanceof Uint8Array);
	return record;
};

let turns: Turns;
/** What reached the driver, by whom, and who was told what. */
let done: string[];
let told: string[];
/** What the driver has not done yet, by whom, once the test makes it slow. */
let undone: Map<string, number>;
let isSlow: boolean;
/** Those whose right went. */
let barred: Set<string>;

const NAMES = Object.entries({ down, up, tab, "tab up": tabUp, shift, "let go": letGo() });
function named(bytes: Uint8Array): string {
	if (bytes[0] === 5) return new TextDecoder().decode(bytes.subarray(3));
	const known = NAMES.find(([, one]) => Buffer.compare(one, bytes) === 0);
	return known?.[0] ?? ["", "move", "button", "scroll", "key", "", "shortcut"][bytes[0]!]!;
}

function seat(name: string): Seat {
	return {
		name,
		send: (input) => {
			done.push(`${name} ${named(input)}`);
			if (isSlow && input[0] !== 1) undone.set(name, (undone.get(name) ?? 0) + 1);
		},
		isBusy: () => (undone.get(name) ?? 0) > 0,
		may: () => !barred.has(name),
		dropped: (why, by) => told.push(`${name}: ${why}${by && ` ${by}`}`),
	};
}
let ann: Seat;
let bob: Seat;
beforeEach(() => {
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	[turns, done, told, undone, isSlow, barred] = [new Turns(), [], [], new Map(), false, new Set()];
	[ann, bob] = [seat("ann"), seat("bob")];
	turns.join(ann);
	turns.join(bob);
});
afterEach(() => mock.timers.reset());
const later = (ms: number) => mock.timers.tick(ms);
/** The driver has done all of `one`'s. */
const finish = (one: Seat) => {
	undone.set(one.name, 0);
	turns.done(one);
};
/** `one` clicks where they want to type, and that is long ago. */
const clicked = (one: Seat) => {
	turns.input(one, down);
	turns.input(one, up);
	finish(one);
	later(TYPING_MS);
	done = [];
};
const held = (...buttons: number[]) => ({ buttons: new Set(buttons), keys: new Set<number>() });

describe("a turn", () => {
	it("is a drag's until its end: another's click waits and comes after it, whole", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		turns.input(bob, up);
		later(300);
		assert.deepEqual(done, ["ann down"]);
		turns.input(ann, up);
		assert.deepEqual([done, told], [["ann down", "ann up", "bob down", "bob up"], []]);
	});

	it("is the typist's until they rest: a click in between their words waits for its turn", () => {
		clicked(ann);
		turns.input(ann, text("one"));
		turns.input(bob, down);
		later(TYPING_MS - 300);
		turns.input(ann, text("more"));
		assert.deepEqual(done, ["ann one", "ann more"]);
		later(TYPING_MS);
		assert.deepEqual([done, told], [["ann one", "ann more", "bob down"], []]);
	});

	it("goes on while the driver still types: a long paste holds the others up, and they are told", () => {
		clicked(ann);
		isSlow = true;
		turns.input(ann, text("a long paste"));
		later(5000);
		turns.input(bob, down);
		later(WAIT_MS);
		assert.deepEqual([done, told], [["ann a long paste"], ["bob: types ann"]]);
		turns.input(bob, down);
		finish(ann);
		// Its last letter is a moment old only now.
		assert.equal(done.length, 1);
		later(TYPING_MS);
		assert.deepEqual(done, ["ann a long paste", "bob down"]);
	});

	it("is not held up by a wheel or a moving pointer, however slow the way to the computer is", () => {
		isSlow = true;
		for (let turn = 0; turn < 30; turn++) {
			// Never all done: the next one is on its way before the driver has said so of the last.
			turns.input(ann, scrollBy(0, 5, at));
			turns.input(ann, move(turn / 100));
			later(16);
		}
		turns.input(bob, down);
		assert.deepEqual([done.at(-1), told], ["bob down", []]);
	});

	it("lets the wheel through while another writes, but not behind a long text", () => {
		clicked(ann);
		turns.input(ann, text("one"));
		turns.input(bob, scrollBy(0, 5, at));
		assert.deepEqual(done, ["ann one", "bob scroll"]);
		isSlow = true;
		turns.input(ann, text("a long paste"));
		turns.input(bob, scrollBy(0, 5, at));
		later(WAIT_MS);
		assert.deepEqual([done.length, told], [3, ["bob: types ann"]]);
	});

	it("of the pointer is whoever's moved it last, until it rested, and a drag's as long as it lasts", () => {
		turns.input(ann, move(0.1));
		turns.input(bob, move(0.9));
		later(POINTER_MS + 1);
		turns.input(bob, move(0.8));
		assert.deepEqual(done, ["ann move", "bob move"]);
		turns.input(ann, down);
		turns.input(bob, move(0.1));
		turns.input(ann, move(0.2));
		later(WAIT_MS);
		assert.deepEqual([done.slice(2), told], [["ann down", "ann move"], []]);
	});
});

describe("what waits", () => {
	it("is left out after a second, all of it, and never done later, however late the clock is", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		later(400);
		turns.input(bob, up);
		later(WAIT_MS - 401);
		// The timer is late: a click of more than a second ago is not done, though the drag has ended.
		mock.timers.setTime(Date.now() + 50);
		turns.input(ann, up);
		assert.deepEqual([done.filter((line) => line.startsWith("bob")), told.length], [[], 1]);
	});

	it("is dropped where its person may not control the computer any more", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		barred.add("bob");
		turns.input(ann, up);
		later(WAIT_MS);
		assert.deepEqual([done, told], [["ann down", "ann up"], ["bob: holds ann"]]);
	});

	it("is left out where its page lets go of everything: it lost the focus", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		turns.input(bob, letGo());
		turns.input(ann, up);
		turns.input(bob, text("password"));
		assert.deepEqual(
			[done, told],
			[
				["ann down", "ann up"],
				["bob: holds ann", "bob: click"],
			],
		);
	});

	it("is no more than a hand does in a second, and a press goes with its end", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		for (let turn = 0; turn < 500; turn++) turns.input(bob, scrollBy(0, 1, at));
		turns.input(bob, up);
		turns.input(ann, up);
		assert.deepEqual([done, told], [["ann down", "ann up"], ["bob: holds ann"]]);
	});
});

describe("typing", () => {
	it("goes nowhere after a click that was left out: a password never lands in the field another types in", () => {
		clicked(ann);
		isSlow = true;
		turns.input(ann, text("ann's words"));
		turns.input(bob, down);
		turns.input(bob, up);
		turns.input(bob, text("p"));
		later(WAIT_MS);
		finish(ann);
		later(TYPING_MS);
		for (const letter of "assword") turns.input(bob, text(letter));
		turns.input(bob, pressKey(0x28, true, 0));
		later(10_000);
		turns.input(bob, text("password"));
		assert.deepEqual(done, ["ann ann's words"]);
		assert.deepEqual([told[0], told.at(-1)], ["bob: types ann", "bob: click"]);
		turns.input(bob, down);
		turns.input(bob, up);
		turns.input(bob, text("password"));
		assert.deepEqual(done.slice(1), ["bob down", "bob up", "bob password"]);
	});

	it("goes nowhere before the first click either: that may have been lost on the way to the control", () => {
		for (const input of [text("word"), tab, shortcut(8, "v")]) turns.input(ann, input);
		assert.deepEqual([done, new Set(told)], [[], new Set(["ann: click"])]);
		// What goes to no field needs none.
		turns.input(ann, shift);
		assert.deepEqual(done, ["ann shift"]);
	});

	it("is only for whoever clicked last: the other's click took the place it would go to", () => {
		clicked(ann);
		clicked(bob);
		turns.input(ann, text("word"));
		turns.input(bob, text("word"));
		assert.deepEqual([done, told], [["bob word"], ["ann: click"]]);
	});

	it("needs a click again when the computer did not take the last one: it may be another window's", () => {
		isSlow = true;
		turns.input(ann, down);
		undone.set("ann", 0);
		turns.done(ann, "refused");
		turns.input(ann, up);
		turns.input(ann, text("word"));
		assert.deepEqual(
			[done, told],
			[
				["ann down", "ann let go"],
				["ann: refused", "ann: click"],
			],
		);
	});

	it("needs a click again when the computer came to something of theirs too late", () => {
		clicked(ann);
		isSlow = true;
		turns.input(ann, text("a long paste"));
		turns.input(ann, down);
		undone.set("ann", 0);
		turns.done(ann, "late");
		turns.input(ann, text("word"));
		assert.deepEqual(
			[done, told],
			[
				["ann a long paste", "ann down", "ann let go"],
				["ann: late", "ann: click"],
			],
		);
		// The driver waits for that word, also where nothing is held any more.
		done = [];
		turns.done(ann, "late");
		assert.deepEqual(done, ["ann let go"]);
	});
});

describe("what is held", () => {
	it("comes up by itself when nothing is heard of it, and its person is told", () => {
		for (const held of [down, shift]) {
			done = [];
			turns.input(ann, held);
			later(HELD_MS - 1);
			assert.equal(done.length, 1);
			later(1);
			assert.equal(done.at(-1), "ann let go");
		}
		assert.deepEqual(told, ["ann: expired", "ann: expired"]);
	});

	it("stays while its page says so, and comes up with the first word that it does not hold it", () => {
		turns.input(ann, down);
		for (let turn = 0; turn < 20; turn++) {
			later(1000);
			turns.holding(ann, held(0));
		}
		assert.deepEqual(done, ["ann down"]);
		turns.holding(ann, held(1));
		assert.deepEqual([done.at(-1), told], ["ann let go", ["ann: expired"]]);
	});

	it("is not brought back by something that comes late, whatever the clock's timer did", () => {
		for (const late of [() => turns.input(ann, move(0.5)), () => turns.holding(ann, held(0))]) {
			turns.input(ann, down);
			mock.timers.setTime(Date.now() + HELD_MS);
			late();
			assert.deepEqual(
				done.filter((line) => line !== "ann move"),
				["ann down", "ann let go"],
			);
			done = [];
		}
	});

	it("comes up when its person leaves, and nothing of anyone else's", () => {
		turns.input(ann, down);
		turns.input(bob, down);
		turns.leave(ann);
		turns.leave(ann);
		assert.deepEqual(done, ["ann down", "ann let go", "bob down"]);
	});

	it("ends with a text the driver still types: letting go stops that too", () => {
		clicked(ann);
		isSlow = true;
		turns.input(ann, text("a long paste"));
		turns.input(ann, letGo());
		assert.deepEqual(done, ["ann a long paste", "ann let go"]);
	});
});

describe("whoever is at the computer", () => {
	it("comes first until they rest: what others hold comes up, what they do is left out at once", () => {
		turns.input(ann, down);
		turns.used(true);
		assert.deepEqual([done, told], [["ann down", "ann let go"], ["ann: computer"]]);
		turns.input(ann, up);
		turns.input(ann, down);
		later(60_000);
		assert.deepEqual([done.length, told.length], [2, 2]);
		turns.used(false);
		// They may have clicked somewhere: everyone's typing needs a click again.
		turns.input(ann, text("word"));
		assert.equal(done.length, 2);
		turns.input(ann, down);
		turns.input(ann, up);
		turns.input(bob, down);
		assert.deepEqual(done.slice(2), ["ann down", "ann up", "bob down"]);
	});
});

describe("records", () => {
	it("are read one after the other", () => {
		const all = Buffer.concat([move(0.5), text("word"), shortcut(8, "ü"), tabUp, letGo()]);
		assert.deepEqual(
			records(all).map(({ type }) => type),
			["move", "text", "shortcut", "key", "release"],
		);
	});

	it("are refused when they are none, or too long, or name a button or a key nobody holds", () => {
		const tooLong = new Uint8Array(3 + 20_001);
		tooLong.set([5, 20_001 & 0xff, 20_001 >> 8]);
		const wrong = [Uint8Array.of(9), Uint8Array.of(1, 2), Uint8Array.of(5, 200, 0, 1), tooLong];
		for (const body of [
			...wrong,
			press(3 as 0, true, 1, at),
			pressKey(0x32, true, 0),
			pressKey(0x39, true, 0),
			pressKey(0x1ff, true, 0),
		])
			assert.throws(() => records(body), /no (record|button|key)/);
	});
});
