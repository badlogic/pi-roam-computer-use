// A phone's keyboard takes the lower part of the page: what the person types into stays in sight over it, and everything is
// as before once it is gone.

import assert from "node:assert/strict";
import { it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { BROWSER, log, openScreen, page, showScreen, takeControl, touch, until } from "./screen-page.ts";

for (const [name, zooms] of [
	["whole", false],
	["zoomed", true],
] as const)
	it(`keeps the place where someone types in sight over the keyboard: ${name}`, BROWSER, async () => {
		await openScreen(PHONE);
		await showScreen();
		await takeControl(true);
		const b = page.browser;
		await b.click("[data-screen-trackpad]");
		const picture = () => b.box("[data-screen] canvas");
		const stage = () => b.box("[data-screen-stage]");
		const middle = async () => {
			const { x, y, width, height } = await stage();
			return { x: x + width / 2, y: y + height / 2 };
		};
		if (zooms) {
			const { x, y } = await middle();
			const pair = (apart: number) => [
				{ x: x - apart, y },
				{ x: x + apart, y },
			];
			await touch("touchStart", ...pair(30));
			for (const apart of [45, 60, 80, 100, 120, 140]) await touch("touchMove", ...pair(apart));
			await touch("touchEnd");
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		// A click near the foot of the picture, as into a message box, and the keyboard.
		const before = await picture();
		const foot = { x: before.x + before.width / 2, y: before.y + before.height * 0.94 };
		await touch("touchStart", foot);
		await touch("touchEnd");
		await b.click("[data-screen-keys] button");
		await new Promise((resolve) => setTimeout(resolve, 600));
		const calm = await picture();
		const sizes = async () => (await log()).filter((line) => line.startsWith("size ")).length;
		const told = await sizes();
		const { width, height } = PHONE;
		const viewport = (tall: number) =>
			b.call("Emulation.setDeviceMetricsOverride", { width, height: tall, deviceScaleFactor: 1, mobile: true });
		await viewport(height - 330);
		await until(async () => (await stage()).height < 400, "the lower pane");
		await new Promise((resolve) => setTimeout(resolve, 600));
		const [pane, now] = [await stage(), await picture()];
		const typed = (now.y + now.height * 0.94 - pane.y) / pane.height;
		assert.ok(typed > 0.1 && typed < 0.7, `${typed} of the pane`);
		assert.ok(Math.abs(now.width - calm.width) < 2, `${calm.width}, ${now.width}`);
		assert.equal(await sizes(), told, "nothing new of the computer");
		await viewport(height);
		await until(async () => (await stage()).height > 500, "the pane as before");
		await b.settled("[data-screen] canvas");
		await new Promise((resolve) => setTimeout(resolve, 300));
		const after = await picture();
		assert.ok(Math.abs(after.y - calm.y) < 2 && Math.abs(after.x - calm.x) < 2, `${calm.y}, ${after.y}`);
		assert.deepEqual(b.errors, []);
	});
