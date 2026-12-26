// What a viewer does as the driver's records: places over the whole picture, keys by their place on the keyboard,
// shortcuts by their letter, and nothing for keys that write something, whose text comes on its own.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CMD,
	CTRL,
	encodeHeld,
	forWindows,
	type KeyLike,
	keyRecord,
	moveTo,
	parseHeld,
	press,
	scrollBy,
	typeText,
} from "../screen-input.ts";

const hex = (bytes: Uint8Array | undefined) => (bytes === undefined ? undefined : Buffer.from(bytes).toString("hex"));
const key = (part: Partial<KeyLike>): KeyLike => ({
	key: "",
	code: "",
	shiftKey: false,
	ctrlKey: false,
	altKey: false,
	metaKey: false,
	isComposing: false,
	...part,
});

it("places reach from corner to corner and no further", () => {
	assert.equal(hex(moveTo({ x: 0, y: 1 })), "010000ffff");
	assert.equal(hex(moveTo({ x: -3, y: 9 })), "010000ffff");
	assert.equal(hex(press(1, true, 2, { x: 1, y: 0 })), "02010102ffff0000");
	assert.equal(hex(scrollBy(-1, 40_000, { x: 0, y: 0 })), "03ffffff7f00000000");
});

describe("a key", () => {
	it("that writes something sends nothing: its text does", () => {
		assert.equal(keyRecord(key({ key: "a", code: "KeyA" }), true, 0), undefined);
		assert.equal(keyRecord(key({ key: "ü", code: "BracketLeft" }), true, 0), undefined);
		// AltGr on a German keyboard, as a browser says it.
		assert.equal(keyRecord(key({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true }), true, 0), undefined);
		assert.equal(keyRecord(key({ key: "Dead", code: "Equal" }), true, 0), undefined);
		assert.equal(keyRecord(key({ key: "Enter", code: "Enter", isComposing: true }), true, 0), undefined);
	});

	it("that writes nothing goes down and up, modifiers too", () => {
		assert.equal(hex(keyRecord(key({ key: "Enter", code: "Enter", shiftKey: true }), true, 0)), "0401280001");
		assert.equal(hex(keyRecord(key({ key: "Meta", code: "MetaLeft", metaKey: true }), true, 0)), "0401e30008");
		assert.equal(hex(keyRecord(key({ key: "Meta", code: "MetaLeft" }), false, 0)), "0400e30000");
	});

	it("with cmd or ctrl is a shortcut by its letter, once", () => {
		assert.equal(hex(keyRecord(key({ key: "C", code: "KeyC", metaKey: true, shiftKey: true }), true, 0)), "06090163");
		assert.equal(keyRecord(key({ key: "c", code: "KeyC", metaKey: true }), false, 0), undefined);
		assert.equal(hex(keyRecord(key({ key: "c", code: "KeyC" }), true, CTRL)), "06020163");
		assert.equal(hex(keyRecord(key({ key: "ArrowLeft", code: "ArrowLeft" }), true, CMD)), "0401500008");
	});
});

it("Command on a Mac is Control on Windows, and never the Windows key", () => {
	const copy = forWindows(key({ key: "c", code: "KeyC", metaKey: true }));
	assert.equal(hex(keyRecord(copy, true, 0)), "06020163");
	const down = forWindows(key({ key: "Meta", code: "MetaLeft", metaKey: true }));
	assert.equal(hex(keyRecord(down, true, 0)), "0401e00002");
	assert.equal(hex(keyRecord(forWindows(key({ key: "Meta", code: "MetaRight" })), false, 0)), "0400e40000");
	// With Option a Mac writes another character: the key's own is meant.
	const option = forWindows(key({ key: "¬", code: "KeyL", metaKey: true, altKey: true }));
	assert.equal(hex(keyRecord(option, true, 0)), "0606016c");
	const altGr = forWindows(key({ key: "@", code: "KeyL", ctrlKey: true, altKey: true }));
	assert.equal(keyRecord(altGr, true, 0), undefined);
	const kept = key({ key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true });
	assert.deepEqual(forWindows(kept), kept);
});

it("text goes in one piece or not at all", () => {
	const text = "äö 👋🏽\r\n".repeat(1000);
	const record = typeText(text);
	assert.ok(record instanceof Uint8Array);
	assert.equal(record[0], 5);
	assert.equal(new DataView(record.buffer).getUint16(1, true), record.length - 3);
	assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(record.subarray(3)), text.replaceAll("\r\n", "\n"));
	assert.equal(typeText("x".repeat(20_001)), "too long");
	assert.equal(typeText(""), undefined);
});

it("what is held comes back as it was said", () => {
	const held = { buttons: new Set([0, 2]), keys: new Set([0xe1, 0x4f]) };
	assert.deepEqual(parseHeld(encodeHeld(held)), held);
	assert.deepEqual(parseHeld(new Uint8Array(0)), { buttons: new Set(), keys: new Set() });
});
