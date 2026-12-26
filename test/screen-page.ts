// What the tests of a computer's screen in the app share (`screen-page-*.test.ts`), in a real browser at desktop and phone
// size: a recording of the macOS driver (`screen.fixture`) played by the stand-in, decoded and drawn, and what the
// person's mouse, keys and fingers send back. Browser tests, as they need the page's own decoder and canvas: they run with
// a Chromium that decodes H.264 named by `CHROMIUM_BIN`. `SCREEN_SHOTS` names a folder for the README's pictures.
// Several files, as those run at the same time and are what CI spreads over its machines: a new test goes where it fits,
// and a file that takes much longer than the others is split.

import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	ids,
	type OpenedPage,
	type OpenPageOptions,
	openPage,
	owner,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { type ScreenId, ScreenKind } from "../contract.ts";
import { passForMac, pluginCopy } from "./world.ts";

export const BROWSER = { timeout: 60_000, skip: process.env.CHROMIUM_BIN === undefined ? "no CHROMIUM_BIN" : false };

export let plugin: string;
let undo: () => Promise<void>;
export let folder: string;
/** What the driver was asked and given, a line each. */
export const log = async () =>
	(await readFile(join(folder, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
before(async () => {
	plugin = await pluginCopy();
	undo = await passForMac();
});
after(async () => {
	await undo();
	await rm(plugin, { recursive: true, force: true });
});

export let page: OpenedPage;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "screen-page-"));
	process.env.STAND_IN_LOG = join(folder, "log");
	process.env.STAND_IN_MISSING = join(folder, "missing");
	process.env.STAND_IN_NEWS = join(folder, "news");
});
afterEach(async () => {
	await page?.close(context);
	delete process.env.STAND_IN_LOG;
	delete process.env.STAND_IN_MISSING;
	delete process.env.STAND_IN_NEWS;
	await rm(folder, { recursive: true, force: true });
});

/** Opens `page`, which is closed after the test. */
export async function openWith(options: OpenPageOptions): Promise<void> {
	page = await openPage(options, context);
	skipped = 0;
}

/** Opens the page at `viewport` on a new screen in the Pi, as its owner. */
export async function openScreen(viewport: Viewport): Promise<ScreenId> {
	await openWith({ plugins: [plugin], as: (server, ctx) => owner(server, ctx), viewport });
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
export async function showScreen(): Promise<void> {
	const b = page.browser;
	await b.click("[data-screen-machine] button");
	await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
	await b.wait(`document.querySelector("[data-screen-note]") === null`);
	await until(async () => (await log()).some((line) => line.startsWith("drawn 6 4")), "the last picture drawn");
}

export async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`waited for ${what}; the driver's log: ${(await log()).join(" | ")}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** The canvas's colour at a point of the picture. */
export const colour = (x: number, y: number) =>
	page.browser.evaluate<number[]>(
		`[...document.querySelector("[data-screen] canvas").getContext("2d").getImageData(${x}, ${y}, 1, 1).data].slice(0, 3)`,
	);

/** Asserts that the colour at a point is near `wanted`. */
export async function near(x: number, y: number, wanted: readonly number[]): Promise<void> {
	const seen = await colour(x, y);
	const off = Math.max(...seen.map((value, at) => Math.abs(value - wanted[at]!)));
	assert.ok(off < 40, `${seen} at ${x},${y}, not near ${wanted}`);
}

/** The driver's news of the view it shows. */
export const news = (event: object) => appendFile(join(folder, "news"), `${JSON.stringify(event)}\n`);

/** Waits until nothing of the picture is left on the page. */
export const blank = () => page.browser.wait(`document.querySelector("[data-screen] canvas").width === 0`);

/** How many input messages came before `takeControl` was done: what a test did not do itself. */
let skipped = 0;

/** The input messages the driver got since then, in hex. */
export const inputs = async () =>
	(await log())
		.filter((line) => line.startsWith("input "))
		.map((line) => line.slice(6))
		.slice(skipped);

/** Fingers on the page, each at its point. */
export const touch = (type: string, ...points: { x: number; y: number }[]) =>
	page.browser.call("Input.dispatchTouchEvent", {
		type,
		touchPoints: points.map((point, id) => ({ ...point, id })),
	});

/** The buttons the driver was told of, in hex: which, down or up, how many clicks. */
export const buttons = async () => (await inputs()).filter((hex) => hex.startsWith("02")).map((hex) => hex.slice(2, 8));

export async function shot(name: string): Promise<void> {
	const { SCREEN_SHOTS } = process.env;
	if (SCREEN_SHOTS === undefined) return;
	const { data } = (await page.browser.call("Page.captureScreenshot", { format: "png" })) as { data: string };
	await writeFile(join(SCREEN_SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}

/** Clicks into the picture as a person does, with a finger where `byTouch`, and waits until the page controls it. */
export async function takeControl(byTouch = false): Promise<void> {
	const b = page.browser;
	const before = (await inputs()).length;
	if (byTouch) {
		const { x, y, width, height } = await b.box("[data-screen] canvas");
		await touch("touchStart", { x: x + width / 2, y: y + height / 2 });
		await touch("touchEnd");
	} else await b.click("[data-screen] canvas");
	await b.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "true"`);
	// That click counts too: it is through before a test looks at what comes.
	await until(
		async () => (await inputs()).slice(before).filter((hex) => hex.startsWith("02")).length >= 2,
		"the click",
	);
	skipped += (await inputs()).length;
}

export const watching = () =>
	page.browser.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "false"`);

export const views = async () => (await log()).filter((line) => line.startsWith("view ")).length;

/** Chooses display `display`. */
export const pickDisplay = (display: string) =>
	page.browser.evaluate(
		`{ const e = document.querySelector("[data-screen] select"); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, "${display}"); e.dispatchEvent(new Event("change", { bubbles: true })); }`,
	);

/** Says to the page that it is hidden, or seen again. */
export const hide = (hidden: boolean) =>
	page.browser.evaluate(
		`Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event("visibilitychange"))`,
	);
