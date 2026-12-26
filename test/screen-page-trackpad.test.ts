// A computer's screen in the app, in a real browser (`test/screen-page.ts`). A phone whose picture is a
// trackpad.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import {
	BROWSER,
	buttons,
	inputs,
	openScreen,
	page,
	pressTrackpad,
	shot,
	showScreen,
	takeControl,
	touch,
	until,
} from "./screen-page.ts";

describe("a trackpad on a phone", () => {
	/** Where the input records say the pointer is, each in parts of the picture. */
	const places = async () =>
		(await inputs())
			.filter((hex) => hex.startsWith("01"))
			.map((hex) => Buffer.from(hex, "hex"))
			.map((record) => [record.readUInt16LE(1) / 65_535, record.readUInt16LE(3) / 65_535] as const);

	for (const [name, viewport] of [
		["upright", PHONE],
		["on its side", { ...PHONE, width: PHONE.height, height: PHONE.width }],
	] as const) {
		it(`moves the pointer from where it is, and clicks, drags and scrolls there: ${name}`, BROWSER, async () => {
			await openScreen(viewport);
			await showScreen();
			await takeControl(true);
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
			assert.ok(tip.width > 14);
			await shot(`6-trackpad-${name.replaceAll(" ", "-")}`);

			await touch("touchStart", corner);
			await touch("touchEnd");
			await until(async () => (await buttons()).length === 2, "a tap's click");
			const click = Buffer.from((await inputs()).find((hex) => hex.startsWith("02"))!, "hex");
			assert.ok(Math.abs(click.readUInt16LE(4) / 65_535 - x) < 0.001, "a click where the pointer is");
			await new Promise((resolve) => setTimeout(resolve, 400));
			const two = [corner, moved(40, 0)];
			await touch("touchStart", ...two);
			await touch("touchEnd");
			await touch("touchStart", ...two, moved(80, 0));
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
			for (let turn = 1; turn <= 4; turn++) await touch("touchMove", moved(0, turn * 10), moved(40, turn * 10));
			await touch("touchEnd");
			await until(async () => (await inputs()).some((hex) => hex.startsWith("03")), "scrolling");
			assert.equal((await places()).length, before);
			assert.deepEqual(b.errors, []);
		});
	}

	it(
		"shows the zoomed picture where the pointer goes, and is what the person chose the next time too",
		BROWSER,
		async () => {
			await openScreen(PHONE);
			await showScreen();
			await takeControl(true);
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

			await pressTrackpad();
			await b.wait(`document.querySelector("[data-screen-pointer]") === null`);
			await b.evaluate("location.reload()");
			await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
			await takeControl(true);
			assert.equal(await b.evaluate(`document.querySelector("[data-screen-pointer]")`), null);
			assert.deepEqual(b.errors, []);
		},
	);

	for (const [name, end] of [
		["a tap", "touchEnd"],
		["a finger the phone takes away", "touchCancel"],
	] as const)
		it(`shows the pin held only while the button is down there: ${name}`, BROWSER, async () => {
			await openScreen(PHONE);
			await showScreen();
			await takeControl(true);
			const b = page.browser;
			const stage = await b.box("[data-screen-stage]");
			const at = { x: stage.x + 120, y: stage.y + 400 };
			await b.click("[data-screen-hold]");
			await until(async () => (await buttons()).at(-1) === "000101", "the button down");
			await touch("touchStart", at);
			if (end === "touchCancel") await touch("touchMove", { x: at.x + 20, y: at.y });
			await touch(end);
			await until(async () => (await inputs()).some((hex) => hex === "07" || hex.startsWith("020000")), "it up");
			await b.wait(`document.querySelector("[data-screen-hold]").getAttribute("aria-pressed") === "false"`);
			assert.deepEqual(b.errors, []);
		});

	it("drags with the button held by the pin beside the picture, until that is pressed again", BROWSER, async () => {
		await openScreen(PHONE);
		await showScreen();
		await takeControl(true);
		const b = page.browser;
		const stage = await b.box("[data-screen-stage]");
		const at = (dx: number, dy: number) => ({ x: stage.x + 120 + dx, y: stage.y + 500 + dy });
		await b.click("[data-screen-hold]");
		await until(async () => (await buttons()).at(-1) === "000101", "the button down");
		const before = (await places()).length;
		// Two strokes, a finger lifted in between, and longer than anything held stays without a word of it.
		for (let stroke = 0; stroke < 2; stroke++) {
			await touch("touchStart", at(0, 0));
			for (let turn = 1; turn <= 5; turn++) await touch("touchMove", at(turn * 8, turn * -4));
			await touch("touchEnd");
			await new Promise((resolve) => setTimeout(resolve, 1800));
		}
		assert.ok((await places()).length > before + 6);
		assert.deepEqual((await buttons()).slice(-1), ["000101"], "still held");
		await shot("m-held");
		await b.click("[data-screen-hold]");
		await until(async () => (await buttons()).at(-1) === "000001", "the button up");
		assert.deepEqual(b.errors, []);
	});
});
