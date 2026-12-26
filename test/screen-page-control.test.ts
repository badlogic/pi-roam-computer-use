// A computer's screen in the app, in a real browser (`test/screen-page.ts`). What the mouse, the keys and the
// fingers do on it, once the person took control.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import {
	BROWSER,
	folder,
	inputs,
	log,
	near,
	openScreen,
	page,
	pressTrackpad,
	shot,
	showScreen,
	takeControl,
	until,
} from "./screen-page.ts";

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

		// Only passing over it, or scrolling there, is nothing of the computer's.
		const { x, y } = await b.box("[data-screen] canvas");
		for (const by of [40, 80]) {
			await b.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + by, y: y + by });
			await b.call("Input.dispatchMouseEvent", { type: "mouseWheel", x: x + by, y: y + by, deltaX: 0, deltaY: 50 });
		}
		assert.equal((await log()).filter((line) => /^(input|control)/.test(line)).length, 0);
		// The first click takes it, and is a click there already.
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

		// What is done elsewhere in Pi is not for the computer.
		await b.evaluate(
			`document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }))`,
		);
		await until(async () => (await log()).includes("control off"), "the control given back");
		await b.wait(`document.querySelector("[data-screen-stage]").dataset.controls === "false"`);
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
		// Fingers are a trackpad's until the person says that they point where they touch.
		await pressTrackpad();
		await b.wait(`document.querySelector("[data-screen-pointer]") === null`);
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

		// Its row of keys is there with the keyboard.
		await b.click("[data-screen-keyboard]");
		const { width: wide, height: tall } = PHONE;
		const size = { width: wide, height: tall - 300, deviceScaleFactor: 1, mobile: true };
		await b.call("Emulation.setDeviceMetricsOverride", size);
		await b.wait(`document.querySelector("[data-screen-keys]") !== null`);
		const key = (name: string) =>
			b.evaluate(
				`[...document.querySelectorAll("[data-screen-keys] button")].find((one) => one.textContent === "${name}").click()`,
			);
		await key("esc");
		await until(async () => (await inputs()).includes("0400290000"), "Esc");
		// ⌘ held for the next letter, then let go.
		await key("⌘");
		await b.call("Input.insertText", { text: "c" });
		await until(async () => (await inputs()).includes("06080163"), "cmd+c");
		await b.wait(`document.querySelector('[data-screen-keys] [aria-pressed="true"]') === null`);
		assert.deepEqual(b.errors, []);
	},
);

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
