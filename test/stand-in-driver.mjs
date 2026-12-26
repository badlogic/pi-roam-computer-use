#!/usr/bin/env node

// A driver for tests, on any system: it speaks the real protocol (`docs/protocol.md`) and operates nothing. What it lacks
// comes from files beside it: `missing` names a permission not granted.

import { randomFillSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const KEPT = join(process.env.HOME ?? "/tmp", "stand-in-missing");

function status() {
	const missing = existsSync(KEPT) ? readFileSync(KEPT, "utf8").trim() : "";
	const permission = (id, name) => ({ id, name, granted: id !== missing });
	return {
		system: "macos",
		osVersion: "26.4.0",
		locked: false,
		permissions: [permission("accessibility", "Accessibility"), permission("screenRecording", "Screen Recording")],
		holder: { name: "pi-env", path: join(dirname("/opt/pi-env"), "pi-env") },
	};
}

function send(kind, id, body) {
	const PIECE = 65536;
	for (let at = 0; at === 0 || at < body.length; at += PIECE) {
		const part = body.subarray(at, at + PIECE);
		const head = Buffer.alloc(9);
		head.writeUInt32LE(part.length + 5, 0);
		head[4] = at + PIECE < body.length ? kind | 0x80 : kind;
		head.writeUInt32LE(id, 5);
		process.stdout.write(Buffer.concat([head, part]));
	}
}
const json = (value) => Buffer.from(JSON.stringify(value));

/** A PNG of noise, 300 by 240: about 200 KB, so it goes in pieces. */
function png() {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const ends = Buffer.alloc(8);
		ends.writeUInt32BE(data.length, 0);
		ends.writeUInt32BE(crc32(body), 4);
		return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
	};
	const rows = randomFillSync(Buffer.alloc(240 * 901));
	for (let row = 0; row < 240; row++) rows[row * 901] = 0;
	const head = Buffer.from([0, 0, 1, 44, 0, 0, 0, 240, 8, 2, 0, 0, 0]);
	const start = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
	return Buffer.concat([start, chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const seen = status();
const picture = png();
const shot = { mimeType: "image/png", width: 300, height: 240, pixelsPerPoint: 1 };
const surroundings = { front: "Notes", keyboard: "Notes", pointer: [1, 2], windowOrder: [7] };

function answer(id, request) {
	switch (request.do) {
		case "status":
			return send(3, id, json(seen));
		case "permissions":
			return send(3, id, json(status()));
		case "apps":
			return send(3, id, json({ apps: [{ app: "Notes", bundle: "a.b", pid: 1, inFront: true, windows: [] }] }));
		case "screenshot":
			send(5, id, picture);
			return send(3, id, json(shot));
		case "press": {
			if (request.label === "Same")
				return send(4, id, json({ code: "ambiguous", message: "2 elements match", candidates: [{ ref: "e1" }] }));
			if (request.label === "Crash") process.exit(3);
			const did = {
				did: `pressed ${request.label} in ${request.app}`,
				surroundings: { before: surroundings, after: surroundings },
			};
			if (request.see !== "screenshot") return send(3, id, json(did));
			send(5, id, picture);
			return send(3, id, json({ ...did, screenshot: shot }));
		}
		default:
			return send(4, id, json({ code: "bad_request", message: `unknown request ${request.do}` }));
	}
}

if (process.argv.includes("permissions")) {
	console.log(JSON.stringify(status()));
	process.exit(0);
}
send(
	1,
	0,
	json({
		protocol: Number(process.env.STAND_IN_PROTOCOL ?? 1),
		version: "driver-v1",
		system: "macos",
		pid: process.pid,
	}),
);
let rest = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	rest = Buffer.concat([rest, chunk]);
	while (rest.length >= 4 && rest.length >= rest.readUInt32LE(0) + 4) {
		const length = rest.readUInt32LE(0);
		if (rest[4] === 2) answer(rest.readUInt32LE(5), JSON.parse(rest.subarray(9, length + 4)));
		rest = rest.subarray(length + 4);
	}
});
process.stdin.on("end", () => process.exit(0));
