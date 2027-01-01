// The rules of the macOS driver itself, on a Mac where it is built (`scripts/build-driver.sh`); skipped elsewhere. It sees
// the screen for a moment. What a viewer would do with the mouse and the keyboard it only says (`COMPUTER_USE_DRY_INPUT`):
// that the Mac takes it is not shown here. An agent's actions are real, in a window of the test's own behind all others
// (`mac-fields.swift`); a menu there has the keyboard for a moment. A file stands for a locked screen
// (`COMPUTER_USE_LOCKED_FILE`): that a real lock is noticed is not shown here either. The parts that need a permission are
// skipped where the Mac has not given it.

import assert from "node:assert/strict";
import { type ChildProcess, type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeFeedback, type Picture, parsePicture } from "../picture.ts";
import { Decoder, encode, KIND } from "../protocol.ts";
import { moveTo, press, pressKey, shortcut, typeText } from "../screen-input.ts";

const file = fileURLToPath(new URL("../driver/bin/computer-use-driver-macos", import.meta.url));
const skip = process.platform !== "darwin" || !existsSync(file);

/** Moves the pointer to where it is. */
const NUDGE = `import Cocoa
let at = CGEvent(source: nil)!.location
CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left)!.post(tap: .cghidEventTap)
usleep(50_000)
`;

/** A helper with no windows, like a browser's web content process. It never services Accessibility requests. */
const WINDOWLESS = `import Cocoa
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()
print("ready")
fflush(stdout)
_ = readLine()
`;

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
	onPicture: (kind: number, stream: number, picture: Picture) => void = () => {};
	#last = 0;

	constructor(env: Record<string, string>, path = file) {
		this.process = spawn(path, { env: { ...process.env, COMPUTER_USE_DRY_INPUT: "1", ...env }, stdio: "pipe" });
		const decoder = new Decoder(({ kind, id, body }) => {
			if (kind === KIND.video || kind === KIND.still) {
				this.pictures++;
				this.onPicture(kind, id, parsePicture(body));
			} else if (kind !== KIND.bytes) {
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

/** A viewer's answer, as large as a phone's. */
const DRAWN = { video: 0, still: 0, needsKey: false, needsSharp: false, width: 1170, height: 760 };

const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the macOS driver", { skip }, () => {
	let folder: string;
	let locked: string;
	let dragged: string;
	/** Which permissions this Mac gives it. */
	let may: Record<string, boolean>;
	let driver: Real;
	const start = (path?: string) => {
		driver?.process.kill("SIGKILL");
		driver = new Real({ COMPUTER_USE_LOCKED_FILE: locked, COMPUTER_USE_DRAG_FILE: dragged }, path);
		return driver;
	};
	before(async () => {
		folder = await mkdtemp(join(tmpdir(), "mac-driver-"));
		locked = join(folder, "locked");
		dragged = join(folder, "dragged");
		const { fields } = await start().ask({ do: "status" });
		const permissions = fields.permissions as { readonly id: string; readonly granted: boolean }[];
		may = Object.fromEntries(permissions.map(({ id, granted }) => [id, granted]));
		driver.process.kill("SIGKILL");
	});
	afterEach(async () => {
		driver.process.kill("SIGKILL");
		await rm(locked, { force: true });
		await rm(dragged, { force: true });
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

	it("lists a named windowless helper without waiting for Accessibility", async (t) => {
		if (!may.accessibility) return t.skip("no Accessibility here");
		const built = join(folder, "windowless");
		await writeFile(`${built}.swift`, WINDOWLESS);
		execFileSync("swiftc", [`${built}.swift`, "-o", built]);
		const helper = spawn(built);
		t.after(() => {
			helper.stdin.end();
		});
		await until(() => helper.stdout.read() !== null, "the windowless helper");
		await start().ask({ do: "ping" });
		const id = driver.tell({ do: "apps", app: String(helper.pid) });
		// Even one unanswered Accessibility question takes two seconds.
		await until(() => driver.said.has(id), "the windowless app", 1500);
		const { fields } = await driver.answer(id);
		const apps = fields.apps as { pid: number; windows: unknown[] }[];
		assert.equal(apps[0]?.pid, helper.pid);
		assert.deepEqual(apps[0]?.windows, []);
	});

	it("does not begin what was taken back while it waited", async () => {
		start();
		const first = driver.tell({ do: "apps" });
		const second = driver.tell({ do: "apps" });
		driver.tell({ do: "cancel", request: second });
		assert.equal((await driver.answer(first)).kind, KIND.answer);
		assert.equal((await driver.answer(second)).fields.code, "stopped");
	});

	it("sends nothing of a view taken back at once, however much is asked of it", async (t) => {
		if (!may.screenRecording) return t.skip("no Screen Recording here");
		start();
		for (const ms of [0, 5, 40, 120]) {
			const id = driver.tell({ do: "view", codecs: ["h264"], width: 640, height: 400 });
			await rest(ms);
			driver.tell({ do: "unview", stream: id });
			await driver.answer(id);
			// All that is on its way arrives; then a viewer that takes every picture and asks for more gets none.
			await driver.ask({ do: "ping" });
			await rest(50);
			const { pictures } = driver;
			for (let turn = 0; turn < 20; turn++) {
				driver.drawn(id);
				await rest(20);
			}
			assert.equal(driver.pictures, pictures);
		}
		return undefined;
	});

	it("sends the quiet screen sharp in small pieces, no more ahead of a viewer than the line holds", async (t) => {
		if (!may.screenRecording) return t.skip("no Screen Recording here");
		start();
		const stills: Picture[] = [];
		driver.onPicture = (kind, stream, picture) => {
			if (kind === KIND.still) stills.push(picture);
			// It draws the video, and no still for now.
			else driver.send(KIND.feedback, stream, encodeFeedback({ ...DRAWN, video: picture.number }));
		};
		const id = driver.tell({ do: "view", codecs: ["h264"], width: DRAWN.width, height: DRAWN.height });
		const { fields } = await driver.answer(id);
		await until(() => stills.length > 0, "a still");
		await rest(600);
		const [width, height] = [Number(fields.width), Number(fields.height)];
		const pixels = (all: readonly Picture[]) =>
			all.reduce((sum, { places: [place] }) => sum + place!.width * place!.height, 0);
		assert.ok(stills.every((one) => pixels([one]) <= 96_000));
		const unanswered = stills.reduce((sum, { data }) => sum + data.length, 0);
		assert.ok(unanswered < 400_000, `${unanswered} bytes nobody has drawn`);
		// Answered, the rest comes.
		driver.onPicture = (kind, stream, { number }) => {
			const all = { ...DRAWN, [kind === KIND.still ? "still" : "video"]: number };
			driver.send(KIND.feedback, stream, encodeFeedback(all));
		};
		const before = driver.pictures;
		driver.send(KIND.feedback, id, encodeFeedback({ ...DRAWN, still: stills.at(-1)!.number, needsSharp: true }));
		await until(() => driver.pictures - before >= Math.floor((width * height) / 96_000), "all of it sharp");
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
		// Said once, not at each of them.
		driver.send(KIND.input, id, moveTo({ x: 0.6, y: 0.5 }));
		await driver.ask({ do: "ping" });
		assert.equal(driver.events.filter(({ ignored }) => ignored === "no_control").length, 1);
		assert.deepEqual((await driver.ask({ do: "control", stream: id, on: true })).fields, { controls: true });
		driver.send(KIND.input, id, pressKey(0xe1, true, 0));
		await until(() => driver.posted.length === 1, "the key down");
		// Far more text than there is time for, then everything let go: it overtakes the text.
		driver.send(KIND.input, id, typeText("x".repeat(20_000)) as Uint8Array);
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

	it("does what two viewers send one whole message after the other, and lets each go of their own", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const [one, two] = [await driver.view(), await driver.view()];
		for (const stream of [one, two]) await driver.ask({ do: "control", stream, on: true });
		await rest(1200);
		const typed = () => driver.posted.map(({ type, text }) => (type === 10 ? String(text) : "")).join("");
		for (let turn = 0; turn < 5; turn++) {
			for (const [stream, letter] of [
				[one, "a"],
				[two, "b"],
			] as const)
				driver.send(KIND.input, stream, typeText(letter.repeat(100)) as Uint8Array);
		}
		await until(() => typed().length === 1000, "both texts");
		assert.equal(typed(), `${"a".repeat(100)}${"b".repeat(100)}`.repeat(5));
		driver.send(KIND.input, one, press(0, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.at(-1)?.type === 1, "the button down");
		await driver.ask({ do: "unview", stream: two });
		await rest(100);
		assert.equal(driver.posted.at(-1)?.type, 1);
		await driver.ask({ do: "unview", stream: one });
		await until(() => driver.posted.at(-1)?.type === 2, "the button up");
		return undefined;
	});

	it("says when it has done what a viewer sent, a long text only at its end, and one that was let go too", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		const done = () => driver.events.findLast(({ did }) => did !== undefined)?.did;
		driver.send(KIND.input, id, moveTo({ x: 0.5, y: 0.5 }));
		driver.send(KIND.input, id, typeText("x".repeat(20_000)) as Uint8Array);
		await until(() => driver.posted.length > 100, "some of the text");
		assert.equal(done(), undefined);
		const began = Date.now();
		await until(() => done() === 1, "its end", 20_000);
		console.log(`20,000 letters took ${Date.now() - began} ms`);
		assert.equal(driver.posted.filter(({ type, text }) => type === 10 && text !== "").length, 1000);
		driver.send(KIND.input, id, typeText("x".repeat(20_000)) as Uint8Array);
		driver.send(KIND.input, id, Uint8Array.of(7));
		await until(() => done() === 3, "both", 500);
		return undefined;
	});

	it("leaves out what waited for a long text for more than a second, but lets go of what is held", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		driver.send(KIND.input, id, typeText("x".repeat(10_000)) as Uint8Array);
		driver.send(KIND.input, id, press(1, true, 1, { x: 0.5, y: 0.5 }));
		driver.send(KIND.input, id, press(0, false, 1, { x: 0.5, y: 0.5 }));
		const news = () => driver.events.filter(({ did }) => did !== undefined);
		await until(() => news().length === 4, "all of it", 20_000);
		assert.deepEqual(news(), [{ did: 1 }, { did: 2 }, { did: 3, late: true }, { did: 4 }]);
		// Left went down and up, right never did.
		assert.deepEqual([driver.posted[0]!.type, driver.posted.at(-1)!.type], [1, 2]);
		assert.equal(
			driver.posted.some(({ type }) => type === 3),
			false,
		);
		return undefined;
	});

	it("types no word without the click it was to follow, however soon the word came", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		const typed = () => driver.posted.map(({ type, text }) => (type === 10 ? String(text) : "")).join("");
		const news = () => driver.events.filter(({ did }) => did !== undefined);
		const began = Date.now();
		driver.send(KIND.input, id, typeText("x".repeat(8000)) as Uint8Array);
		await rest(400);
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		// Again and again until long after the text is done: some of it comes when the click is late and the word is not.
		let sent = 2;
		while (news().length === 0 || Date.now() - began < 1000) {
			driver.send(KIND.input, id, typeText("password") as Uint8Array);
			sent++;
			await rest(50);
		}
		driver.send(KIND.input, id, typeText("password") as Uint8Array);
		await until(() => news().length === sent + 1, "all of it", 20_000);
		assert.deepEqual([typed().length, news().filter(({ late }) => late === true).length], [8000, 1]);
		// The plugin's release is the word that it knows.
		driver.send(KIND.input, id, Uint8Array.of(7));
		driver.send(KIND.input, id, typeText("password") as Uint8Array);
		await until(() => typed().endsWith("password"), "typing again");
		return undefined;
	});

	it("goes on after a long text though the pointer moved all the while: a late move is only left out", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		const news = () => driver.events.filter(({ did }) => did !== undefined);
		driver.send(KIND.input, id, typeText("x".repeat(8000)) as Uint8Array);
		for (let turn = 1; news().length === 0; turn++) {
			driver.send(KIND.input, id, moveTo({ x: (turn % 100) / 100, y: 0.5 }));
			await rest(20);
		}
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		driver.send(KIND.input, id, press(0, false, 1, { x: 0.5, y: 0.5 }));
		await until(() => news().length === 3, "a click after it");
		assert.deepEqual(news(), [{ did: 1 }, { did: 2 }, { did: 3 }]);
		assert.deepEqual(
			driver.posted.slice(-2).map(({ type }) => type),
			[1, 2],
		);
		return undefined;
	});

	it("gives nobody the control where the person at the Mac would go unnoticed, and goes on showing the screen", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		driver = new Real({ COMPUTER_USE_BLIND: "1" });
		const id = await driver.view();
		const { fields } = await driver.ask({ do: "control", stream: id, on: true });
		assert.match(String(fields.message), /own mouse and keyboard/);
		driver.send(KIND.input, id, moveTo({ x: 0.5, y: 0.5 }));
		await until(() => driver.pictures > 0, "a picture");
		assert.deepEqual(driver.posted, []);
		return undefined;
	});

	it("lets the person at the Mac have it while they use their own mouse, and the others again after", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		// Another program's event passes for theirs: a move of the pointer to where it is.
		const nudge = join(folder, "nudge");
		await writeFile(`${nudge}.swift`, NUDGE);
		execFileSync("swiftc", [`${nudge}.swift`, "-o", nudge]);
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		assert.deepEqual(driver.events, [{ used: false }]);
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.length === 1, "the button down");
		execFileSync(nudge);
		await until(() => driver.events.some(({ used }) => used === true), "the news of it", 1000);
		await until(() => driver.posted.at(-1)?.type === 2, "the button up", 500);
		const { length } = driver.posted;
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		await rest(200);
		assert.equal(driver.posted.length, length);
		await until(() => driver.events.at(-1)?.used === false, "the news that they rest", 2000);
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		await until(() => driver.posted.length === length + 1, "input again", 1000);
		return undefined;
	});

	it("shows and does nothing while the screen counts as locked, and lets go of what was held", async (t) => {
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
		// That view stays over, whatever is asked of it; another one shows the screen.
		driver.drawn(id);
		driver.send(KIND.input, id, moveTo({ x: 0.1, y: 0.1 }));
		await rest(400);
		assert.deepEqual([driver.pictures, driver.posted.length], seen);
		driver.drawn(await driver.view());
		await until(() => driver.pictures > seen[0]!, "a picture of the next view");
		return undefined;
	});

	it("lets the modifiers of a shortcut go as keys: one only marked on the key would stay down for macOS", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		const [SHIFT, COMMAND] = [1, 8];
		driver.send(KIND.input, id, shortcut(SHIFT | COMMAND, "t"));
		await until(() => driver.posted.length === 6, "the shortcut");
		// Each key, whether it is down after it, and the modifiers its event carries.
		const marks = (flags: unknown) => [SHIFT, COMMAND].map((mark) => (Number(flags) & mark) !== 0);
		const seen = driver.posted.map(({ type, key, flags }) => [type, key, ...marks(flags)]);
		const [changed, down, up] = [12, 10, 11];
		const t5 = seen[2]![1];
		assert.deepEqual(seen, [
			[changed, 56, true, false],
			[changed, 55, true, true],
			[down, t5, true, true],
			[up, t5, true, true],
			[changed, 55, true, false],
			[changed, 56, false, false],
		]);
		return undefined;
	});

	it("leaves a modifier down that is held by itself, whatever is pressed and clicked meanwhile", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		const [SHIFT, SHIFT_KEY, ARROW] = [1, 0xe1, 0x4f];
		for (const record of [
			pressKey(SHIFT_KEY, true, SHIFT),
			pressKey(ARROW, true, SHIFT),
			pressKey(ARROW, false, SHIFT),
			press(0, true, 1, { x: 0.5, y: 0.5 }),
			press(0, false, 1, { x: 0.5, y: 0.5 }),
			pressKey(SHIFT_KEY, false, 0),
		])
			driver.send(KIND.input, id, record);
		const isUp = () => driver.posted.length > 2 && driver.posted.at(-1)!.key === 56;
		await until(isUp, "Shift let go");
		const seen = driver.posted.filter(({ type }) => type !== 5);
		assert.deepEqual(
			seen.map(({ type, flags }) => [type, (Number(flags) & SHIFT) !== 0]),
			[
				[12, true],
				[10, true],
				[11, true],
				[1, true],
				[2, true],
				[12, false],
			],
		);
		return undefined;
	});

	it("has what is held let go by its second process when it is killed hard", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		driver.send(KIND.input, id, pressKey(0xe3, true, 0));
		driver.send(KIND.input, id, press(1, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.length === 2, "both down");
		driver.process.kill("SIGKILL");
		await until(() => driver.posted.some(({ type }) => type === 4), "the button up");
		const command = () => driver.posted.findLast(({ key }) => key === 55);
		// Its flags say whether Command is down after it.
		await until(() => command()?.flags === 0, "the key up");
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

	describe("in a window of the test's own", () => {
		let fields: ChildProcess;
		let app: string;
		const text = "x".repeat(3000);
		/** What element `label` holds, as the app says it. */
		const holds = async (label: string) => {
			const { fields } = await driver.ask({ do: "tree", app, label, offscreen: true });
			const found = fields.elements as readonly { readonly label?: string; readonly value?: string }[];
			return found.find((one) => one.label === label)?.value ?? "";
		};
		before(async () => {
			if (!may.accessibility) return;
			const built = join(folder, "mac-fields");
			execFileSync("swiftc", [fileURLToPath(new URL("mac-fields.swift", import.meta.url)), "-o", built]);
			// The driver runs already, and has looked at the apps before: it sees one that starts later.
			start();
			await driver.ask({ do: "apps" });
			fields = spawn(built, { stdio: ["pipe", "ignore", "inherit"] });
			app = String(fields.pid);
			for (let turn = 0; turn < 60; turn++) {
				const { fields: seen } = await driver.ask({ do: "tree", app });
				if (seen.elements !== undefined) return;
				await rest(50);
			}
			assert.fail("the driver does not see an app started after it");
		});
		after(() => fields?.kill());

		it("types what it says it typed, and stops halfway when it is taken back or the screen is locked", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			assert.equal((await driver.ask({ do: "type", app, label: "Keys", text: "grün" })).fields.arrived, "yes");
			assert.equal(await holds("Keys"), "grün");
			let before = 4;
			for (const [code, stop] of [
				["stopped", (id: number) => void driver.tell({ do: "cancel", request: id })],
				["locked", () => writeFile(locked, "")],
			] as const) {
				const id = driver.tell({ do: "type", app, label: "Keys", text });
				await rest(900);
				await stop(id);
				const { fields } = await driver.answer(id);
				assert.equal(fields.code, code, JSON.stringify(fields));
				const typed = Number(fields.typed);
				assert.ok(typed > 5 && typed < 1500, String(typed));
				await rm(locked, { force: true });
				await rest(300);
				const { valueLength, value } = await whole("Keys");
				assert.equal(valueLength ?? value?.length, before + typed);
				before += typed;
			}
			return undefined;
			/** Element `label` as the tree gives it: a long value by its length. */
			async function whole(label: string): Promise<{ readonly value?: string; readonly valueLength?: number }> {
				const { fields } = await driver.ask({ do: "tree", app, label, role: "TextArea" });
				return (fields.elements as object[])[0]!;
			}
		});

		it("stops when the focus moves on by itself: no more than what was on its way reaches the next field", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const { fields } = await driver.ask({ do: "type", app, label: "Short", text: "y".repeat(200) });
			assert.equal(fields.code, "no_focus", JSON.stringify(fields));
			await rest(200);
			assert.equal(await holds("Short"), "yyyyy");
			// Before each key it is looked who has the focus, but an app takes a key a moment after it was sent.
			assert.ok((await holds("Next")).length <= 2, await holds("Next"));
		});

		it("tells nothing of what it read once the screen is locked, in a refusal neither", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const press = { do: "press", app, role: "TextArea" };
			assert.equal(((await driver.ask(press)).fields.candidates as unknown[]).length, 9);
			// Locked at some moment of the search: whatever is answered then says nothing of the fields.
			for (let ms = 0; ms < 30; ms += 3) {
				const id = driver.tell(press);
				await rest(ms);
				await writeFile(locked, "");
				const { fields } = await driver.answer(id);
				if (fields.code !== "ambiguous") assert.deepEqual([fields.code, fields.candidates], ["locked", undefined]);
				await rm(locked);
			}
			// A place outside is refused with the window's title and place: not then.
			const outside = { do: "click", app, x: 90_000, y: 5, mayDisturb: true };
			assert.notEqual((await driver.ask(outside)).fields.window, undefined);
			for (let ms = 0; ms < 30; ms += 3) {
				const id = driver.tell(outside);
				await rest(ms);
				await writeFile(locked, "");
				const { fields } = await driver.answer(id);
				if (fields.code !== "bad_request") assert.deepEqual([fields.code, fields.window], ["locked", undefined]);
				await rm(locked);
			}
			return undefined;
		});

		it("says of a long text what shows, as the app says it or by where its characters are, and what is selected", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const texts = (await driver.ask({ do: "tree", app, role: "TextArea" })).fields.elements as Record<
				string,
				unknown
			>[];
			const of = (label: string) => texts.find((one) => one.label === label)!;
			const lines = (word: string, from: number, to: number) =>
				Array.from({ length: to - from + 1 }, (_, at) => word.replace("#", String(from + at))).join("\n");
			const editor = of("Editor");
			assert.ok(String(editor.value).startsWith("row 1 of an editor\n") && String(editor.value).length === 500);
			assert.match(String(editor.inView), /^row 29\d of an editor\n[\s\S]*row 300 of an editor/);
			assert.ok(Number(editor.inViewFrom) > 5000);
			assert.equal(editor.selected, "row 300 of an editor");
			// An app that calls all of it visible is not believed.
			const line = "line # of a long text";
			assert.equal(of("Everything").inView, lines(line, 200, 203));
			assert.equal(of("Everything").inViewFrom, lines(line, 1, 199).length + 1);
			assert.deepEqual([of("No places").inView, of("No places").inViewUnknown], [undefined, true]);
			const { end, inView, inViewUnknown } = of("A terminal");
			assert.deepEqual([end, inView, inViewUnknown], [lines(line, 1, 400).slice(-2000), undefined, undefined]);
			// One that counts in another text gives the words.
			assert.equal(of("Another text").inView, "line 390 of a long text");
			assert.deepEqual(of("Secret").states, ["password"]);
			for (const field of ["inView", "inViewUnknown", "end", "selected"])
				assert.equal(of("Secret")[field], undefined);
			return undefined;
		});

		it("takes an item of a native menu, and leaves none open and the keyboard where it was", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const press = { do: "press", app, label: "Colour" };
			assert.equal((await driver.ask(press)).fields.code, "may_disturb");
			assert.equal(await holds("Colour"), "Red");
			const { fields } = await driver.ask({ ...press, choose: "Green", mayDisturb: true });
			const { before, after } = fields.surroundings as Record<string, Record<string, unknown>>;
			assert.deepEqual([fields.chose, after!.keyboard], ["Green", before!.keyboard]);
			assert.equal(await holds("Colour"), "Green");
			assert.equal(((await driver.ask({ ...press, mayDisturb: true })).fields.menu as unknown[]).length, 3);
			assert.match(String((await driver.ask({ do: "close_menu", app })).fields.did), /no menu is open/);
			return undefined;
		});

		it("waits for a drag in its window to end, and refuses when it does not", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const press = { do: "press", app, label: "Colour", choose: "Red", mayDisturb: true };
			await writeFile(dragged, "");
			const { fields } = await driver.ask(press);
			assert.equal(fields.code, "busy", JSON.stringify(fields));
			const id = driver.tell(press);
			await rest(400);
			assert.equal(driver.said.has(id), false);
			await rm(dragged);
			assert.equal((await driver.answer(id)).fields.chose, "Red");
			assert.equal((await driver.ask({ ...press, choose: "Green" })).fields.chose, "Green");
			return undefined;
		});

		it("begins nothing any more once its input ended, and stops what it does", async (t) => {
			if (!may.accessibility) return t.skip("no Accessibility here");
			start();
			const length = (await holds("Next")).length;
			driver.tell({ do: "type", app, label: "Next", text });
			driver.tell({ do: "press", app, label: "Colour", choose: "Blue", mayDisturb: true });
			await rest(900);
			driver.process.stdin.end();
			const ended = Date.now();
			await until(() => driver.process.exitCode === 0, "its end");
			assert.ok(Date.now() - ended < 1500, `${Date.now() - ended} ms`);
			start();
			assert.ok((await holds("Next")).length < length + 500);
			assert.equal(await holds("Colour"), "Green");
		});
	});

	it("lets go of what a viewer holds when its input ends", async (t) => {
		if (!may.screenRecording || !may.accessibility) return t.skip("permissions are missing here");
		start();
		const id = await driver.view();
		await driver.ask({ do: "control", stream: id, on: true });
		driver.send(KIND.input, id, press(0, true, 1, { x: 0.5, y: 0.5 }));
		await until(() => driver.posted.length === 1, "the button down");
		driver.process.stdin.end();
		await until(() => driver.process.exitCode === 0, "its end");
		assert.equal(driver.posted.at(-1)?.type, 2);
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
});
