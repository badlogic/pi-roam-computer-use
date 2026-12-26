// A computer's screen in the app, in a real browser (`test/screen-page.ts`). Who may see and control it, what
// the computer still has to permit, and who else is there.

import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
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
	type OpenPageOptions,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { ScreenKind } from "../contract.ts";
import { encodePoint } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { press } from "../screen-input.ts";
import { plainPage } from "./plain-page.ts";
import {
	BROWSER,
	colour,
	folder,
	inputs,
	log,
	openScreen,
	openWith,
	page,
	plugin,
	shot,
	showScreen,
	takeControl,
	until,
} from "./screen-page.ts";
import { thisDevice } from "./world.ts";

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

describe("a session's pane without a screen", () => {
	/** Opens a session of the owner's beside which "Remote desktop" is open; the session. */
	async function openPane(as: OpenPageOptions["as"] = (server, ctx) => owner(server, ctx)): Promise<WorkspaceId> {
		await openWith({ plugins: [plugin, TEST_MODEL_PROVIDER], as, viewport: DESKTOP });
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
