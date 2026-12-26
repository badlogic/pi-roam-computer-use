// The remote desktop's tabs: the session's, so everyone there sees the same; the one in front streams, another keeps its last
// picture and is there again when it comes to the front; closed, it is gone for everyone.

import assert from "node:assert/strict";
import { it } from "node:test";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { BROWSER, inputs, log, openScreen, page, shot, showScreen, takeControl, until } from "./screen-page.ts";

const tabs = () => page.browser.evaluate<number>(`document.querySelectorAll("[data-screen-tab]").length`);
const inFront = () =>
	page.browser.evaluate<number>(
		`[...document.querySelectorAll("[data-screen-tab]")].findIndex((one) => one.dataset.active === "true")`,
	);
const FRONT = '[data-screen][data-front="true"]';

for (const [name, viewport] of [
	["desktop", DESKTOP],
	["phone", PHONE],
] as const)
	it(`shows several, one at a time: ${name}`, BROWSER, async () => {
		await openScreen(viewport);
		await showScreen();
		const b = page.browser;
		assert.equal(await tabs(), 1);
		await takeControl();
		await b.click("[data-screen-new]");
		await until(async () => (await tabs()) === 2 && (await inFront()) === 1, "the second tab in front");
		await b.wait(`document.querySelector('${FRONT} canvas')?.width === 640`);
		assert.ok((await log()).includes("control off"), "the control of the one behind is given back");
		// The first stops its pictures after a moment, and keeps the last.
		await until(async () => (await log()).includes("unview"), "the first one's pictures ended");
		await shot(`9-tabs-${name}`);
		await b.click('[data-screen-tab] button[role="tab"]');
		await until(async () => (await inFront()) === 0, "the first tab in front");
		await b.wait(`document.querySelector('${FRONT} canvas')?.width === 640`);
		// It takes a click again.
		assert.equal(
			await b.evaluate(`document.querySelector('${FRONT} [data-screen-stage]').dataset.controls`),
			"false",
		);
		const before = (await inputs()).length;
		await b.click(`${FRONT} canvas`);
		await until(async () => (await inputs()).length > before, "a click there");
		// The page comes back with it.
		await b.evaluate("location.reload()");
		await b.wait(`document.querySelector('${FRONT} canvas')?.width === 640`);
		assert.deepEqual([await tabs(), await inFront()], [2, 0]);
		await b.click("[data-screen-close]");
		await until(async () => (await tabs()) === 1, "one closed");
		await b.wait(`document.querySelector('${FRONT} canvas')?.width === 640`);
		await b.click("[data-screen-close]");
		// Closed, the only computer does not open by itself again.
		await b.wait(`document.querySelector("[data-screen-choice] [data-screen-machine] button") !== null`);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(await tabs(), 0);
		assert.deepEqual(b.errors, []);
	});
