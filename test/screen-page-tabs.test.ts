// A remote desktop's tab in the session's own row of tabs, on a phone: the tab "+" opens becomes its computer's, is there
// after a reload, comes to the front instead of a second one, and is gone once closed; what the area remembers of the time
// when all desktops shared one tab is not in the way.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { BROWSER, openScreen, page, shot, showScreen, until } from "./screen-page.ts";

const titles = () =>
	page.browser.evaluate<string[]>(`[...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)`);
const press = (at: number) => page.browser.evaluate(`document.querySelectorAll('[role="tab"]')[${at}].click()`);
const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** "+", Remote desktop. */
async function add(): Promise<void> {
	const b = page.browser;
	await b.click('[aria-label^="Add a view"]');
	const item = `[...document.querySelectorAll('[role="menuitem"], [role="dialog"] button')].find((one) => one.textContent.includes("Remote desktop"))`;
	await b.wait(`${item} !== undefined`);
	await b.evaluate(`${item}.click()`);
}

/** The rows of the choice, once it is there. */
async function choice(): Promise<string[]> {
	await page.browser.wait(`document.querySelector("[data-screen-choice] [data-screen-machine]") !== null`);
	return page.browser.evaluate(
		`[...document.querySelectorAll("[data-screen-machine]")].map((row) => row.textContent.replace(/macOS.*/, ""))`,
	);
}
const pick = (name: string) =>
	page.browser.evaluate(
		`{ const row = [...document.querySelectorAll("[data-screen-machine]")].find((one) => one.textContent.includes("${name}")); (row.querySelector("button") ?? row).click(); }`,
	);
/** Waits for the picture of the tab in front. */
const picture = () =>
	page.browser.wait(`document.querySelector('[data-screen][data-front="true"] canvas')?.width === 640`);
/** The computer the tab in front shows, by its title. */
const inFront = () =>
	page.browser.evaluate<string>(`document.querySelector('[role="tab"][aria-selected="true"]').textContent`);

/** Whether this Pi Roam opens another tab for each pick from "+": 1.12 and older lead to the one there is. */
const area = createRequire(import.meta.url).resolve("@earendil-works/pi-roam/package.json");
const HAS_TABS = readFileSync(join(dirname(area), "plugins/coding/area-moves.ts"), "utf8").includes('.tabs === "each"');
const TWO = HAS_TABS ? BROWSER : { skip: "this Pi Roam opens one tab only" };

it("opens two computers from the list, one tab each, and closes one for good", TWO, async () => {
	await openScreen(PHONE, undefined, { second: "Windows VM" });
	const b = page.browser;
	const start = `location.replace(location.pathname.split("/-/")[0])`;
	await b.evaluate(start);
	await rest(1000);
	const before = await titles();
	await add();
	assert.deepEqual((await choice()).sort(), ["This device", "Windows VM"]);
	await pick("This device");
	await picture();
	await until(async () => (await inFront()) === "This device", "its name");
	// One is open: the list all the same.
	await add();
	assert.deepEqual((await choice()).sort(), ["This device", "Windows VM"]);
	await pick("Windows VM");
	await picture();
	await until(async () => (await inFront()) === "Windows VM", "its name");
	const both = [...before.filter((title) => title !== "Remote desktop"), "This device", "Windows VM"];
	const own = async () => (await titles()).filter((title) => title !== "Remote desktop");
	assert.deepEqual(await own(), both);
	for (const name of ["This device", "Windows VM", "This device", "This device", "Windows VM"]) {
		await b.evaluate(
			`[...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "${name}").click()`,
		);
		await rest(300);
		await picture();
		assert.equal(await inFront(), name);
		assert.deepEqual(await own(), both);
	}
	await shot("l-two-computers");
	await b.evaluate("location.reload()");
	await picture();
	assert.deepEqual([await own(), await inFront()], [both, "Windows VM"]);
	await b.click("[data-coding-chip-close]");
	await until(async () => !(await titles()).includes("Windows VM"), "it is gone");
	await rest(500);
	await b.evaluate("location.reload()");
	await rest(1500);
	assert.deepEqual(await own(), both.slice(0, -1));
	assert.deepEqual(b.errors, []);
});

it("is one tab however often it is pressed, comes back with the page, and is gone once closed", BROWSER, async () => {
	await openScreen(PHONE);
	await showScreen();
	const b = page.browser;
	assert.deepEqual(await titles(), ["Chat", "This device"]);
	// What an earlier version left: all desktops in one tab, at a tab's address.
	const stored = await b.evaluate<number>(`(() => {
		let changed = 0;
		for (const key of Object.keys(localStorage)) {
			const value = localStorage.getItem(key);
			if (!value.includes("badlogic.mac-cu.desktop")) continue;
			localStorage.setItem(key, value
				.replaceAll("side:badlogic.mac-cu.desktop/one", "side:badlogic.mac-cu.screen")
				.replaceAll('"badlogic.mac-cu.desktop","tabs":"each"', '"badlogic.mac-cu.screen","tabs":"one"'));
			changed++;
		}
		return changed;
	})()`);
	assert.ok(stored > 0, "the area is remembered");
	await b.evaluate(`location.replace(location.pathname.split("/-/")[0])`);
	await rest(1500);
	assert.deepEqual(await titles(), ["Chat"], "the old tab is not there any more");

	await add();
	await showScreen();
	for (let turn = 0; turn < 2; turn++) {
		await press(0);
		await rest(200);
		await press(1);
		await rest(200);
		assert.deepEqual(await titles(), ["Chat", "This device"]);
	}
	await b.evaluate("location.reload()");
	await showScreen();
	assert.deepEqual(await titles(), ["Chat", "This device"]);

	// The same computer again: it has its tab, and the list says so.
	await add();
	assert.deepEqual(await choice(), ["This device"]);
	const list = await b.text("[data-screen-choice]");
	assert.match(list, /Every computer has its tab already.*open in a tab/s);
	await pick("This device");
	await rest(300);
	assert.equal(await inFront(), "Remote desktop");

	const close = `document.querySelector("[data-coding-chip-close]")`;
	while ((await titles()).length > 1) {
		const before = (await titles()).length;
		await press(1);
		await b.wait(`${close} !== null`);
		await b.evaluate(`${close}.click()`);
		await until(async () => (await titles()).length === before - 1, "one tab less");
		await rest(300);
		assert.equal((await titles()).length, before - 1, "it stays closed");
	}
	await b.evaluate("location.reload()");
	await rest(1500);
	assert.deepEqual(await titles(), ["Chat"]);
	assert.deepEqual(b.errors, []);
});
