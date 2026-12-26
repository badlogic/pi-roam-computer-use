// A computer's screen in the app, in a real browser (`test/screen-page.ts`). One display after another.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { encodePoint } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { plainPage } from "./plain-page.ts";
import {
	BROWSER,
	blank,
	folder,
	hide,
	inputs,
	log,
	news,
	openScreen,
	page,
	pickDisplay,
	showScreen,
	takeControl,
	until,
	views,
} from "./screen-page.ts";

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
