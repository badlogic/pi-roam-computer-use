// A computer's screen in the app, in a real browser at desktop and phone size: a recording of the macOS driver
// (`screen.fixture`) played by the stand-in, decoded and drawn, and what the person's mouse, keys and fingers send back.
// A browser test, as it needs the page's own decoder and canvas: it runs with a Chromium that decodes H.264 named by
// `CHROMIUM_BIN`. `SCREEN_SHOTS` names a folder for the README's pictures.

import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	ThingsList,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	DESKTOP,
	ids,
	type OpenedPage,
	type OpenPageOptions,
	openPage,
	owner,
	PHONE,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { type ScreenId, ScreenKind } from "../contract.ts";
import { encodePoint } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { press } from "../screen-input.ts";
import { type Both, hand, traceOf } from "./fingers.ts";
import { plainPage } from "./plain-page.ts";
import { passForMac, pluginCopy, thisDevice } from "./world.ts";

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
	process.env.STAND_IN_NEWS = join(folder, "news");
});
afterEach(async () => {
	await page?.close(context);
	delete process.env.STAND_IN_LOG;
	delete process.env.STAND_IN_MISSING;
	delete process.env.STAND_IN_NEWS;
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

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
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

/** The driver's news of the view it shows. */
const news = (event: object) => appendFile(join(folder, "news"), `${JSON.stringify(event)}\n`);

/** Waits until nothing of the picture is left on the page. */
const blank = () => page.browser.wait(`document.querySelector("[data-screen] canvas").width === 0`);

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
		await until(async () => (await log()).includes("control off"), "the control given back");
		assert.deepEqual(b.errors, []);
	},
);

it(
	"is worked with fingers that point where they touch: tap, long press, two fingers, pinch, and the keys its keyboard lacks",
	BROWSER,
	async () => {
		await openScreen(PHONE);
		await showScreen();
		const b = page.browser;
		await near(440, 240, [255, 255, 0]);
		await b.click("[data-screen-control]");
		await b.wait(`document.querySelector("[data-screen-keys]") !== null`);
		// Fingers are a trackpad's until the person says that they point where they touch.
		await b.click("[data-screen-trackpad]");
		await b.wait(`document.querySelector("[data-screen-pointer]") === null`);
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
		await b.wait(
			`/scale\\((2|3)/.test(document.querySelector("[data-screen] canvas").parentElement.style.transform)`,
		);
		assert.equal(await count("03"), scrolls);
		await shot("3-phone");

		await b.click("[data-screen-keys] button:nth-of-type(3)");
		await until(async () => (await inputs()).includes("0400290000"), "Esc");
		// ⌘ held for the next letter, then let go.
		await b.click("[data-screen-keys] button:nth-of-type(9)");
		await b.click("[data-screen-keys] button:nth-of-type(1)");
		await b.call("Input.insertText", { text: "c" });
		await until(async () => (await inputs()).includes("06080163"), "cmd+c");
		await b.wait(`document.querySelector('[data-screen-keys] [aria-pressed="true"]') === null`);
		assert.deepEqual(b.errors, []);
	},
);

describe("a trackpad on a phone", () => {
	/** Where the input records say the pointer is, each in parts of the picture. */
	const places = async () =>
		(await inputs())
			.filter((hex) => hex.startsWith("01"))
			.map((hex) => Buffer.from(hex, "hex"))
			.map((record) => [record.readUInt16LE(1) / 65_535, record.readUInt16LE(3) / 65_535] as const);
	const touch = (type: string, ...points: { x: number; y: number }[]) =>
		page.browser.call("Input.dispatchTouchEvent", {
			type,
			touchPoints: points.map((point, id) => ({ ...point, id })),
		});
	const buttons = async () => (await inputs()).filter((hex) => hex.startsWith("02")).map((hex) => hex.slice(2, 8));

	for (const [name, viewport] of [
		["upright", PHONE],
		["on its side", { ...PHONE, width: PHONE.height, height: PHONE.width }],
	] as const) {
		it(`moves the pointer from where it is, and clicks, drags and scrolls there: ${name}`, BROWSER, async () => {
			await openScreen(viewport);
			await showScreen();
			await takeControl();
			const b = page.browser;
			await b.wait(`document.querySelector("[data-screen-pointer]") !== null`);
			await b.settled("[data-screen-stage]");
			const stage = await b.box("[data-screen-stage]");
			// Far from the pointer, in a corner: a trackpad has no places.
			const corner = { x: stage.x + 30, y: stage.y + 30 };
			const moved = (dx: number, dy: number) => ({ x: corner.x + dx, y: corner.y + dy });
			await touch("touchStart", corner);
			for (let turn = 1; turn <= 5; turn++) await touch("touchMove", moved(turn * 10, turn * 4));
			await touch("touchEnd");
			// The first of them only says that it is no tap.
			await until(async () => (await places()).length === 4, "the pointer");
			const [x, y] = (await places()).at(-1)!;
			assert.ok(x > 0.55 && y > 0.5 && x < 1, `${x}, ${y}`);
			assert.deepEqual(await buttons(), []);
			// It is drawn where it is, however large the picture.
			const [tip, picture] = [await b.box("[data-screen-pointer]"), await b.box("[data-screen] canvas")];
			assert.ok(Math.abs(tip.x - (picture.x + picture.width * x)) < 2, `${tip.x}`);
			assert.ok(tip.width > 20);
			await shot(`6-trackpad-${name.replaceAll(" ", "-")}`);

			await touch("touchStart", corner);
			await touch("touchEnd");
			await until(async () => (await buttons()).length === 2, "a tap's click");
			const click = Buffer.from((await inputs()).find((hex) => hex.startsWith("02"))!, "hex");
			assert.ok(Math.abs(click.readUInt16LE(4) / 65_535 - x) < 0.001, "a click where the pointer is");
			await new Promise((resolve) => setTimeout(resolve, 400));
			const two = [corner, moved(60, 0)];
			await touch("touchStart", ...two);
			await touch("touchEnd");
			await touch("touchStart", ...two, moved(120, 0));
			await touch("touchEnd");
			await until(async () => (await buttons()).length === 6, "the other buttons");
			assert.deepEqual((await buttons()).slice(2), ["010101", "010001", "020101", "020001"]);

			// Rested first, it drags: the button is down until it lifts, however long it takes.
			await touch("touchStart", corner);
			await until(async () => (await buttons()).length === 7, "the button down");
			for (let turn = 1; turn <= 5; turn++) await touch("touchMove", moved(-turn * 4, turn * 3));
			await touch("touchEnd");
			await until(async () => (await buttons()).length === 8, "the button up");
			assert.deepEqual((await buttons()).slice(6), ["000101", "000001"]);
			const before = (await places()).length;
			assert.ok(before > 6, `${before}`);

			await touch("touchStart", ...two);
			for (let turn = 1; turn <= 4; turn++) await touch("touchMove", moved(0, turn * 10), moved(60, turn * 10));
			await touch("touchEnd");
			await until(async () => (await inputs()).some((hex) => hex.startsWith("03")), "scrolling");
			assert.equal((await places()).length, before);
			assert.deepEqual(b.errors, []);
		});
	}

	for (const mode of ["trackpad", "direct", "watching"] as const)
		it(
			`keeps the picture under fingers that pinch and drift, and says its size once they left: ${mode}`,
			BROWSER,
			async () => {
				await openScreen(PHONE);
				await showScreen();
				const b = page.browser;
				if (mode !== "watching") await takeControl();
				if (mode === "direct") await b.click("[data-screen-trackpad]");
				await b.settled("[data-screen-stage]");
				const stage = await b.box("[data-screen-stage]");
				const middle = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
				const at = (point: { x: number; y: number }) => ({
					x: Math.round(middle.x + point.x),
					y: Math.round(middle.y + point.y),
				});
				const start = [at({ x: -60, y: 40 }), at({ x: 5, y: -30 })] as const;
				/** Which part of the picture is at `point`. */
				const under = async (point: { x: number; y: number }) => {
					await b.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
					const box = await b.box("[data-screen] canvas");
					return { x: (point.x - box.x) / box.width, y: (point.y - box.y) / box.height, width: box.width };
				};
				const between = ([one, two]: Both) => ({ x: (one.x + two.x) / 2, y: (one.y + two.y) / 2 });
				const sizes = async () => (await log()).filter((line) => line.startsWith("size "));
				await new Promise((resolve) => setTimeout(resolve, 400));
				const before = (await sizes()).length;
				const seen: { x: number; y: number; width: number }[] = [];
				await touch("touchStart", ...start);
				const moves = hand(start, { drift: { x: 12, y: 20 }, scale: 2.6, uneven: 0.8, ms: 500 });
				for (const both of moves) {
					await touch("touchMove", ...both);
					seen.push(await under(between(both)));
				}
				const [first, last] = [seen[Math.floor(seen.length / 3)]!, seen.at(-1)!];
				assert.ok(
					last.width > first.width * 1.3 && last.width > 2.2 * stage.width,
					`${first.width}, ${last.width}`,
				);
				// Two of the page's pixels, at the size it has by then.
				assert.ok(Math.abs(last.x - first.x) * last.width < 2, `${first.x}, ${last.x}`);
				assert.ok(Math.abs(last.y - first.y) * last.width < 4, `${first.y}, ${last.y}`);
				assert.equal((await sizes()).length, before, "the size while fingers are down");
				// One finger leaves first; what the other still does moves nothing.
				const [one] = moves.at(-1)!;
				await b.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ ...one, id: 0 }] });
				await new Promise((resolve) => setTimeout(resolve, 250));
				const rests = await b.box("[data-screen] canvas");
				await b.call("Input.dispatchTouchEvent", {
					type: "touchMove",
					touchPoints: [{ x: one.x - 30, y: one.y - 40, id: 0 }],
				});
				await touch("touchEnd");
				await until(async () => (await sizes()).length === before + 1, "the size once");
				assert.deepEqual(await b.box("[data-screen] canvas"), rests);
				assert.deepEqual(await buttons(), []);
				// The pointer came along: its next small move leaves the picture where it is.
				if (mode === "trackpad") {
					const tip = await b.box("[data-screen-pointer]");
					assert.ok(tip.x >= stage.x && tip.x <= stage.x + stage.width, `${tip.x}`);
					await touch("touchStart", middle);
					await touch("touchMove", { x: middle.x + 12, y: middle.y });
					await touch("touchMove", { x: middle.x + 15, y: middle.y });
					await touch("touchEnd");
					const after = await b.box("[data-screen] canvas");
					assert.ok(Math.abs(after.x - rests.x) < 20, `${after.x - rests.x}`);
				}
				assert.deepEqual(b.errors, []);
			},
		);

	it("records fingers for whoever looks into them", BROWSER, async () => {
		await openScreen(PHONE);
		await showScreen();
		await takeControl();
		const b = page.browser;
		await b.click("[data-screen-status]");
		await b.wait(`/\\d ms/.test(document.querySelector("[data-screen-meter] output")?.textContent ?? "")`);
		await b.click("[data-screen-record]");
		const stage = await b.box("[data-screen-stage]");
		const start = [
			{ x: 150, y: stage.y + 300 },
			{ x: 200, y: stage.y + 260 },
		] as const;
		await touch("touchStart", ...start);
		const moves = hand(start, { scale: 2.5 });
		for (const both of moves) await touch("touchMove", ...both);
		await touch("touchEnd");
		await shot("8-meter");
		await b.click("[data-screen-record]");
		await b.wait(`document.querySelector("[data-screen-meter] textarea") !== null`);
		const text = String(await b.evaluate(`document.querySelector("[data-screen-meter] textarea").value`));
		const { events, sizes } = traceOf(text);
		assert.equal(sizes.pane[0], Math.round(stage.width));
		const last = events.filter((one) => one.kind === "move").at(-1);
		assert.ok(last?.kind === "move" && Math.abs(last.at.y + stage.y - moves.at(-1)![last.finger]!.y) < 1, text);
		assert.ok(events.some((one) => one.kind === "zoom" && one.scale > 1.5));
		assert.equal(events.filter((one) => one.kind === "up").length, 2);
		assert.deepEqual(b.errors, []);
	});

	it(
		"shows the zoomed picture where the pointer goes, and is what the person chose the next time too",
		BROWSER,
		async () => {
			await openScreen(PHONE);
			await showScreen();
			await takeControl();
			const b = page.browser;
			await b.settled("[data-screen-stage]");
			const stage = await b.box("[data-screen-stage]");
			const middle = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
			const pair = (apart: number) => [
				{ x: middle.x - apart, y: middle.y },
				{ x: middle.x + apart, y: middle.y },
			];
			await touch("touchStart", ...pair(30));
			for (const apart of [50, 70, 90, 110]) await touch("touchMove", ...pair(apart));
			await touch("touchEnd");
			await b.wait(
				`/scale\\([2-4]/.test(document.querySelector("[data-screen] canvas").parentElement.style.transform)`,
			);
			for (let stroke = 0; stroke < 6; stroke++) {
				await touch("touchStart", middle);
				for (let turn = 1; turn <= 6; turn++) await touch("touchMove", { x: middle.x + turn * 25, y: middle.y });
				await touch("touchEnd");
			}
			await until(async () => ((await places()).at(-1)?.[0] ?? 0) === 1, "the right edge");
			// The pointer is at the edge of the picture, and still in sight.
			const tip = await b.box("[data-screen-pointer]");
			assert.ok(tip.x > stage.x && tip.x <= stage.x + stage.width + 1, `${tip.x}`);
			const picture = await b.box("[data-screen] canvas");
			assert.ok(
				Math.abs(picture.x + picture.width - (stage.x + stage.width)) < 2,
				"the picture's edge at the pane's",
			);

			await b.click("[data-screen-trackpad]");
			await b.wait(`document.querySelector("[data-screen-pointer]") === null`);
			await b.evaluate("location.reload()");
			await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
			await takeControl();
			assert.equal(await b.evaluate(`document.querySelector("[data-screen-trackpad]").ariaPressed`), "false");
			assert.equal(await b.evaluate(`document.querySelector("[data-screen-pointer]")`), null);
			assert.deepEqual(b.errors, []);
		},
	);
});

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
	await page.browser.evaluate(`document.querySelector("[data-screen-stage] textarea").focus()`);
	const shift = { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", modifiers: 8 };
	await page.browser.call("Input.dispatchKeyEvent", shift);
	await until(async () => (await inputs()).length > 0, "Shift down");
	await page.browser.open("about:blank");
	await until(async () => (await log()).includes("unview"), "the stream's end");
	const last = (await log()).filter((line) => line === "unview" || line === "input 07");
	assert.deepEqual(last.slice(-2), ["input 07", "unview"]);
});

/** Takes control and waits until the page has it. */
async function takeControl(): Promise<void> {
	await page.browser.click("[data-screen-control]");
	await page.browser.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "true"`);
}

const watching = () => page.browser.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "false"`);

const views = async () => (await log()).filter((line) => line.startsWith("view ")).length;

it("shows nothing more once someone at the computer stopped it, until the person here asks", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	await news({ stopped: "The user stopped the stream", byPerson: true });
	await b.wait(`document.querySelector('[data-screen-note="stopped_there"]') !== null`);
	await blank();
	await watching();
	const before = await inputs();
	// The notice lies over it: what a page without one would send.
	await b.evaluate(
		`document.querySelector("[data-screen-stage]").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 50, clientX: 400, clientY: 300 }))`,
	);
	// Another tab and back asks for nothing.
	for (const hidden of [true, false]) {
		await hide(hidden);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	assert.equal(await views(), 1);
	assert.deepEqual(await inputs(), before);
	await b.click("[data-screen-note] button");
	await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
	// Of the second view: the first one said it more than once.
	const second = async () => (await log()).slice((await log()).findLastIndex((line) => line.startsWith("view ")));
	await until(async () => (await second()).some((line) => line.startsWith("drawn 6 4")), "all of it drawn");
	await near(440, 240, [255, 255, 0]);
	assert.deepEqual([await views(), b.errors], [2, []]);
});

it("takes the picture and the control away when the screen is locked, and shows it again after", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	await news({ locked: true });
	await blank();
	await watching();
	assert.match(await b.text("[data-screen-note]"), /locked/);
	await news({ locked: false });
	await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
	await b.wait(`document.querySelector("[data-screen-note]") === null`);
	await watching();
	// Another view, not the old one going on.
	assert.deepEqual([await views(), b.errors], [2, []]);
});

it("shows nothing of a picture that was still coming when the screen was locked", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const b = page.browser;
	const line = (text: string) => appendFile(join(folder, "news"), `${text}\n`);
	// Without a lock such a picture is drawn: its last piece alone makes it one.
	await line("half");
	await b.evaluate(`document.querySelector("[data-screen] canvas").width = 0`);
	await line("rest");
	await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
	await line("half");
	await news({ locked: true });
	await blank();
	await line("rest");
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.equal(await b.evaluate(`document.querySelector("[data-screen] canvas").width`), 0);
	assert.match(await b.text("[data-screen-note]"), /locked/);
});

it("draws no picture of the display before, however late it comes, and says nothing of it", BROWSER, async () => {
	process.env.STAND_IN_MUTE = join(folder, "mute");
	process.env.STAND_IN_DISPLAYS = "2";
	try {
		await openScreen(DESKTOP);
		const b = page.browser;
		// The page's own socket, with what came over it kept: to bring it again.
		await b.call("Page.addScriptToEvaluateOnNewDocument", {
			source: `window.kept = []; const Real = WebSocket; window.WebSocket = class extends Real {
				constructor(...given) { super(...given); if (String(given[0]).includes("mac-cu")) { window.link = this; this.addEventListener("message", ({ data }) => window.kept.push(data)); } }
			};`,
		});
		await b.evaluate("location.reload()");
		await b.wait(`window.kept !== undefined && document.querySelector("[data-screen-machine] button") !== null`);
		await showScreen();
		await takeControl();
		const count = await b.evaluate<number>("window.kept.length");
		await writeFile(join(folder, "mute"), "");
		await pickDisplay("2");
		await until(async () => (await views()) === 2, "the other display asked for");
		await blank();
		const before = (await log()).length;
		await b.evaluate(
			`for (const data of window.kept.slice(0, ${count})) if ([7, 8].includes(new Uint8Array(data)[4])) window.link.onmessage({ data })`,
		);
		await b.evaluate(
			`document.querySelector("[data-screen-stage]").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 50, clientX: 400, clientY: 300 }))`,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(await b.evaluate(`document.querySelector("[data-screen] canvas").width`), 0);
		const after = (await log())
			.slice(before)
			.filter((line) => line.startsWith("input 03") || /^drawn [1-9]/.test(line));
		assert.deepEqual(after, []);
	} finally {
		delete process.env.STAND_IN_MUTE;
		delete process.env.STAND_IN_DISPLAYS;
	}
});

/** Chooses display `display`. */
const pickDisplay = (display: string) =>
	page.browser.evaluate(
		`{ const e = document.querySelector("[data-screen] select"); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, "${display}"); e.dispatchEvent(new Event("change", { bubbles: true })); }`,
	);

/** Says to the page that it is hidden, or seen again. */
const hide = (hidden: boolean) =>
	page.browser.evaluate(
		`Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event("visibilitychange"))`,
	);

it("forgets a lock with the view it was of, and keeps no picture on a page nobody sees", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const b = page.browser;
	await news({ locked: true });
	await blank();
	await hide(true);
	await until(async () => (await log()).includes("unview"), "the view's end");
	// Unlocked meanwhile: nobody was told.
	await hide(false);
	await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
	await b.wait(`document.querySelector("[data-screen-note]") === null`);
	await hide(true);
	await blank();
	assert.deepEqual(b.errors, []);
});

describe("of two displays asked for in a hurry the last one counts, though the first is ready later:", () => {
	/** Shows the second display, then the first again, the browser slow to say what it decodes for the second. */
	async function hurried(): Promise<void> {
		await openScreen(DESKTOP);
		await showScreen();
		const b = page.browser;
		await b.evaluate(`{
			const real = VideoDecoder.isConfigSupported.bind(VideoDecoder);
			let slow = true;
			VideoDecoder.isConfigSupported = async (config) => {
				if (slow) { slow = false; await new Promise((resolve) => setTimeout(resolve, 600)); window.late = true; }
				return real(config);
			};
		}`);
		await pickDisplay("2");
		await pickDisplay("1");
		await b.wait("window.late === true");
		await new Promise((resolve) => setTimeout(resolve, 300));
		await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
	}
	const two = (name: string, then: () => Promise<void>) =>
		it(name, BROWSER, async () => {
			process.env.STAND_IN_DISPLAYS = "2";
			try {
				await hurried();
				await then();
				assert.equal(await views(), 2);
			} finally {
				delete process.env.STAND_IN_DISPLAYS;
			}
		});

	two("a lock is heard", async () => {
		await news({ locked: true });
		await blank();
		assert.match(await page.browser.text("[data-screen-note]"), /locked/);
	});

	two("Stop at the computer is heard, and holds when the tab is seen again", async () => {
		await news({ stopped: "The user stopped the stream", byPerson: true });
		await page.browser.wait(`document.querySelector('[data-screen-note="stopped_there"]') !== null`);
		await hide(true);
		await new Promise((resolve) => setTimeout(resolve, 3300));
		await hide(false);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await blank();
	});
});

it("offers to try again when the screen was locked just as it was asked for", BROWSER, async () => {
	process.env.STAND_IN_LOCKS = join(folder, "locks");
	try {
		await writeFile(join(folder, "locks"), "");
		await openScreen(DESKTOP);
		const b = page.browser;
		await b.click("[data-screen-machine] button");
		await b.wait(`document.querySelector('[data-screen-note="locked"] button') !== null`);
		await rm(join(folder, "locks"));
		await b.click(`[data-screen-note="locked"] button`);
		await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
		assert.deepEqual(b.errors, []);
	} finally {
		delete process.env.STAND_IN_LOCKS;
	}
});

it("shows nothing of one display while another is asked for, and takes no click for it", BROWSER, async () => {
	process.env.STAND_IN_SLOW = join(folder, "slow");
	process.env.STAND_IN_DISPLAYS = "2";
	try {
		await openScreen(DESKTOP);
		await showScreen();
		await takeControl();
		const b = page.browser;
		await writeFile(join(folder, "slow"), "");
		await pickDisplay("2");
		await blank();
		await until(async () => (await log()).includes("slow view"), "the other display asked for");
		const before = await inputs();
		await b.evaluate(
			`document.querySelector("[data-screen-stage]").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 50, clientX: 400, clientY: 300 }))`,
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(await inputs(), before);
	} finally {
		delete process.env.STAND_IN_SLOW;
		delete process.env.STAND_IN_DISPLAYS;
	}
});

it("names the permission control lacks over the picture, and goes on watching", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const b = page.browser;
	await writeFile(join(folder, "missing"), "accessibility");
	await b.click("[data-screen-control]");
	await b.wait(`document.querySelector("[data-screen-note] [data-computer]")?.textContent.includes("Accessibility")`);
	await b.click("[data-screen-note] > button");
	await b.wait(`document.querySelector("[data-screen-note]") === null`);
	assert.deepEqual([await colour(440, 240).then(([red]) => red! > 200), await inputs(), b.errors], [true, [], []]);
});

it("asks once for a control that can't be had now, and says why", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const b = page.browser;
	await writeFile(join(folder, "missing"), "administrator");
	await b.click("[data-screen-control]");
	await b.wait(`document.querySelector("[data-screen-note]")?.textContent.includes("run as administrator")`);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const asked = (await log()).filter((line) => /^(control|view)/.test(line));
	assert.equal(asked.filter((line) => line === "control on").length, 1, asked.join(", "));
	assert.deepEqual(b.errors, []);
});

it("tells when the computer did not take a click", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	await writeFile(join(folder, "missing"), "input");
	await b.click("[data-screen] canvas");
	await b.wait(`document.querySelector('[data-screen-dropped="refused"]') !== null`);
	assert.deepEqual(b.errors, []);
});

describe("a session's pane without a screen", () => {
	/** Opens a session of the owner's beside which "Remote desktop" is open; the session. */
	async function openPane(as: OpenPageOptions["as"] = (server, ctx) => owner(server, ctx)): Promise<WorkspaceId> {
		page = await openPage({ plugins: [plugin, TEST_MODEL_PROVIDER], as, viewport: DESKTOP }, context);
		const { server } = page;
		const machine = await server.host.root(thisDevice, context);
		const harness = await testHarness(
			server,
			{ plugins: [plugin], location: { machine, folder: ids.folder(server.home) } },
			context,
		);
		const { person: who } = page.as;
		await server.host.root(async (ctx) => {
			const party = { kind: "person", person: who } as const;
			const link = await server.client(await owner(server, context), context);
			await link.root(async (mine) => {
				const place = withTicks(await mine.get(Workspace, { workspace: harness.workspace }), "share");
				if (who !== (await owner(server, context)).person) await place!.setRole({ party, role: "editor" }, mine);
			}, ctx);
		}, context);
		const b = page.browser;
		await page.open(`/at/w/${harness.workspace}`);
		await b.click('[aria-label^="Add a view"]');
		await b.wait(
			`[...document.querySelectorAll('[role="menuitem"]')].some((one) => one.textContent.includes("Remote desktop"))`,
		);
		await b.evaluate(
			`[...document.querySelectorAll('[role="menuitem"]')].find((one) => one.textContent.includes("Remote desktop")).click()`,
		);
		return harness.workspace;
	}

	it("offers the computers at once, and one press makes the screen and shows it, watching", BROWSER, async () => {
		const session = await openPane();
		const b = page.browser;
		await b.wait(`document.querySelector("[data-screen-choice] [data-screen-machine] button") !== null`);
		await shot("7-first-screen");
		const name = await b.text("[data-screen-machine]");
		await b.click("[data-screen-machine] button");
		await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
		assert.equal(await b.evaluate(`document.querySelector("[data-screen-stage]").dataset.controls`), "false");
		const link = await page.server.client(page.as, context);
		await link.root(async (ctx) => {
			const { list } = await ctx.get(ThingsList, { workspace: session, kind: ScreenKind.name, from: "" });
			const listed = await list.watch(ctx);
			assert.deepEqual(
				listed.value.rows.map((row) => name.startsWith(row.name)),
				[true],
			);
		}, context);
		assert.deepEqual(b.errors, []);
	});

	it("says who can add one to someone who may not", BROWSER, async () => {
		await openPane((server, ctx) => person(server, { name: "Ann" }, ctx));
		const b = page.browser;
		await b.wait(`document.querySelector("[data-screen-who]") !== null`);
		const { name } = await owner(page.server, context);
		assert.match(await b.text("[data-screen-who]"), new RegExp(`Who can add one: .*${name}`));
		assert.deepEqual(b.errors, []);
	});
});

it("is not for an Editor without a role, and ends for a person at once when their right goes", BROWSER, async () => {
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
	await page.browser.click("[data-screen-control]");
	// Another machine chosen, or a right gone, ends the socket: here the thing goes.
	await own.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
		await place.removeThing({ thing: screen }, ctx);
	}, context);
	await until(async () => (await log()).includes("unview"), "the stream's end");
});

it("leaves no picture on the page of someone whose sign-in ended", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const { person } = page.as;
	await page.server.host.root(async (ctx) => {
		const signIns = await ctx.get(SignIns, {});
		const { items } = await signIns.rows.ofPersonByLastUse.page({ person }, 10, ctx);
		for (const { signIn } of items) await signIns.revoke({ person, signIn }, ctx);
	}, context);
	await until(async () => (await log()).includes("unview"), "the stream's end");
	await page.browser.wait(`(document.querySelector("[data-screen] canvas")?.width ?? 0) === 0`);
});

it("says of every mouse button what is true, and what is held for as long as it is", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	const { x, y, width, height } = await b.box("[data-screen] canvas");
	const at = { x: x + width / 2, y: y + height / 2, clickCount: 1 };
	const mouse = (type: string, button: string, buttons: number) =>
		b.call("Input.dispatchMouseEvent", { type, button, buttons, ...at });
	const pressed = async () => (await inputs()).filter((hex) => hex.startsWith("02")).map((hex) => hex.slice(2, 6));
	// A second button comes and goes as a move, to the browser: both go down, and both come up.
	await mouse("mousePressed", "left", 1);
	await mouse("mousePressed", "right", 3);
	await mouse("mouseReleased", "left", 2);
	await mouse("mouseReleased", "right", 0);
	await until(async () => (await pressed()).length === 4, "both buttons");
	assert.deepEqual(await pressed(), ["0001", "0101", "0000", "0100"]);
	// Longer than anything counts that nothing is heard of; and no pointer moves for it.
	await mouse("mousePressed", "left", 1);
	await until(async () => (await pressed()).length === 5, "the button down");
	const before = await inputs();
	await new Promise((resolve) => setTimeout(resolve, 4500));
	assert.deepEqual(await inputs(), before);
	await mouse("mouseReleased", "left", 0);
	await until(async () => (await pressed()).length === 6, "the button up");
	assert.deepEqual([await b.evaluate(`document.querySelector("[data-screen-dropped]")`), b.errors], [null, []]);
});

it("takes a drag that comes in from outside for no press of its own", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	const { x, y, width, height } = await b.box("[data-screen] canvas");
	const mouse = (type: string, buttons: number, [left, top]: readonly number[]) =>
		b.call("Input.dispatchMouseEvent", { type, button: "left", buttons, x: left, y: top, clickCount: 1 });
	const inside = [x + width / 2, y + height / 2];
	// The words above the picture: "Controlling".
	const bar = [x + 40, (await b.box("[data-screen-stage]")).y - 20];
	await mouse("mousePressed", 1, bar);
	await mouse("mouseMoved", 1, inside);
	await mouse("mouseMoved", 1, [inside[0]! + 5, inside[1]!]);
	await mouse("mouseReleased", 0, inside);
	await until(async () => (await inputs()).length > 0, "the pointer");
	assert.deepEqual(
		(await inputs()).filter((hex) => !hex.startsWith("01")),
		[],
	);
	await mouse("mousePressed", 1, inside);
	await mouse("mouseReleased", 0, inside);
	await until(async () => (await inputs()).filter((hex) => hex.startsWith("02")).length === 2, "a click");
	assert.deepEqual(b.errors, []);
});

it("takes another person's pointer away with the display it was on", BROWSER, async () => {
	process.env.STAND_IN_DISPLAYS = "2";
	try {
		const screen = await openScreen(DESKTOP);
		await showScreen();
		const b = page.browser;
		const { server } = page;
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const hers = await plainPage({ server, workspace: pi, screen }, { ...page.as, name: "Ann" });
		await hers.view();
		hers.socket.send(encode(KIND.point, hers.state.view, encodePoint({ x: 32_768, y: 16_384 })));
		await b.wait(`document.querySelector("[data-screen-cursor]") !== null`);
		await pickDisplay("2");
		await b.wait(`document.querySelector("[data-screen-cursor]") === null`);
		await b.wait(`document.querySelector("[data-screen] canvas").width === 640`);
		hers.socket.send(encode(KIND.point, hers.state.view, encodePoint({ x: 30_000, y: 16_384 })));
		await hers.ask({ do: "ping" });
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(await b.evaluate(`document.querySelector("[data-screen-cursor]")`), null);
	} finally {
		delete process.env.STAND_IN_DISPLAYS;
	}
});

it("shows another person's pointer with their name, and tells what they kept from arriving", BROWSER, async () => {
	const screen = await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	const { server } = page;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const hers = await plainPage({ server, workspace: pi, screen }, { ...page.as, name: "Ann" });
	await hers.view();
	assert.equal((await hers.ask({ do: "control", on: true })).controls, true);
	assert.match(await b.text("[data-screen]"), /Also here: .*controls it/);
	// The person's own pointer shows again: the one in the picture may be hers.
	await b.wait(`document.querySelector("[data-screen-stage]").dataset.alone === "false"`);
	hers.socket.send(encode(KIND.point, hers.state.view, encodePoint({ x: 32_768, y: 16_384 })));
	await b.wait(`document.querySelector("[data-screen-cursor]") !== null`);
	await new Promise((resolve) => setTimeout(resolve, 200));
	const [tip, picture] = [await b.box("[data-screen-cursor]"), await b.box("[data-screen] canvas")];
	assert.ok(Math.abs(tip.x - (picture.x + picture.width / 2)) < 2, `${tip.x}`);
	assert.ok(Math.abs(tip.y - (picture.y + picture.height / 4)) < 2, `${tip.y}`);
	hers.does(press(0, true, 1, { x: 0.5, y: 0.5 }));
	await hers.ask({ do: "ping" });
	await b.click("[data-screen] canvas");
	await b.wait(`document.querySelector('[data-screen-dropped="holds"]') !== null`);
	await shot("5-together");
	await until(() => hers.state.points.length > 0, "where the person here pointed");
	hers.socket.close();
	await b.wait(`document.querySelector("[data-screen-cursor]") === null`);
	await b.wait(`document.querySelector("[data-screen-stage]").dataset.alone === "true"`);
	assert.deepEqual(b.errors, []);
});
