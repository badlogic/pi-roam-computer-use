// One driver per machine connection: the machine is asked what it is before anything is copied, the file is put there
// once and checked, uses at once share one process, one that ended is started again, and an idle one ends. The machine is
// this one, saying it is a Mac; the driver is the stand-in.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type ExecutionEnv, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { DriverFiles } from "../driver-file.ts";
import { DriverFailure } from "../driver-process.ts";
import { Drivers } from "../drivers.ts";
import { older } from "../systems.ts";

const STAND_IN = fileURLToPath(new URL("stand-in-driver.mjs", import.meta.url));
const PINS = { macos: { version: "driver-v1", asset: "driver", sha256: "none" } };

let home: string;
/** The commands the machine was given, and what it says it is. */
let commands: string[];
let uname: string;
let drivers: Drivers;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "drivers-"));
	commands = [];
	uname = "Darwin\narm64\n26.4";
	process.env.MAC_CU_DRIVER_MACOS = STAND_IN;
	drivers = new Drivers(new DriverFiles(join(home, "server"), PINS));
});
afterEach(async () => {
	drivers.close();
	delete process.env.MAC_CU_DRIVER_MACOS;
	await rm(home, { recursive: true, force: true });
});

/** This machine, its `uname` answered with `uname` and macOS's `shasum` by this system's. */
class MacLike extends NodeExecutionEnv {
	override exec(...[command, options, ctx]: Parameters<ExecutionEnv["exec"]>): ReturnType<ExecutionEnv["exec"]> {
		const line = typeof command === "string" ? command : command.join(" ");
		commands.push(line);
		if (line.includes("uname")) {
			options?.onOutput?.(uname, ctx, { stream: "stdout" });
			return Promise.resolve({ ok: true, value: { exitCode: 0 } });
		}
		return super.exec(command, { ...options, env: { HOME: home } }, ctx);
	}
}

function mac(platform: MachineHost["platform"] = "posix"): MachineHost {
	return { env: new MacLike({ cwd: home }), home, platform, hidden: [], uploads: home } as unknown as MachineHost;
}

describe("a machine that is no Mac", () => {
	it("is refused by its name before anything is copied, and asked once per connection", async () => {
		uname = "Linux\nx86_64";
		const host = mac();
		await assert.rejects(drivers.driver(host, "build-box", context), /^Error: build-box is not a Mac$/);
		await assert.rejects(drivers.driver(host, "build-box", context), /is not a Mac/);
		assert.equal(commands.length, 1);
		uname = "Darwin\narm64\n26.4";
		assert.equal((await drivers.find(mac(), context)).kind, "found");
	});

	it("is refused with both versions when its macOS is too old, and on Windows without a command", async () => {
		uname = "Darwin\nx86_64\n13.6.1";
		await assert.rejects(drivers.driver(mac(), "old-mac", context), /old-mac runs macOS 13\.6\.1: .* 14\.0 or newer/);
		commands.length = 0;
		await assert.rejects(drivers.driver(mac("windows"), "pc", context), /pc runs Windows/);
		assert.deepEqual(commands, []);
	});
});

it("compares versions by their numbers", () => {
	assert.deepEqual(
		[older("13.6.1", "14.0"), older("14", "14.0"), older("26.4", "14.0"), older("9.0", "14.0")],
		[true, false, false, true],
	);
});

describe("the driver", () => {
	it("is copied once, checked, and one process serves uses at once and the ones after", async () => {
		const host = mac();
		const got = await Promise.all([1, 2, 3].map(() => drivers.driver(host, "mac", context)));
		assert.equal(new Set(got).size, 1);
		assert.equal(await drivers.driver(host, "mac", context), got[0]);
		const [hash] = await readdir(join(home, "Library/Caches/badlogic.mac-cu"));
		const files = await readdir(join(home, "Library/Caches/badlogic.mac-cu", hash!));
		assert.deepEqual(files, ["computer-use-driver"]);
		commands.length = 0;
		// Another connection to the same Mac: the file is there already.
		await drivers.driver(mac(), "mac", context);
		assert.equal(commands.filter((line) => line.includes("mv -f")).length, 0);
	});

	it("is put there anew when its file on the Mac was changed", async () => {
		await drivers.driver(mac(), "mac", context);
		const kept = join(home, "Library/Caches/badlogic.mac-cu");
		const file = join(kept, (await readdir(kept))[0]!, "computer-use-driver");
		await writeFile(file, "#!/bin/sh\nexit 1\n");
		await drivers.driver(mac(), "mac", context);
		assert.deepEqual(await readFile(file), await readFile(STAND_IN));
	});

	it("removes drivers of other versions and half copies that are a day old, and leaves newer ones", async () => {
		const kept = join(home, "Library/Caches/badlogic.mac-cu");
		const old = new Date(Date.now() - 3 * 24 * 3_600_000);
		for (const name of ["old", "new"]) {
			await mkdir(join(kept, name), { recursive: true });
			await writeFile(join(kept, name, "computer-use-driver"), name);
		}
		await utimes(join(kept, "old"), old, old);
		await drivers.driver(mac(), "mac", context);
		const names = await readdir(kept);
		assert.deepEqual([names.length, names.includes("old"), names.includes("new")], [2, false, true]);
	});

	it("answers with a picture's bytes, and refuses with everything it said", async () => {
		const driver = await drivers.driver(mac(), "mac", context);
		const { fields, picture } = await driver.ask({ do: "screenshot", app: "Notes" }, context);
		assert.equal(fields.mimeType, "image/png");
		assert.ok(picture !== undefined && picture.length > 200_000);
		assert.deepEqual([...picture.subarray(-8)], [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
		await assert.rejects(driver.ask({ do: "press", app: "Notes", label: "Same" }, context), (error: unknown) => {
			assert.ok(error instanceof DriverFailure);
			assert.deepEqual(error.fields.candidates, [{ ref: "e1" }]);
			return true;
		});
	});

	it("fails what it was asked when it ends, and is started again at the next use", async () => {
		const host = mac();
		const driver = await drivers.driver(host, "mac", context);
		await assert.rejects(driver.ask({ do: "press", app: "Notes", label: "Crash" }, context), /the driver ended/);
		const next = await drivers.driver(host, "mac", context);
		assert.notEqual(next, driver);
		assert.equal((await next.ask({ do: "status" }, context)).fields.system, "macos");
	});

	it("says why it can't start: another protocol, or not a driver at all", async () => {
		process.env.STAND_IN_PROTOCOL = "9";
		try {
			await assert.rejects(drivers.driver(mac(), "mac", context), /speaks protocol 9, this plugin 1/);
		} finally {
			delete process.env.STAND_IN_PROTOCOL;
		}
		const broken = join(home, "broken");
		await writeFile(broken, "#!/bin/sh\necho 'no display' >&2\nexit 1\n");
		await chmod(broken, 0o755);
		process.env.MAC_CU_DRIVER_MACOS = broken;
		await assert.rejects(drivers.driver(mac(), "mac", context), /the driver ended: no display/);
	});

	it("ends when nobody used it for a while, but not while something keeps it", async () => {
		const quick = new Drivers(new DriverFiles(join(home, "server"), PINS), 30);
		const host = mac();
		const release = quick.keep(host);
		const driver = await quick.driver(host, "mac", context);
		await new Promise((resolve) => setTimeout(resolve, 80));
		await driver.ask({ do: "status" }, context);
		release();
		await driver.ended;
	});

	it("is started anew once a permission it lacked was granted", async (t) => {
		await writeFile(join(home, "stand-in-missing"), "accessibility");
		const host = mac();
		const { HOME } = process.env;
		t.after(() => {
			process.env.HOME = HOME;
		});
		process.env.HOME = home;
		const driver = await drivers.driver(host, "mac", context);
		const lacks = async () =>
			(await drivers.permissions(host, "mac", context)).permissions.filter(({ granted }) => !granted).length;
		assert.equal(await lacks(), 1);
		await rm(join(home, "stand-in-missing"));
		assert.equal(await lacks(), 0);
		await driver.ended;
	});
});
