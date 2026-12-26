// A computer's screen in the app, in a real browser (`test/screen-page.ts`). Who may see and control it, what
// the computer still has to permit, and who else is there.

import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { DESKTOP, owner, person } from "@earendil-works/pi-roam/v1/testing";
import { encodePoint, SessionScreens, type TabId } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { press } from "../screen-input.ts";
import { plainPage } from "./plain-page.ts";
import {
	BROWSER,
	colour,
	folder,
	inputs,
	log,
	machine,
	openScreen,
	page,
	session,
	shot,
	showScreen,
	takeControl,
	until,
} from "./screen-page.ts";

it(
	"names the permission a computer lacks and the program it belongs to, and shows the screen once it is granted",
	BROWSER,
	async () => {
		await writeFile(join(folder, "missing"), "screenRecording");
		await openScreen(DESKTOP);
		const b = page.browser;
		await b.wait(
			`document.querySelector("[data-screen-note] [data-computer]")?.textContent.includes("Screen Recording")`,
		);
		assert.match(await b.text("[data-screen-note]"), /"pi-env" in System Settings/);
		await shot("4-permission");
		await rm(join(folder, "missing"));
		await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
		await b.wait(`document.querySelector("[data-screen-note]") === null`);
		assert.deepEqual(b.errors, []);
	},
);

it("names the permission control lacks over the picture, and goes on watching", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	const b = page.browser;
	await writeFile(join(folder, "missing"), "accessibility");
	await b.click("[data-screen] canvas");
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
	await b.click("[data-screen] canvas");
	await b.wait(`document.querySelector("[data-screen-note]")?.textContent.includes("run as administrator")`);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const asked = (await log()).filter((line) => /^(control|view)/.test(line));
	assert.equal(asked.filter((line) => line === "control on").length, 1, asked.join(", "));
	assert.deepEqual(b.errors, []);
});

it(
	"shows someone who may only read what another shows, by itself each time, and nothing to work it with",
	BROWSER,
	async () => {
		await openScreen(DESKTOP, (server, ctx) => person(server, { name: "Vi" }, ctx), { role: "viewer" });
		const b = page.browser;
		const show = async () => {
			const shows = await plainPage({ server: page.server, session, machine }, await owner(page.server, context));
			await shows.view();
			return shows;
		};
		// Nothing says yet which computer the tab is for: someone else's word is needed first.
		await b.wait(`document.querySelector("[data-screen-choice]") !== null`);
		const link = await page.server.client(await owner(page.server, context), context);
		await link.root(async (ctx) => {
			const held = await ctx.get(SessionScreens, { session });
			await held.show({ tab: "one" as TabId, machine, display: 0, label: "" }, ctx);
		}, context);
		await b.wait(`document.body.textContent.includes("Nobody shows this computer here now")`);
		for (let turn = 0; turn < 2; turn++) {
			const shows = await show();
			await b.wait(`document.querySelector("[data-screen] canvas")?.width === 640`);
			await b.click("[data-screen] canvas");
			assert.equal(await b.evaluate(`document.querySelector("[data-screen-stage]").dataset.controls`), "false");
			shows.socket.close();
			await b.wait(`document.body.textContent.includes("Nobody shows this computer here now")`);
		}
		assert.equal((await log()).includes("control on"), false);
		assert.deepEqual(b.errors, []);
	},
);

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

it("shows another person's pointer with their name, and tells what they kept from arriving", BROWSER, async () => {
	await openScreen(DESKTOP);
	await showScreen();
	await takeControl();
	const b = page.browser;
	const { server } = page;
	const hers = await plainPage({ server, session, machine }, { ...page.as, name: "Ann" });
	await hers.view();
	assert.equal((await hers.ask({ do: "control", on: true })).controls, true);
	await b.click("[data-screen-more]");
	await b.wait(
		`/Also here: Ann \\(controls it\\)/.test(document.querySelector("[data-screen-people]")?.textContent ?? "")`,
	);
	await b.evaluate("document.activeElement?.blur()");
	await b.call("Input.dispatchKeyEvent", {
		type: "keyDown",
		key: "Escape",
		code: "Escape",
		windowsVirtualKeyCode: 27,
	});
	await b.wait(`document.querySelector("[data-screen-people]") === null`);
	await takeControl();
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

it("leaves a tab at its computer when someone comes who may not use that one", BROWSER, async () => {
	await openScreen(DESKTOP, (server, ctx) => person(server, { name: "Ann" }, ctx), {
		second: "Windows VM",
		role: "editor",
	});
	const { server } = page;
	const link = await server.client(await owner(server, context), context);
	const workspace = session as unknown as WorkspaceId;
	const two = "two" as TabId;
	const second = await link.root(async (ctx) => {
		const machines = await (await ctx.get(Machines, { workspace })).machines.watch(ctx);
		const other = machines.value.rows.find((row) => row.machine !== machine)!.machine;
		await machines.stop();
		await (await ctx.get(SessionScreens, { session })).show({ tab: two, machine: other, display: 0, label: "" }, ctx);
		const place = withTicks(await ctx.get(Workspace, { workspace }), "share")!;
		await place.setRole({ party: { kind: "person", person: page.as.person }, role: "none", thing: other }, ctx);
		return other;
	}, context);
	await page.open(`/at/w/${session}/-/~side/badlogic.mac-cu.desktop/two`);
	await page.browser.wait(`document.querySelector("[data-screen-choice] [data-screen-machine]") !== null`);
	await new Promise((resolve) => setTimeout(resolve, 1000));
	const rows = await link.root(async (ctx) => {
		const tabs = await (await ctx.get(SessionScreens, { session })).tabs.watch(ctx);
		const { rows } = tabs.value;
		await tabs.stop();
		return rows;
	}, context);
	assert.equal(rows.find(({ tab }) => tab === two)?.machine, second);
});
