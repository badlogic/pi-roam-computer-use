// The frames: a message comes back as it went whatever its chunks, long ones in pieces mixed with others, and a stream
// that breaks the protocol is refused. And both sides speak one version: the plugin's constant and the driver's source.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { Decoder, encode, KIND, type Message, PROTOCOL } from "../protocol.ts";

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

	it("refuse a length that is no frame's", () => {
		assert.throws(() => decoded(text("Last login: today on console\n"), 100), /a frame of/);
	});
});

it("the driver's source speaks the plugin's protocol, and is the version driver.json pins", async () => {
	const source = await readFile(new URL("../driver/wire.swift", import.meta.url), "utf8");
	const pins = JSON.parse(await readFile(new URL("../driver.json", import.meta.url), "utf8"));
	assert.equal(source.match(/let protocolVersion = (\d+)/)?.[1], String(PROTOCOL));
	assert.equal(source.match(/let driverVersion = "([^"]+)"/)?.[1], pins.macos.version);
});
