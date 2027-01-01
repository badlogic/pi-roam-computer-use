// The frames: a message comes back as it went whatever its chunks, long ones in pieces mixed with others, and a stream
// that breaks the protocol is refused. What a request may hold is bounded. And both sides speak one version.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { checkValue } from "@earendil-works/pi-roam/v1";
import { AgentComputers, ScreenRequest } from "../own.ts";
import { Command, Decoder, encode, KIND, type Message, PROTOCOL, SCROLL_MAX } from "../protocol.ts";

const text = (value: string) => new TextEncoder().encode(value);

/** The messages `bytes` hold when they come in chunks of `size`. */
function decoded(bytes: Uint8Array, size: number): Message[] {
	const messages: Message[] = [];
	const decoder = new Decoder((message) => messages.push(message));
	for (let at = 0; at < bytes.length; at += size) decoder.push(bytes.subarray(at, at + size));
	return messages;
}

describe("frames", () => {
	it("come back as they went, chunked anyhow, an empty body too", () => {
		const bytes = Buffer.concat([encode(KIND.request, 7, text("hello")), encode(KIND.answer, 70_000, text(""))]);
		for (const size of [1, 3, 9, 1000]) {
			const messages = decoded(bytes, size);
			assert.deepEqual(
				messages.map(({ kind, id, body }) => [kind, id, Buffer.from(body).toString()]),
				[
					[KIND.request, 7, "hello"],
					[KIND.answer, 70_000, ""],
				],
			);
		}
	});

	it("carry a long message in pieces, a short one between them", () => {
		const picture = Uint8Array.from({ length: 200_000 }, (_, at) => at % 251);
		const long = encode(KIND.bytes, 1, picture);
		const first = 64 * 1024 + 9;
		const mixed = Buffer.concat([
			long.subarray(0, first),
			encode(KIND.answer, 2, text("quick")),
			long.subarray(first),
		]);
		const messages = decoded(mixed, 4096);
		assert.deepEqual(
			messages.map(({ id }) => id),
			[2, 1],
		);
		assert.deepEqual(Buffer.compare(messages[1]!.body, picture), 0);
	});

	it("refuse messages that never end: too large, too many at once, or in empty pieces", () => {
		const limits = { message: 100_000, unfinished: 2 };
		const decoder = () => new Decoder(() => {}, undefined, limits);
		/** The first piece of a message of two. */
		const begun = (id: number) => encode(KIND.request, id, new Uint8Array(70_000)).subarray(0, 64 * 1024 + 9);
		const large = decoder();
		large.push(begun(1));
		assert.throws(() => large.push(begun(1)), /without end/);
		const many = decoder();
		many.push(begun(1));
		many.push(begun(2));
		assert.throws(() => many.push(begun(3)), /without end/);
		const empty = encode(KIND.request, 1, new Uint8Array(0));
		empty[4] = KIND.request | 0x80;
		assert.throws(() => decoder().push(empty), /without end/);
	});

	it("refuse a length that is no frame's", () => {
		assert.throws(() => decoded(text("Last login: today on console\n"), 100), /a frame of/);
	});
});

it("a request takes no number that would crash the driver or keep it from everyone else", () => {
	const fits = (command: object) => checkValue(Command, { app: "Notes", ...command }) === undefined;
	assert.equal(fits({ do: "scroll", dy: SCROLL_MAX, x: 10, y: 20.5 }), true);
	for (const wrong of [{ dy: 1_000_000 }, { dx: -1e300 }, { x: -1 }, { y: 1e300 }])
		assert.equal(fits({ do: "scroll", ...wrong }), false);
	assert.equal(fits({ do: "screenshot", region: [0, 0, 1e300, 5] }), false);
	const view = { do: "view", codecs: ["h264"], width: 1, height: 1 };
	assert.equal(checkValue(ScreenRequest, { ...view, display: 1 }), undefined);
	for (const display of [-1, 2 ** 32]) assert.notEqual(checkValue(ScreenRequest, { ...view, display }), undefined);
});

it("the agents' object stays as others copied it: version 1, by its name and fingerprint", () => {
	// Pixi holds it by these three. What changes its shape, a new field of a command too, is a version 2 made with `evolve`,
	// and the server goes on serving this one (Pi Roam's recipe "I want to change a contract other plugins use").
	const { name, version, fingerprint } = AgentComputers;
	assert.deepEqual([name, version, fingerprint], ["badlogic.mac-cu.agent-computers", 1, "62903c70d89e3f0d"]);
});

it("the driver's source speaks the plugin's protocol", async () => {
	const source = await readFile(new URL("../driver/wire.swift", import.meta.url), "utf8");
	assert.equal(source.match(/let protocolVersion = (\d+)/)?.[1], String(PROTOCOL));
	assert.equal(source.match(/let mostScroll = ([\d_.]+)/)?.[1]?.replaceAll("_", ""), `${SCROLL_MAX}.0`);
});
