// Who may see and control a screen, asked of the server itself over a plain socket: what a role gives, and that a right,
// a machine or a sign-in taken away ends it in that moment, whatever the page still sends; and that the person at the
// computer wins. The driver is the stand-in, which notes everything that reaches it.

import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PersonId,
	type Reference,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { ids, owner, person, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { Controlling, type ScreenId, ScreenKind, Watching } from "../contract.ts";
import { encodePoint } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { encodeHeld, press, pressKey, typeText } from "../screen-input.ts";
import { type PlainPage, plainPage, until, type Who } from "./plain-page.ts";
import { passForMac, pluginCopy, thisDevice } from "./world.ts";

let plugin: string;
let undo: () => Promise<void>;
before(async () => {
	plugin = await pluginCopy();
	undo = await passForMac();
});
after(async () => {
	await undo();
	await rm(plugin, { recursive: true, force: true });
});

const NAMES = ["LOG", "MISSING", "NEWS", "SLOW", "TYPES", "GRANTS"];
let folder: string;
let server: TestServer;
let pi: WorkspaceId;
let machine: Awaited<ReturnType<typeof thisDevice>>;
let screen: ScreenId;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "screen-socket-"));
	for (const name of NAMES) process.env[`STAND_IN_${name}`] = join(folder, name.toLowerCase());
	server = await testServer({ plugins: [plugin] }, context);
	pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	machine = await server.host.root(thisDevice, context);
	const link = await server.client(await owner(server, context), context);
	screen = await link.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "make")!;
		const { thing } = await place.makeThing({ kind: ScreenKind.name, name: "My Mac", input: {} }, ctx);
		const made = ids.thing(thing, ScreenKind);
		const held = withTicks(await ctx.get(ScreenKind.contract, { workspace: pi, thing: made }), "control")!;
		await held.choose(
			{ machine: ids.thing(machine, (await import("@earendil-works/pi-roam/v1/environments")).Machine) },
			ctx,
		);
		return made;
	}, context);
});
afterEach(async () => {
	await server?.close(context);
	for (const name of NAMES) delete process.env[`STAND_IN_${name}`];
	await rm(folder, { recursive: true, force: true });
});

/** What reached the driver, a line each. */
const log = async () => (await readFile(join(folder, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const inputs = async () => (await log()).filter((line) => line.startsWith("input ")).map((line) => line.slice(6));
const news = (event: object) => appendFile(join(folder, "news"), `${JSON.stringify(event)}\n`);

/** Does `act` with the place's Share as its owner does it. */
const share = (act: (place: Shared, ctx: Ctx) => Promise<unknown>) => async () => {
	const link = await server.client(await owner(server, context), context);
	await link.root(async (ctx) => act(withTicks(await ctx.get(Workspace, { workspace: pi }), "share")!, ctx), context);
};
type Shared = NonNullable<Reference<typeof Workspace>> &
	Required<Pick<Reference<typeof Workspace>, "setRole" | "setRoleExtra">>;

/** Gives person `who` a role of the screen's own, or takes it. */
const role = (who: PersonId, extra: { readonly name: string }, on: boolean) =>
	share((place, ctx) =>
		place.setRoleExtra({ party: { kind: "person", person: who }, extra: extra.name, on, thing: screen }, ctx),
	)();

/** A page of person `who` without a browser, on this test's screen. */
const page = (who: Who) => plainPage({ server, workspace: pi, screen }, who);

const ann = () => person(server, { name: "Ann", in: [pi], role: "editor" }, context);

/** Goes on sending input until `opened` is closed, and longer; then nothing of it may have come after the release. */
async function nothingAfterTheEnd(opened: PlainPage, end: () => Promise<unknown>, code: number): Promise<void> {
	// Something held, which has to come up.
	opened.does(press(0, true, 1, { x: 0.5, y: 0.5 }));
	const sending = setInterval(() => opened.input(0.5), 1);
	try {
		await until(async () => (await inputs()).length > 3, "input");
		await end();
		await until(() => opened.state.code !== 0, "the close");
	} finally {
		clearInterval(sending);
	}
	assert.equal(opened.state.code, code);
	await until(async () => (await log()).includes("unview"), "the stream's end");
	assert.deepEqual((await inputs()).at(-1), "07");
}

describe("a role of the screen's own", () => {
	it("lets someone watch, who then can't control it whatever their page sends", async () => {
		const who = await ann();
		const refused = await page(who);
		await until(() => refused.state.code !== 0, "the refusal");
		assert.equal(refused.state.code, 4403);
		await role(who.person, Watching, true);
		const watching = await page(who);
		await watching.view();
		await until(() => watching.state.pictures > 5, "the pictures");
		assert.deepEqual(await watching.ask({ do: "control", on: true }), { controls: false, failed: false });
		watching.input(0.5);
		await watching.ask({ do: "ping" });
		assert.deepEqual(await inputs(), []);
		assert.equal((await log()).includes("control on"), false);
	});

	it("lets someone control it, which gives watching too, and tells them each time it is taken away", async () => {
		const who = await ann();
		await role(who.person, Controlling, true);
		const opened = await page(who);
		await opened.view();
		await role(who.person, Watching, true);
		for (const turn of [1, 2]) {
			await role(who.person, Controlling, true);
			// The role is there once the page is given the control.
			await until(async () => (await opened.ask({ do: "control", on: true })).controls === true, "the control");
			opened.does(pressKey(0xe1, true, 0));
			await until(async () => (await inputs()).at(-1) === "0401e10000", "input");
			await role(who.person, Controlling, false);
			await until(
				() => opened.events.filter(({ controls }) => controls === false).length === turn,
				"the news of it",
			);
			// The driver is a process of its own: it may write that down a moment later.
			await until(async () => (await inputs()).at(-1) === "07", "what was held to come up");
			const before = await inputs();
			opened.input(0.5);
			await opened.ask({ do: "ping" });
			assert.deepEqual(await inputs(), before);
			assert.equal(opened.state.code, 0);
		}
	});
});

describe("a socket is over at once, and nothing it still brings arrives,", () => {
	/** Someone who controls the screen. */
	async function controlling(): Promise<{
		readonly who: Awaited<ReturnType<typeof ann>>;
		readonly opened: PlainPage;
	}> {
		const who = await ann();
		await role(who.person, Controlling, true);
		const opened = await page(who);
		await opened.view();
		assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
		return { who, opened };
	}

	it("when its sign-in ends, others of the same person untouched", async () => {
		const { who, opened } = await controlling();
		const other = await page(who);
		await nothingAfterTheEnd(
			opened,
			() =>
				server.host.root(
					async (ctx) => (await ctx.get(SignIns, {})).revoke({ person: who.person, signIn: opened.signIn }, ctx),
					context,
				),
			4403,
		);
		await other.ask({ do: "ping" });
		assert.equal(other.state.code, 0);
		await until(() => other.state.people?.length === 0, "the news that they left");
	});

	it("when the role on the screen is taken away", async () => {
		const { who, opened } = await controlling();
		await nothingAfterTheEnd(opened, () => role(who.person, Controlling, false), 4403);
	});

	it("when the use of the machine is taken away", async () => {
		const { who, opened } = await controlling();
		const party = { kind: "person", person: who.person } as const;
		const taken = share((place, ctx) => place.setRole({ party, role: "viewer", thing: machine }, ctx));
		await nothingAfterTheEnd(opened, taken, 4403);
	});

	it("when it sends input in pieces, which would leave the driver everyone shares waiting", async () => {
		const { opened } = await controlling();
		opened.does(pressKey(0xe1, true, 0));
		const frame = encode(KIND.input, opened.state.view, typeText("a") as Uint8Array);
		frame[4] = frame[4]! | 0x80;
		opened.socket.send(frame);
		await until(() => opened.state.code !== 0, "the close");
		await until(async () => (await inputs()).at(-1) === "07", "what was held to come up");
	});
});

describe("the person at the computer wins:", () => {
	const mine = async () => {
		const opened = await page(await owner(server, context));
		await opened.view();
		assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
		return opened;
	};

	it("once they stopped the sharing no input arrives, and control needs a picture again", async () => {
		const opened = await mine();
		await news({ stopped: "The user stopped the stream", byPerson: true });
		await until(() => opened.events.some(({ byPerson }) => byPerson === true), "the news of it");
		const before = await inputs();
		opened.input(0.5);
		assert.equal((await opened.ask({ do: "control", on: true })).controls, false);
		assert.deepEqual(await inputs(), before);
		await opened.view();
		assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
	});

	it("once the screen is locked the control is gone, also after it is unlocked", async () => {
		const opened = await mine();
		opened.does(pressKey(0xe1, true, 0));
		await opened.ask({ do: "ping" });
		await news({ locked: true });
		await until(() => opened.events.some(({ locked }) => locked === true), "the news of it");
		await until(async () => (await inputs()).at(-1) === "07", "what was held to come up");
		const before = await inputs();
		await news({ locked: false });
		await until(() => opened.events.some(({ locked }) => locked === false), "the news of it");
		opened.input(0.5);
		await opened.ask({ do: "ping" });
		assert.deepEqual(await inputs(), before);
	});

	it("control names the permission it lacks, and leaves the picture alone", async () => {
		await writeFile(join(folder, "missing"), "accessibility");
		const opened = await page(await owner(server, context));
		// The stand-in shows nothing while anything is missing: the view was there before.
		await rm(join(folder, "missing"));
		await opened.view();
		await writeFile(join(folder, "missing"), "accessibility");
		const answer = await opened.ask({ do: "control", on: true });
		assert.deepEqual([answer.failed, answer.code, answer.permission], [true, "not_permitted", "Accessibility"]);
		assert.equal(opened.state.code, 0);
	});
});

it("is made for a computer, and not for one its maker may not use or that has no driver", async () => {
	const link = await server.client(await owner(server, context), context);
	await link.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "make")!;
		const make = (input: object) => place.makeThing({ kind: ScreenKind.name, name: "My Mac", input }, ctx);
		const made = ids.thing((await make({ machine })).thing, ScreenKind);
		const held = withTicks(await ctx.get(ScreenKind.contract, { workspace: pi, thing: made }), "watch")!;
		assert.equal(held.machine.value, machine);
		await assert.rejects(make({ machine: "no-such-machine" }));
		await assert.rejects(make({ machine: 5 }));
	}, context);
});

describe("a view", () => {
	const moves = async () => (await inputs()).filter((hex) => hex.startsWith("01")).length;

	it("takes input once a picture of it is drawn, whatever is said of the one before", async () => {
		const opened = await page(await owner(server, context));
		let before = 0;
		for (const _turn of [1, 2]) {
			const old = opened.state.view;
			await opened.view(false);
			assert.notEqual(opened.state.view, old);
			assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
			opened.input(0.5);
			opened.drawn(0);
			// Drawn late, clicked late: of the display before.
			opened.drawn(1, old);
			opened.input(0.5, old);
			opened.input(0.5);
			await opened.ask({ do: "ping" });
			assert.equal(await moves(), before);
			opened.drawn(1);
			opened.input(0.5, old);
			opened.input(0.5);
			await until(async () => (await moves()) === before + 1, "input");
			before++;
		}
		assert.equal(await moves(), 2);
	});

	it("is over once the screen is locked: unlocked, only another one shows it and takes input", async () => {
		const opened = await page(await owner(server, context));
		await opened.view();
		await news({ locked: true });
		await until(() => opened.events.some(({ locked }) => locked === true), "the news of it");
		await news({ locked: false });
		await until(() => opened.events.some(({ locked }) => locked === false), "the news of it");
		assert.equal((await opened.ask({ do: "control", on: true })).controls, false);
		opened.drawn(1);
		opened.input(0.5);
		await opened.ask({ do: "ping" });
		assert.equal(await moves(), 0);
		await opened.view(false);
		assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
		opened.input(0.5);
		await opened.ask({ do: "ping" });
		assert.equal(await moves(), 0);
		opened.drawn(1);
		opened.input(0.5);
		await until(async () => (await moves()) === 1, "input");
	});
});

it("takes a view back that never started once its page is gone", async () => {
	await writeFile(join(folder, "slow"), "");
	const opened = await page(await owner(server, context));
	void opened.view().catch(() => {});
	await until(async () => (await log()).includes("slow view"), "the view asked");
	opened.socket.close();
	await until(async () => (await log()).includes("unview"), "the view taken back");
});

describe("several people at one computer", () => {
	/** Two people who both control the screen, each on a page of their own. */
	async function two() {
		const who = await ann();
		await role(who.person, Controlling, true);
		const pages = [await page(await owner(server, context)), await page(who)] as const;
		for (const one of pages) {
			await one.view();
			assert.equal((await one.ask({ do: "control", on: true })).controls, true);
		}
		return pages;
	}
	const at = { x: 0.5, y: 0.5 };

	it("control it at the same time, know of each other, and see where the other points", async () => {
		const [mine, hers] = await two();
		await until(
			() => mine.state.people?.[0]?.controls === true && hers.state.people?.[0]?.controls === true,
			"each other",
		);
		assert.equal(mine.state.people![0]!.name, "Ann");
		hers.socket.send(encode(KIND.point, hers.state.view, encodePoint({ x: 7, y: 9 })));
		await until(() => mine.state.points.length === 1, "her pointer");
		assert.deepEqual(mine.state.points, [[mine.state.people![0]!.id, { x: 7, y: 9 }]]);
		assert.deepEqual(hers.state.points, []);
		// Both click, one after the other.
		mine.does(press(0, true, 1, at), press(0, false, 1, at));
		await mine.ask({ do: "ping" });
		hers.does(press(1, true, 1, at), press(1, false, 1, at));
		await until(async () => (await inputs()).length === 4, "both clicks");
		hers.socket.close();
		await until(() => mine.state.people?.length === 0, "the news that she left");
		assert.deepEqual(mine.state.points.at(-1), [mine.state.points[0]![0], undefined]);
	});

	it("wait for each other's drag, and what waited too long is dropped and said so", async () => {
		const [mine, hers] = await two();
		const click = [press(1, true, 1, at), press(1, false, 1, at)];
		mine.does(press(0, true, 1, at));
		await mine.ask({ do: "ping" });
		// A page says again and again what it holds: else it comes up after a while, and a slow machine takes that long.
		const held = encodeHeld({ buttons: new Set([0]), keys: new Set() });
		const holding = setInterval(() => mine.socket.send(encode(KIND.holding, mine.state.view, held)), 500);
		hers.does(...click);
		await until(() => hers.events.some(({ dropped }) => dropped !== undefined), "the news of it");
		assert.deepEqual(hers.events.at(-1)!.dropped, { by: (await owner(server, context)).name, why: "holds" });
		// The drag ends in time: what she does meanwhile arrives after it.
		hers.does(...click);
		await hers.ask({ do: "ping" });
		clearInterval(holding);
		mine.does(press(0, false, 1, at));
		await until(async () => (await inputs()).length === 4, "her click");
		assert.deepEqual(
			(await inputs()).map((hex) => hex.slice(0, 6)),
			["020001", "020000", "020101", "020100"],
		);
	});

	it("whoever leaves lets go of what they hold, and of nothing else", async () => {
		const [mine, hers] = await two();
		mine.does(press(0, true, 1, at));
		await mine.ask({ do: "ping" });
		hers.socket.close();
		await until(async () => (await log()).includes("unview"), "her end");
		assert.equal((await inputs()).includes("07"), false);
		mine.does(press(0, false, 1, at));
		await until(async () => (await inputs()).length === 2, "the drag's end");
	});

	it("wait until the computer has typed another's long text, and are told when it takes too long", async () => {
		const [mine, hers] = await two();
		mine.does(press(0, true, 1, at), press(0, false, 1, at));
		await until(async () => (await inputs()).length === 2, "my click");
		await writeFile(join(folder, "types"), "");
		mine.does(typeText("a long text") as Uint8Array);
		await mine.ask({ do: "ping" });
		// Longer than anyone rests between two letters: it is still being typed.
		await new Promise((resolve) => setTimeout(resolve, 800));
		hers.does(press(0, true, 1, at), press(0, false, 1, at), typeText("p") as Uint8Array);
		await until(() => hers.events.some(({ dropped }) => dropped !== undefined), "the news of it");
		await rm(join(folder, "types"));
		await new Promise((resolve) => setTimeout(resolve, 800));
		hers.does(typeText("assword") as Uint8Array);
		await until(() => hers.events.filter(({ dropped }) => dropped !== undefined).length === 2, "that this went too");
		assert.deepEqual(
			(await inputs()).map((hex) => hex.slice(0, 2)),
			["02", "02", "05"],
		);
	});

	it("hear that someone uses the computer itself, and that it is theirs again", async () => {
		const [mine, hers] = await two();
		mine.does(press(0, true, 1, at));
		await mine.ask({ do: "ping" });
		await news({ used: true });
		await until(() => mine.events.some(({ dropped }) => dropped !== undefined), "the news of it");
		assert.deepEqual(mine.events.at(-1)!.dropped, { why: "computer", by: "" });
		hers.does(press(0, true, 1, at));
		await until(() => hers.events.some(({ dropped }) => dropped !== undefined), "that hers did not arrive");
		await until(async () => (await inputs()).at(-1) === "07", "what was held to come up");
		await news({ used: false });
		await until(async () => {
			hers.does(press(0, true, 1, at));
			await hers.ask({ do: "ping" });
			return (await inputs()).at(-1)?.startsWith("0200") === true;
		}, "her click");
	});

	it("point nowhere any more on a display they left", async () => {
		const [mine, hers] = await two();
		hers.socket.send(encode(KIND.point, hers.state.view, encodePoint({ x: 7, y: 9 })));
		await until(() => mine.state.points.length === 1, "her pointer");
		await hers.view();
		await until(() => mine.state.points.length === 2, "its end");
		assert.equal(mine.state.points[1]![1], undefined);
	});

	it("watch another display until the driver gives them the control of it, and type there only after a click", async () => {
		const [mine] = await two();
		mine.does(press(0, true, 1, at), press(0, false, 1, at));
		await until(async () => (await inputs()).length === 2, "a click");
		await writeFile(join(folder, "grants"), "");
		await mine.view();
		assert.equal((await log()).includes("control off"), true);
		// Whatever a page sends before: it is nothing the person may rely on.
		mine.does(press(0, true, 1, at), press(0, false, 1, at));
		await mine.ask({ do: "ping" });
		await rm(join(folder, "grants"));
		await until(() => mine.events.some(({ controls }) => controls === true), "the control of it");
		mine.does(typeText("password") as Uint8Array);
		await until(() => mine.events.some(({ dropped }) => dropped !== undefined), "that it did not arrive");
		assert.deepEqual(mine.events.at(-1)!.dropped, { why: "click", by: "" });
		assert.equal((await inputs()).length, 2);
		mine.does(press(0, true, 1, at), press(0, false, 1, at), typeText("password") as Uint8Array);
		await until(async () => (await inputs()).length === 5, "it after a click");
	});

	it("get the control again however often they change the display before the driver gave it", async () => {
		const [mine] = await two();
		await writeFile(join(folder, "grants"), "");
		await mine.view();
		await mine.view();
		await rm(join(folder, "grants"));
		await until(() => mine.events.some(({ controls }) => controls === true), "the control of the last one");
		mine.does(press(0, true, 1, at));
		await until(async () => (await inputs()).length === 1, "a click");
		// Given back it stays given back.
		await mine.ask({ do: "control", on: false });
		await mine.view();
		await mine.ask({ do: "ping" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(mine.events.filter(({ controls }) => controls === true).length, 1);
	});
});
