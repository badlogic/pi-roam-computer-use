// The rules of the macOS driver itself, on a Mac where it is built (`scripts/build-driver.sh`); skipped elsewhere. It sees
// the screen for a moment and touches nothing: what it would do with the mouse and the keyboard it only says
// (`COMPUTER_USE_DRY_INPUT`), and a file stands for a locked screen (`COMPUTER_USE_LOCKED_FILE`). The parts that need a
// permission are skipped where the Mac has not given it. `COMPUTER_USE_FIELD_APP` names a running app in the background
// with a field called "Catcher" that takes text only as keys, and a native menu "Colour" with Red, Green and Blue: then
// typing and menus are tried too.

import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Decoder, encode, KIND } from "../protocol.ts";
import { moveTo, press, pressKey, typeText } from "../screen-input.ts";

const file = fileURLToPath(new URL("../driver/bin/computer-use-driver-macos", import.meta.url));
const skip = process.platform !== "darwin" || !existsSync(file);
const fieldApp = process.env.COMPUTER_USE_FIELD_APP;

type Said = { readonly kind: number; readonly fields: Record<string, unknown> };

/** One driver, and what it said. */
class Real {
	readonly process: ChildProcessWithoutNullStreams;
	/** Answers and failures by id. */
	readonly said = new Map<number, Said>();
	readonly events: Record<string, unknown>[] = [];
	/** What it would have posted. */
	readonly posted: Record<string, unknown>[] = [];
	pictures = 0;
	#last = 0;

	constructor(env: Record<string, string>, path = file) {
		this.process = spawn(path, { env: { ...process.env, COMPUTER_USE_DRY_INPUT: "1", ...env }, stdio: "pipe" });
		const decoder = new Decoder(({ kind, id, body }) => {
			if (kind === KIND.video || kind === KIND.still) this.pictures++;
			else if (kind !== KIND.bytes) {
				const fields = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
				if (kind === KIND.event) this.events.push(fields);
				else this.said.set(id, { kind, fields });
			}
		});
		this.process.stdout.on("data", (bytes: Buffer) => decoder.push(bytes));
		this.process.stdin.on("error", () => {});
		let rest = "";
		this.process.stderr.on("data", (text: Buffer) => {
			const lines = (rest + text).split("\n");
			rest = lines.pop()!;
			for (const line of lines) if (line.startsWith('{"posted"')) this.posted.push(JSON.parse(line).posted);
		});
	}

	send(kind: number, id: number, body: Uint8Array): void {
		this.process.stdin.write(encode(kind, id, body));
	}

	/** Sends `request`; its id. */
	tell(request: object): number {
		const id = ++this.#last;
		this.send(KIND.request, id, new TextEncoder().encode(JSON.stringify(request)));
		return id;
	}

	async answer(id: number): Promise<Said> {
		await until(() => this.said.has(id), `the answer to ${id}`);
		return this.said.get(id)!;
	}

	ask(request: object): Promise<Said> {
		return this.answer(this.tell(request));
	}

	/** Shows the screen; the stream's id. */
	async view(): Promise<number> {
		const id = this.tell({ do: "view", codecs: ["h264"], width: 640, height: 400 });
		const { fields } = await this.answer(id);
		assert.equal(fields.codec, "h264", JSON.stringify(fields));
		return id;
	}

	/** Says that everything sent was drawn, and asks for a whole picture. */
	drawn(stream: number): void {
		const body = new Uint8Array(18);
		body[8] = 1;
		this.send(KIND.feedback, stream, body);
	}
}

async function until(done: () => boolean, what: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`waited for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the macOS driver", { skip }, () => {
	let folder: string;
	let locked: string;
	/** Which permissions this Mac gives it. */
	let may: Record<string, boolean>;
	let driver: Real;
	const start = (path?: string) => {
		driver = new Real({ COMPUTER_USE_LOCKED_FILE: locked }, path);
		return driver;
	};
	before(async () => {
		folder = await mkdtemp(join(tmpdir(), "mac-driver-"));
		locked = join(folder, "locked");
		const { fields } = await start().ask({ do: "status" });
		const permissions = fields.permissions as { readonly id: string; readonly granted: boolean }[];
		may = Object.fromEntries(permissions.map(({ id, granted }) => [id, granted]));
		driver.process.kill("SIGKILL");
	});
	afterEach(async () => {
		driver.process.kill("SIGKILL");
		await rm(locked, { force: true });
	});
	after(() => rm(folder, { recursive: true, force: true }));

	it("refuses numbers it can't use, reads a request that comes in pieces, and lives on", async () => {
		start();
		const wrong = [
			{ do: "view", codecs: ["h264"], width: 1, height: 1, display: -1 },
			{ do: "view", codecs: ["h264"], width: -5, height: 1 },
			{ do: "scroll", app: "Finder", dy: 1_000_000 },
			{ do: "click", app: "Finder", x: 1e300, y: 1, mayDisturb: true },
			{ do: "screenshot", app: "Finder", region: [0, 0, 1e300, 1] },
			{ do: "tree", app: "Finder", limit: -1 },
			{ do: "key", app: "Finder", key: "a", count: 1_000_000 },
		];
		for (const request of wrong) assert.equal((await driver.ask(request)).fields.code, "bad_request");
		const long = await driver.ask({ do: "type", app: "no such app", text: "x".repeat(99_000) });
		assert.equal(long.fields.code, "no_app");
		assert.equal((await driver.ask({ do: "ping" })).kind, KIND.answer);
	});

	it("does not begin what was taken back while it waited", async () => {
		start();
		const first = driver.tell({ do: "apps" });
		const second = driver.tell({ do: "apps" });
		driver.tell({ do: "cancel", request: second });
		assert.equal((await driver.answer(first)).kind, KIND.answer);
		assert.equal((await driver.answer(second)).fields.code, "stopped");
	});

	it("shows nothing of a view taken back at once", async (t) => {
		if (!may.screenRecording) return t.skip("no Screen Recording here");
		start();
		for (const ms of [0, 5, 40, 120]) {
			const id = driver.tell({ do: "view", codecs: ["h264"], width: 640, height: 400 });
			await rest(ms);
			driver.tell({ do: "unview", stream: id });
			await driver.answer(id);
			const { pictures } = driver;
			await rest(300);
			assert.equal(driver.pictures, pictures);
		}
		return undefined;
	});

	it("takes input only from who controls the screen, and none of it any more once it is given back", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		driver.send(KIND.input, id, moveTo({ x: 0.5, y: 0.5 }));
		await driver.ask({ do: "ping" });
		await rest(50);
		assert.deepEqual(driver.posted, []);
		assert.deepEqual((await driver.ask({ do: "control", stream: id, on: true })).fields, { controls: true });
		driver.send(KIND.input, id, pressKey(0xe1, true, 0));
		await until(() => driver.posted.length === 1, "the key down");
		// Far more text than there is time for, then everything let go: it overtakes the text.
		for (const record of typeText("x".repeat(60_000))) driver.send(KIND.input, id, record);
		await until(() => driver.posted.length > 5, "some of the text");
		driver.send(KIND.input, id, Uint8Array.of(7));
		await until(() => driver.posted.some(({ type, key }) => type === 12 && key === 56) && isUp(), "shift let go");
		await rest(100);
		const { length } = driver.posted;
		assert.ok(length < 2000, `${length} events`);
		await rest(100);
		assert.equal(driver.posted.length, length);
		await driver.ask({ do: "control", stream: id, on: false });
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		await rest(50);
		assert.equal(driver.posted.length, length);
		return undefined;
		/** Whether the last word on Shift is that it is up: its event then has no Shift in its flags. */
		function isUp(): boolean {
			return driver.posted.findLast(({ key }) => key === 56)?.flags === 0;
		}
	});

	it("shows and does nothing while the screen is locked, and lets go of what was held", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.some(({ type }) => type === 1), "the button down");
		await writeFile(locked, "");
		await until(() => driver.events.some((event) => event.locked === true), "the news of it", 500);
		await until(() => driver.posted.some(({ type }) => type === 2), "the button up", 500);
		const seen = [driver.pictures, driver.posted.length];
		driver.drawn(id);
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		assert.equal((await driver.ask({ do: "control", stream: id, on: true })).fields.code, "locked");
		assert.equal((await driver.ask({ do: "apps" })).fields.code, "locked");
		await rest(500);
		assert.deepEqual([driver.pictures, driver.posted.length], seen);
		await rm(locked);
		await until(() => driver.events.some((event) => event.locked === false), "the news of it");
		await until(() => driver.pictures > seen[0]!, "the picture again");
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		await rest(100);
		assert.equal(driver.posted.length, seen[1]);
		return undefined;
	});

	it("lets go of what is held when it is killed hard", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		driver.send(KIND.input, id, pressKey(0xe3, true, 0));
		driver.send(KIND.input, id, press(1, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.length === 2, "both down");
		driver.process.kill("SIGKILL");
		await until(() => driver.posted.some(({ type }) => type === 4), "the button up");
		await until(() => driver.posted.at(-1)?.key === 55 || driver.posted.at(-2)?.key === 55, "the key up");
		return undefined;
	});

	it("starts no other program in its own name, and gives no control without the process that lets go", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		const copy = join(folder, "driver");
		await copyFile(file, copy);
		start(copy);
		const id = await driver.view();
		// The file the driver runs from becomes another one, which would leave a trace.
		const ran = join(folder, "ran");
		await writeFile(join(folder, "other"), `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
		await rename(join(folder, "other"), copy);
		assert.equal((await driver.ask({ do: "control", stream: id, on: true })).fields.code, "failed");
		driver.send(KIND.input, id, pressKey(0xe1, true, 0));
		await rest(200);
		assert.deepEqual([driver.posted, existsSync(ran)], [[], false]);
		return undefined;
	});

	it("takes an item of a native menu and never leaves one open, also on another desktop", async (t) => {
		if (fieldApp === undefined || !may.accessibility) return t.skip("no app was named");
		start();
		const press = { do: "press", app: fieldApp, label: "Colour" };
		assert.equal((await driver.ask(press)).fields.code, "may_disturb");
		const { fields } = await driver.ask({ ...press, choose: "Green", mayDisturb: true });
		const { before, after } = fields.surroundings as Record<string, Record<string, unknown>>;
		assert.deepEqual([fields.chose, after!.keyboard], ["Green", before!.keyboard]);
		assert.equal(((await driver.ask({ ...press, mayDisturb: true })).fields.menu as unknown[]).length, 3);
		assert.match(String((await driver.ask({ do: "close_menu", app: fieldApp })).fields.did), /no menu is open/);
		return undefined;
	});

	it("ends when its input ends", async () => {
		start();
		await driver.ask({ do: "ping" });
		driver.process.stdin.end();
		await until(() => driver.process.exitCode === 0, "its end");
	});

	it("ends by itself when nothing is heard for long", async () => {
		// Looked at every 30 s; the real limit is ten minutes.
		driver = new Real({ COMPUTER_USE_SILENCE: "1" });
		await driver.ask({ do: "ping" });
		await until(() => driver.process.exitCode === 0, "its end", 35_000);
	});

	it("stops typing halfway when it is taken back or the screen is locked, and says how far it came", async (t) => {
		if (fieldApp === undefined || !may.accessibility) return t.skip("no app to type in was named");
		start();
		const text = "x".repeat(3000);
		const typing = driver.tell({ do: "type", app: fieldApp, label: "Catcher", text });
		await rest(700);
		driver.tell({ do: "cancel", request: typing });
		const taken = await driver.answer(typing);
		assert.equal(taken.fields.code, "stopped", JSON.stringify(taken.fields));
		assert.ok(Number(taken.fields.typed) > 5 && Number(taken.fields.typed) < 1000, String(taken.fields.typed));
		const again = driver.tell({ do: "type", app: fieldApp, label: "Catcher", text });
		await rest(700);
		await writeFile(locked, "");
		assert.equal((await driver.answer(again)).fields.code, "locked");
		return undefined;
	});
});
