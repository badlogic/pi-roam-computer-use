// A computer's screen in the app, in a real browser at desktop and phone size: a recording of the macOS driver
// (`screen.fixture`) played by the stand-in, decoded and drawn, and what the person's mouse, keys and fingers send back.
// A browser test, as it needs the page's own decoder and canvas: it runs with a Chromium that decodes H.264 named by
// `CHROMIUM_BIN`. `SCREEN_SHOTS` names a folder for the README's pictures.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	DESKTOP,
	ids,
	type OpenedPage,
	openPage,
	owner,
	PHONE,
	person,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { type ScreenId, ScreenKind } from "../contract.ts";
import { passForMac, pluginCopy } from "./world.ts";

const BROWSER = { timeout: 60_000, skip: process.env.CHROMIUM_BIN === undefined ? "no CHROMIUM_BIN" : false };

let plugin: string;
let undo: () => Promise<void>;
let folder: string;
/** What the driver was asked and given, a line each. */
const log = async () => (await readFile(join(folder, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
before(async () => {
	plugin = await pluginCopy();
	undo = await passForMac();
});
after(async () => {
	await undo();
	await rm(plugin, { recursive: true, force: true });
});

let page: OpenedPage;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "screen-page-"));
	process.env.STAND_IN_LOG = join(folder, "log");
	process.env.STAND_IN_MISSING = join(folder, "missing");
});
afterEach(async () => {
	await page?.close(context);
	delete process.env.STAND_IN_LOG;
	delete process.env.STAND_IN_MISSING;
	await rm(folder, { recursive: true, force: true });
});

/** Opens the page at `viewport` on a new screen in the Pi, as its owner. */
async function openScreen(viewport: Viewport): Promise<ScreenId> {
	page = await openPage({ plugins: [plugin], as: (server, ctx) => owner(server, ctx), viewport }, context);
	const pi = await page.server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const link = await page.server.client(page.as, context);
	const screen = await link.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "make")!;
		const made = await place.makeThing({ kind: ScreenKind.name, name: "My Mac", input: {} }, ctx);
		return ids.thing(made.thing, ScreenKind);
	}, context);
	await page.open(`/at/w/${pi}/t/${screen}`);
	return screen;
}

/** Chooses This device and waits for its whole recording to be drawn. */
async function showScreen(): Promise<void> {
	const b = page.browser;
	await b.click("[data-screen-machine] button");
	await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
	await b.wait(`document.querySelector("[data-screen-note]") === null`);
	await until(async () => (await log()).some((line) => line.startsWith("drawn 6 4")), "the last picture drawn");
}

async function until(done: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`waited for ${what}; the driver's log: ${(await log()).join(" | ")}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** The canvas's colour at a point of the picture. */
const colour = (x: number, y: number) =>
	page.browser.evaluate<number[]>(
		`[...document.querySelector("[data-screen] canvas").getContext("2d").getImageData(${x}, ${y}, 1, 1).data].slice(0, 3)`,
	);

/** Asserts that the colour at a point is near `wanted`. */
async function near(x: number, y: number, wanted: readonly number[]): Promise<void> {
	const seen = await colour(x, y);
	const off = Math.max(...seen.map((value, at) => Math.abs(value - wanted[at]!)));
	assert.ok(off < 40, `${seen} at ${x},${y}, not near ${wanted}`);
}

/** The input messages the driver got, in hex. */
const inputs = async () => (await log()).filter((line) => line.startsWith("input ")).map((line) => line.slice(6));

async function shot(name: string): Promise<void> {
	const { SCREEN_SHOTS } = process.env;
	if (SCREEN_SHOTS === undefined) return;
	const { data } = (await page.browser.call("Page.captureScreenshot", { format: "png" })) as { data: string };
	await writeFile(join(SCREEN_SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}

it(
	"opens watching, draws the video and its sharp stills, and works mouse and keys once control is taken",
	BROWSER,
	async () => {
		await openScreen(DESKTOP);
		await showScreen();
		const b = page.browser;
		// The square moved twice since the first picture: it is yellow where it is now, blue where it was.
		await near(440, 240, [255, 255, 0]);
		await near(80, 240, [40, 80, 200]);
		await near(600, 20, [40, 80, 200]);
		await shot("1-watching");

		await b.click("[data-screen] canvas");
		assert.deepEqual(await inputs(), []);
		await b.click("[data-screen-control]");
		await b.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "true"`);
		await b.click("[data-screen] canvas");
		await until(async () => (await inputs()).filter((hex) => hex.startsWith("02")).length === 2, "a click");
		const middle = (await inputs()).find((hex) => hex.startsWith("02"))!;
		assert.deepEqual(middle.slice(0, 8), "02000101");
		const at = Buffer.from(middle, "hex");
		for (const offset of [4, 6]) assert.ok(Math.abs(at.readUInt16LE(offset) - 32_768) < 400);
		await b.call("Input.insertText", { text: "grün 👋" });
		await until(
			async () => (await inputs()).some((hex) => hex.endsWith(Buffer.from("grün 👋").toString("hex"))),
			"the text",
		);
		for (const type of ["keyDown", "keyUp"])
			await b.call("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await b.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "s", code: "KeyS", modifiers: 4 });
		await until(async () => (await inputs()).some((hex) => hex === "06080173"), "cmd+s");
		assert.ok((await inputs()).includes("0401290000") && (await inputs()).includes("0400290000"));
		await shot("2-controlling");

		await b.click("[data-screen-control]");
		await until(async () => (await inputs()).at(-1) === "07", "everything let go");
		assert.deepEqual(b.errors, []);
	},
);

it(
	"is worked with fingers on a phone: tap, long press, two fingers, pinch, and the keys its keyboard lacks",
	BROWSER,
	async () => {
		await openScreen(PHONE);
		await showScreen();
		const b = page.browser;
		await near(440, 240, [255, 255, 0]);
		await b.click("[data-screen-control]");
		await b.wait(`document.querySelector("[data-screen-keys]") !== null`);
		await b.settled("[data-screen-keys]");
		const { x, y, width, height } = await b.box("[data-screen] canvas");
		const middle = { x: x + width / 2, y: y + height / 2 };
		const touch = (type: string, ...points: { x: number; y: number }[]) =>
			b.call("Input.dispatchTouchEvent", { type, touchPoints: points.map((point, id) => ({ ...point, id })) });
		const count = async (start: string) => (await inputs()).filter((hex) => hex.startsWith(start)).length;

		await touch("touchStart", middle);
		await touch("touchEnd");
		await until(async () => (await count("0200")) === 2, "a tap's click");
		await touch("touchStart", middle);
		await until(async () => (await count("0201")) === 2, "a long press's right click");
		await touch("touchEnd");
		assert.equal(await count("0200"), 2);

		const pair = (dy: number, apart: number) => [
			{ x: middle.x - apart, y: middle.y + dy },
			{ x: middle.x + apart, y: middle.y + dy },
		];
		await touch("touchStart", ...pair(0, 40));
		for (const dy of [-10, -20, -30, -40]) await touch("touchMove", ...pair(dy, 40));
		await touch("touchEnd");
		await until(async () => (await count("03")) > 0, "scrolling");
		const scrolled = Buffer.from((await inputs()).find((hex) => hex.startsWith("03"))!, "hex");
		assert.ok(scrolled.readInt16LE(3) > 0, "fingers up scroll down");

		const scrolls = await count("03");
		await touch("touchStart", ...pair(0, 40));
		for (const apart of [60, 80, 100, 120]) await touch("touchMove", ...pair(0, apart));
		await touch("touchEnd");
		await b.wait(`/scale\\((2|3)/.test(document.querySelector("[data-screen] canvas").style.transform)`);
		assert.equal(await count("03"), scrolls);
		await shot("3-phone");

		await b.click("[data-screen-keys] button:nth-of-type(2)");
		await until(async () => (await inputs()).includes("0400290000"), "Esc");
		// ⌘ held for the next letter, then let go.
		await b.click("[data-screen-keys] button:nth-of-type(8)");
		await b.click("[data-screen-keys] button:nth-of-type(1)");
		await b.call("Input.insertText", { text: "c" });
		await until(async () => (await inputs()).includes("06080163"), "cmd+c");
		await b.wait(`document.querySelector('[data-screen-keys] [aria-pressed="true"]') === null`);
		assert.deepEqual(b.errors, []);
	},
);

it(
	"names the permission a computer lacks and the program it belongs to, and shows the screen once it is granted",
	BROWSER,
	async () => {
		await writeFile(join(folder, "missing"), "screenRecording");
		await openScreen(DESKTOP);
		const b = page.browser;
		await b.click("[data-screen-machine] button");
		await b.wait(
			`document.querySelector("[data-screen-note] [data-computer]")?.textContent.includes("Screen Recording")`,
		);
		assert.match(await b.text("[data-screen-note]"), /"pi-env" in System Settings/);
		assert.equal(await b.evaluate(`document.querySelector("[data-screen-control]").disabled`), true);
		await shot("4-permission");
		await rm(join(folder, "missing"));
		await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
		await b.wait(`document.querySelector("[data-screen-note]") === null`);
		assert.deepEqual(b.errors, []);
	},
);

it("stops the driver's pictures and lets everything go when the tab closes", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await page.browser.click("[data-screen-control]");
	await page.browser.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "true"`);
	await page.browser.open("about:blank");
	await until(async () => (await log()).includes("unview"), "the stream's end");
	const last = (await log()).filter((line) => line === "unview" || line === "input 07");
	assert.deepEqual(last.slice(-2), ["input 07", "unview"]);
});

it("shows who controls it, and ends for a person at once when their right goes", BROWSER, async () => {
	const screen = await openScreen(DESKTOP);
	await showScreen();
	await page.browser.click("[data-screen-control]");
	const pi = await page.server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const ann = await person(page.server, { name: "Ann", in: [pi], role: "editor" }, context);
	const link = await page.server.client(ann, context);
	// An Editor has neither right: they are an Admin's.
	await link.root(async (ctx) => {
		const held = await ctx.get(ScreenKind.contract, { workspace: pi, thing: screen }).catch(() => undefined);
		assert.equal(held?.granted.has("watch") ?? false, false);
	}, context);
	const own = await page.server.client(page.as, context);
	await own.root(async (ctx) => {
		const held = withTicks(await ctx.get(ScreenKind.contract, { workspace: pi, thing: screen }), "watch")!;
		await until(async () => held.watchers.value.some(({ controls }) => controls), "the one who controls it");
		assert.equal(held.watchers.value.length, 1);
	}, context);
	// Another machine chosen, or a right gone, ends the socket: here the thing goes.
	await own.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
		await place.removeThing({ thing: screen }, ctx);
	}, context);
	await until(async () => (await log()).includes("unview"), "the stream's end");
	assert.equal((await inputs()).at(-1), "07");
});
