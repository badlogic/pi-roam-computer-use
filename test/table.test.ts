// The turns at a computer several people control: whose drag, key and keyboard it is, what waits and what is dropped, who
// has the pointer, and that nobody who is gone keeps the others out. With a clock of the test's own.

import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { records } from "../protocol.ts";
import { letGo, moveTo, press, pressKey, scrollBy, shortcut, typeText } from "../screen-input.ts";
import { HELD_MS, POINTER_MS, type Seat, Table, TYPING_MS, WAIT_MS } from "../table.ts";

const at = { x: 0.5, y: 0.5 };
const down = press(0, true, 1, at);
const up = press(0, false, 1, at);
const move = (x: number) => moveTo({ x, y: 0 });
const [word, other] = ["word", "other"].map((text) => typeText(text)[0]!);

let table: Table;
/** What reached the computer, by whom, and who was told what. */
let done: string[];
let told: string[];
const names = new Map<string, string>();
const named = (bytes: Uint8Array) =>
	names.get(Buffer.from(bytes).toString("hex")) ?? Buffer.from(bytes).toString("hex");
for (const [name, bytes] of Object.entries({ down, up, word: word!, other: other!, "let go": letGo() }))
	names.set(Buffer.from(bytes).toString("hex"), name);

const seat = (name: string): Seat => ({
	name,
	send: (input) => done.push(`${name} ${named(input)}`),
	may: () => !barred.has(name),
	dropped: (by, why) => told.push(`${name}: ${by} ${why}`),
});
/** Those whose right went. */
const barred = new Set<string>();
let ann: Seat;
let bob: Seat;
beforeEach(() => {
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	barred.clear();
	[table, done, told] = [new Table(), [], []];
	[ann, bob] = [seat("ann"), seat("bob")];
	table.join(ann);
	table.join(bob);
});
const later = (ms: number) => mock.timers.tick(ms);

describe("a drag", () => {
	it("is one person's: another's click waits for its end, and comes after it whole", () => {
		table.input(ann, down);
		table.input(bob, down);
		table.input(bob, up);
		later(300);
		assert.deepEqual(done, ["ann down"]);
		table.input(ann, up);
		assert.deepEqual(done, ["ann down", "ann up", "bob down", "bob up"]);
		assert.deepEqual(told, []);
	});

	it("drops what waited a second, all of it, and tells who did it", () => {
		table.input(ann, down);
		table.input(bob, down);
		later(400);
		table.input(bob, up);
		later(WAIT_MS - 400);
		assert.deepEqual([done, told], [["ann down"], ["bob: ann holds"]]);
		table.input(ann, up);
		assert.deepEqual(done, ["ann down", "ann up"]);
	});

	it("goes on while its page is heard, and ends for the next one when it is not", () => {
		table.input(ann, down);
		for (let turn = 0; turn < 5; turn++) {
			later(HELD_MS - 500);
			table.heard(ann);
		}
		table.input(bob, word!);
		later(WAIT_MS);
		assert.deepEqual(told, ["bob: ann holds"]);
		later(HELD_MS);
		table.input(bob, word!);
		assert.deepEqual(done, ["ann down", "ann let go", "bob word"]);
	});

	it("keeps the pointer: nobody else's moves it meanwhile, and nobody is told of that", () => {
		table.input(ann, down);
		table.input(bob, move(0.1));
		table.input(ann, move(0.2));
		later(WAIT_MS);
		assert.deepEqual([done.map((line) => line.slice(0, 3)), told], [["ann", "ann"], []]);
	});
});

describe("the keyboard", () => {
	it("is whose text comes first until they rest: two words never run into each other, nor does a click", () => {
		table.input(ann, word!);
		table.input(bob, other!);
		table.input(bob, down);
		later(TYPING_MS - 200);
		table.input(ann, word!);
		assert.deepEqual(done, ["ann word", "ann word"]);
		later(TYPING_MS);
		assert.deepEqual(done, ["ann word", "ann word", "bob other", "bob down"]);
	});

	it("tells someone who types into another's typing, and lets the wheel through", () => {
		for (let turn = 0; turn < 4; turn++) {
			table.input(ann, word!);
			if (turn === 0) table.input(bob, shortcut(8, "c"));
			later(TYPING_MS - 200);
		}
		assert.deepEqual(told, ["bob: ann types"]);
		table.input(bob, scrollBy(0, 5, at));
		assert.match(done.at(-1)!, /^bob 03/);
	});

	it("does not stay with someone whose Shift never came up", () => {
		table.input(ann, pressKey(0xe1, true, 0));
		later(HELD_MS - 100);
		// The page is there still: a held key alone needs more than that.
		table.heard(ann);
		table.input(bob, word!);
		later(100);
		assert.deepEqual(done.slice(1), ["ann let go", "bob word"]);
	});
});

it("gives the pointer to whoever moved or clicked last, once it rested", () => {
	table.input(ann, move(0.1));
	table.input(bob, move(0.9));
	assert.equal(done.length, 1);
	later(POINTER_MS + 1);
	table.input(bob, move(0.9));
	assert.match(done.at(-1)!, /^bob/);
	table.input(ann, down);
	table.input(ann, up);
	table.input(bob, move(0.8));
	assert.deepEqual(done.slice(2), ["ann down", "ann up"]);
});

it("lets someone who leaves let go of what they hold alone, and lets the next one in", () => {
	table.input(ann, down);
	table.input(bob, word!);
	table.leave(ann);
	assert.deepEqual(done, ["ann down", "ann let go", "bob word"]);
	table.leave(bob);
	assert.deepEqual([done.length, table.isEmpty], [3, true]);
});

it("reads records one after the other, and refuses what is none", () => {
	const both = Buffer.concat([move(0.5), word!, shortcut(8, "ü"), pressKey(0xe1, false, 0), letGo()]);
	assert.deepEqual(
		records(both).map(({ type }) => type),
		["move", "text", "text", "key", "release"],
	);
	for (const wrong of [Uint8Array.of(9), Uint8Array.of(1, 2), Uint8Array.of(5, 200, 0, 1)])
		assert.throws(() => records(wrong), /no record/);
});

it("forgets what someone held and what waited of them once the computer's own mouse or keyboard is used", () => {
	table.input(ann, down);
	table.input(bob, word!);
	table.interrupted(ann);
	// The driver let go already: nothing is sent for it, and the next one gets in.
	assert.deepEqual([done, told], [["ann down", "bob word"], ["ann:  computer"]]);
});

it("does nothing that waited for someone who may not control the computer any more", () => {
	table.input(ann, down);
	table.input(bob, word!);
	barred.add("bob");
	table.input(ann, up);
	later(WAIT_MS);
	assert.deepEqual([done, told], [["ann down", "ann up"], []]);
});

it("drops all that waits of a hand that does more than one can, a press without its end neither", () => {
	table.input(ann, down);
	table.input(bob, down);
	for (let turn = 0; turn < 500; turn++) table.input(bob, scrollBy(0, 1, at));
	table.input(bob, up);
	table.input(ann, up);
	assert.deepEqual([done, told], [["ann down", "ann up"], ["bob: ann holds"]]);
});
