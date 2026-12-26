// A Windows machine: asked what it is with one command, its driver put beside Pi's own files under its hash, a damaged
// copy never started, and the drivers of older versions removed once a day old. The machine is a folder here that answers
// Windows' commands.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type ExecutionEnv, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { sha256 } from "../driver-file.ts";
import { findSystem, install, type System } from "../systems.ts";

const driver = Buffer.from("a driver");
const hash = sha256(driver);

let local: string;
/** The commands the machine was given, and the version it says. */
let commands: string[];
let version: string;

beforeEach(async () => {
	local = await mkdtemp(join(tmpdir(), "windows-"));
	commands = [];
	version = "Microsoft Windows [Version 10.0.26100.4061]";
});
afterEach(() => rm(local, { recursive: true, force: true }));

/** A path as Windows writes it, as this machine has it. */
const here = (path: string) => path.replaceAll("\\", "/");

/** This machine, answering `ver` and `certutil`, its paths written as Windows does. */
class WindowsLike extends NodeExecutionEnv {
	override async exec(...[command, options, ctx]: Parameters<ExecutionEnv["exec"]>): ReturnType<ExecutionEnv["exec"]> {
		const words = command as readonly string[];
		commands.push(words.join(" "));
		const said = (text: string, exitCode = 0) => {
			options?.onOutput?.(text, ctx, { stream: "stdout" });
			return { ok: true, value: { exitCode } } as const;
		};
		if (words.at(-1) === "ver") return said(`\r\n${version}\r\n`);
		const bytes = await readFile(here(words[2]!)).catch(() => undefined);
		if (bytes === undefined) return said("CertUtil: -hashfile command FAILED: 0x80070002", 2);
		return said(
			`SHA256 hash of ${words[2]}:\r\n${createHash("sha256").update(bytes).digest("hex")}\r\nCertUtil: ok\r\n`,
		);
	}
	override writeFile(...[path, ...rest]: Parameters<ExecutionEnv["writeFile"]>) {
		return super.writeFile(here(path), ...rest);
	}
	override createDir(...[path, ...rest]: Parameters<ExecutionEnv["createDir"]>) {
		return super.createDir(here(path), ...rest);
	}
	override renameFile(...[from, to, ctx]: Parameters<ExecutionEnv["renameFile"]>) {
		return super.renameFile(here(from), here(to), ctx);
	}
	override remove(...[path, ...rest]: Parameters<ExecutionEnv["remove"]>) {
		return super.remove(here(path), ...rest);
	}
	override listDir(...[path, ctx]: Parameters<ExecutionEnv["listDir"]>) {
		return super.listDir(here(path), ctx);
	}
}

function computer(): MachineHost {
	const env = new WindowsLike({ cwd: local });
	return { env, home: local, platform: "windows", hidden: [], uploads: `${local}\\uploads` } as unknown as MachineHost;
}

async function windows(host: MachineHost): Promise<System> {
	const found = await findSystem(host, context);
	assert.equal(found.kind, "found");
	return (found as Extract<typeof found, { kind: "found" }>).system;
}

const put = async (host: MachineHost, bytes: Uint8Array = driver) =>
	install(host, await windows(host), hash, async () => bytes, context);

it("is told by one command, in any language", async () => {
	version = "Microsoft Windows [versión 10.0.22631.1]";
	const found = await findSystem(computer(), context);
	assert.deepEqual(found.kind === "found" && [found.system.name, found.osVersion], ["windows", "10.0.22631"]);
	assert.deepEqual(commands, ["cmd.exe /d /c ver"]);
});

it("is refused with its version when it is too old", async () => {
	version = "Microsoft Windows [Version 10.0.17763.1]";
	const found = await findSystem(computer(), context);
	assert.match(
		found.kind === "none" ? found.why("pc").message : "",
		/^pc runs Windows 10\.0\.17763: .*needs Windows 11/,
	);
});

it("gets the driver once, under its hash, beside Pi's own files", async () => {
	const host = computer();
	const path = await put(host);
	assert.equal(path, `${local}\\badlogic.mac-cu\\${hash}\\computer-use-driver.exe`);
	assert.deepEqual(await readFile(here(path)), driver);
	await install(host, await windows(host), hash, () => assert.fail("it is there"), context);
	assert.deepEqual(await readdir(join(local, "badlogic.mac-cu", hash)), ["computer-use-driver.exe"]);
});

it("leaves nothing of its own where another Pi was first and its driver runs", async () => {
	const host = computer();
	const env = host.env as WindowsLike;
	env.renameFile = async (from, to) => {
		await writeFile(here(to), await readFile(here(from)));
		return { ok: false, error: new Error("the file is in use") } as never;
	};
	const path = await put(host);
	assert.deepEqual(await readFile(here(path)), driver);
	assert.deepEqual(await readdir(join(local, "badlogic.mac-cu", hash)), ["computer-use-driver.exe"]);
});

it("replaces a damaged driver", async () => {
	const host = computer();
	const path = await put(host);
	await writeFile(here(path), "damaged");
	await put(host);
	assert.deepEqual(await readFile(here(path)), driver);
});

it("removes the drivers of older versions once they are a day old", async () => {
	const all = join(local, "badlogic.mac-cu");
	for (const name of ["old", "new"]) await mkdir(join(all, name), { recursive: true });
	const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
	await utimes(join(all, "old"), yesterday, yesterday);
	await put(computer());
	assert.deepEqual((await readdir(all)).sort(), [hash, "new"].sort());
});

it("starts the driver with one program that looked at it first and keeps it from changing", async () => {
	const host = computer();
	const system = await windows(host);
	const command = system.start("C:\\Users\\O'Neil\\driver.exe", hash);
	assert.equal(command[0], "powershell.exe");
	// The input is the driver's: PowerShell reads none of it.
	assert.deepEqual(command.slice(4, 6), ["-InputFormat", "None"]);
	const script = command.at(-1)!;
	assert.match(script, /^\$path = 'C:\\Users\\O''Neil\\driver\.exe'$/m);
	assert.match(script, new RegExp(`-ne '${hash}'`));
	// A double quote would not survive Windows' command line.
	assert.doesNotMatch(script, /"/);
	assert.match(system.start("C:\\driver.exe", hash, "permissions").at(-1)!, /Arguments = 'permissions'/);
});
