// Checks a built macOS driver on a Mac: both processors in one file, the lowest macOS it runs on, and that it starts, says
// its version and answers over its protocol, whatever permissions this Mac gives it.
//
//   node scripts/check-driver.mjs [the version it has to be, a release's tag]

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Decoder, encode, KIND, PROTOCOL } from "../protocol.ts";
import { MINIMUM_MACOS } from "../systems.ts";

const file = fileURLToPath(new URL("../driver/bin/computer-use-driver-macos", import.meta.url));
const wanted = process.argv[2];

const processors = execFileSync("lipo", ["-archs", file], { encoding: "utf8" }).trim().split(" ").sort();
assert.deepEqual(processors, ["arm64", "x86_64"]);
for (const processor of processors) {
	const build = execFileSync("vtool", ["-arch", processor, "-show-build", file], { encoding: "utf8" });
	assert.equal(build.match(/minos ([\d.]+)/)?.[1], MINIMUM_MACOS);
}

const driver = spawn(file, { stdio: ["pipe", "pipe", "inherit"] });
const timer = setTimeout(() => {
	console.error("the driver did not answer within 30 s");
	driver.kill();
	process.exit(1);
}, 30_000);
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
const source = readFileSync(new URL("../driver/wire.swift", import.meta.url), "utf8");
assert.equal(json(hello).version, source.match(/let driverVersion = "([^"]+)"/)?.[1]);
if (wanted !== undefined) assert.equal(json(hello).version, wanted);

driver.stdin.write(encode(KIND.request, 1, new TextEncoder().encode(JSON.stringify({ do: "status" }))));
const status = await next();
assert.deepEqual([status.kind, status.id], [KIND.answer, 1]);
assert.equal(json(status).permissions.length, 2);
for (const { granted } of json(status).permissions) assert.equal(typeof granted, "boolean");

driver.stdin.end();
await new Promise((resolve) => driver.once("close", resolve));
clearTimeout(timer);
console.log(`ok: ${json(hello).version}, ${processors.join(" and ")}, macOS ${MINIMUM_MACOS} or newer`, json(status));
