// Checks a built Windows driver on Windows: it needs no DLL that Windows does not bring, starts, says its version, answers
// over its protocol whether or not someone is signed in at a screen there, and ends with its input.
//
//   node scripts/check-driver-windows.mjs [the version it has to be, a download's tag]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Decoder, encode, KIND, PROTOCOL } from "../protocol.ts";

const file = fileURLToPath(new URL("../driver-windows/bin/computer-use-driver-windows.exe", import.meta.url));
const wanted = process.argv[2];

const text = readFileSync(file, "latin1");
for (const [name] of text.matchAll(/\b(?:vcruntime|msvcp|ucrtbased|libunwind|libgcc)[\w-]*\.dll/gi)) {
	assert.fail(`it needs ${name}, which Windows does not bring`);
}

const driver = spawn(file, { stdio: ["pipe", "pipe", "inherit"] });
const timer = setTimeout(() => {
	console.error("the driver did not answer within 60 s");
	driver.kill();
	process.exit(1);
}, 60_000);
const json = ({ body }) => JSON.parse(new TextDecoder().decode(body));
const messages = [];
let heard = () => {};
const decoder = new Decoder((message) => {
	messages.push(message);
	heard();
});
driver.stdout.on("data", (bytes) => decoder.push(bytes));
const next = async () => {
	while (messages.length === 0) {
		await new Promise((resolve) => {
			heard = resolve;
		});
	}
	return messages.shift();
};

const hello = await next();
assert.equal(hello.kind, KIND.hello);
assert.equal(json(hello).protocol, PROTOCOL);
assert.equal(json(hello).system, "windows");
const source = readFileSync(new URL("../driver-windows/src/wire.rs", import.meta.url), "utf8");
assert.equal(json(hello).version, source.match(/DRIVER: &str = "([^"]+)"/)?.[1]);
if (wanted !== undefined) assert.equal(json(hello).version, wanted);

driver.stdin.write(encode(KIND.request, 1, new TextEncoder().encode(JSON.stringify({ do: "status" }))));
const status = await next();
assert.deepEqual([status.kind, status.id], [KIND.answer, 1]);
assert.deepEqual(json(status).permissions, []);
assert.equal(typeof json(status).signedIn, "boolean");

driver.stdin.end();
await new Promise((resolve) => driver.once("close", resolve));
clearTimeout(timer);
console.log(`ok: ${json(hello).version}`, json(status));
