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
	type Role,
	type SessionId,
	type ThingId,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { encodePoint, SessionScreens, type TabId } from "../own.ts";
import { encode, KIND } from "../protocol.ts";
import { encodeHeld, press, pressKey, typeText } from "../screen-input.ts";
import { TabsStore } from "../tabs-store.ts";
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
let session: SessionId;
let machine: MachineId;
let harness: Awaited<ReturnType<typeof testHarness>>;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "screen-socket-"));
	for (const name of NAMES) process.env[`STAND_IN_${name}`] = join(folder, name.toLowerCase());
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	machine = ids.thing(await server.host.root(thisDevice, context), Machine);
	const location = { machine, folder: ids.folder(server.home) };
	harness = await testHarness(server, { plugins: [plugin], location }, context);
	session = harness.session;
});
afterEach(async () => {
	await harness?.close(context);
	await server?.close(context);
	for (const name of NAMES) delete process.env[`STAND_IN_${name}`];
	await rm(folder, { recursive: true, force: true });
});

/** What reached the driver, a line each. */
const log = async () => (await readFile(join(folder, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const inputs = async () => (await log()).filter((line) => line.startsWith("input ")).map((line) => line.slice(6));
const news = (event: object) => appendFile(join(folder, "news"), `${JSON.stringify(event)}\n`);

/** The session as the workspace it is. */
const place = () => session as unknown as WorkspaceId;

/** Gives person `who` role `role` in the session, or on `thing` there. */
async function setRole(who: PersonId, role: Role, thing?: ThingId): Promise<void> {
	const link = await server.client(await owner(server, context), context);
	await link.root(async (ctx) => {
		const held = withTicks(await ctx.get(Workspace, { workspace: place() }), "share")!;
		const party = { kind: "person", person: who } as const;
		await held.setRole({ party, role, ...(thing && { thing }) }, ctx);
	}, context);
}

/** A page of person `who` without a browser, on this session's screen of the machine. */
const page = (who: Who) => plainPage({ server, session, machine }, who);

const ann = (role: Exclude<Role, "none"> = "editor") => person(server, { name: "Ann", in: [place()], role }, context);

/** What `who` may ask of the session's screens. */
async function screensOf<T>(who: Awaited<ReturnType<typeof ann>>, act: (held: Screens, ctx: Ctx) => Promise<T>) {
	const link = await server.client(who, context);
	return link.root(async (ctx) => act(await ctx.get(SessionScreens, { session }), ctx), context);
}
type Screens = Reference<typeof SessionScreens>;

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

describe("someone who may only read the session", () => {
	for (const role of ["viewer", "participant"] as const)
		it(`sees a screen only while someone who may use the machine shows it, and controls nothing: ${role}`, async () => {
			const who = await ann(role);
			await assert.rejects(
				screensOf(who, (held, ctx) => held.attach({ machine }, ctx)),
				{ code: "forbidden" },
			);
			// Nor over an address of their own making.
			const refused = await page(who);
			await until(() => refused.state.code !== 0, "the refusal");
			assert.equal(refused.state.code, 4410);
			assert.deepEqual(await log(), []);

			const shows = await page(await owner(server, context));
			await shows.view();
			await screensOf(who, async (held, ctx) => assert.match((await held.attach({ machine }, ctx)).url, /screen/));
			const watching = await page(who);
			await watching.view();
			await until(() => watching.state.pictures > 5, "the pictures");
			assert.deepEqual(await watching.ask({ do: "control", on: true }), { controls: false, failed: false });
			watching.input(0.5);
			watching.does(press(0, true, 1, { x: 0.5, y: 0.5 }), typeText("no") as Uint8Array);
			await watching.ask({ do: "ping" });
			assert.deepEqual(await inputs(), []);
			assert.equal((await log()).includes("control on"), false);
			assert.equal(watching.state.code, 0);
			shows.socket.close();
			await until(() => watching.state.code !== 0, "the end with the last who shows it");
			assert.equal(watching.state.code, 4410);
		});
});

describe("someone who may only read,", () => {
	/** Asks for the pictures of `watching`: whether that was refused, and what the driver heard of it. */
	async function asked(watching: PlainPage) {
		const before = (await log()).length;
		const answer = await watching.ask({ do: "view", codecs: ["h264"], width: 640, height: 360 });
		// What it hears late of the others' pictures, as their end, is none of theirs.
		const heard = (await log()).slice(before).filter((line) => /^(slow )?view|^control/.test(line));
		return [answer.failed, heard, watching.state.code];
	}

	it("has no pictures any more once whoever showed them looks away", async () => {
		const shows = await page(await owner(server, context));
		await shows.view();
		const watching = await page(await ann("viewer"));
		await watching.view();
		await until(() => watching.state.pictures > 3, "the pictures");
		await shows.ask({ do: "unview" });
		const ended = async () => (await log()).filter((line) => line === "unview").length;
		await until(async () => (await ended()) === 2, "the end of theirs too");
		assert.deepEqual(await asked(watching), [true, [], 0]);
	});

	it("starts no pictures the person at the computer stopped, or that nobody asked for", async () => {
		const shows = await page(await owner(server, context));
		const watching = await page(await ann("viewer"));
		assert.deepEqual(await asked(watching), [true, [], 0]);
		await shows.view();
		await news({ stopped: "The user stopped the stream", byPerson: true });
		await until(() => shows.events.some(({ byPerson }) => byPerson === true), "the news of it");
		assert.deepEqual(await asked(watching), [true, [], 0]);
		await shows.view();
		await watching.view();
		await until(() => watching.state.pictures > 3, "the pictures");
	});

	it("hears of nobody in another session at the same computer, and of nobody at all when refused", async () => {
		const other = await testHarness(server, { plugins: [plugin] }, context);
		try {
			const there = await plainPage({ server, session: other.session, machine }, await owner(server, context));
			await there.view();
			const who = await ann("viewer");
			const refused = await page(who);
			await until(() => refused.state.code !== 0, "the refusal");
			assert.equal(refused.state.people, undefined);
			const shows = await page(await person(server, { name: "Bob", in: [place()], role: "editor" }, context));
			await shows.view();
			const watching = await page(who);
			await watching.view();
			there.socket.send(encode(KIND.point, there.state.view, encodePoint({ x: 7, y: 9 })));
			await there.ask({ do: "ping" });
			await watching.ask({ do: "ping" });
			assert.deepEqual([watching.state.people?.map(({ name }) => name), watching.state.points], [["Bob"], []]);
			// Who shares the pointer hears of everyone.
			assert.equal(shows.state.people?.length, 2);
		} finally {
			await other.close(context);
		}
	});
});

describe("someone who may use the machine in the session", () => {
	it("says what a tab shows, and closes the screen for everyone; who only reads does neither", async () => {
		const [who, reader] = [await ann(), await person(server, { name: "Vi", in: [place()], role: "viewer" }, context)];
		const tab = { tab: "one" as TabId, machine, display: 0, label: "" };
		const opened = await page(who);
		await opened.view();
		const other = await page(await owner(server, context));
		await other.view();
		await screensOf(who, async (held, ctx) => {
			assert.deepEqual(await held.computers({}, ctx), [{ machine, system: "macos" }]);
			await held.show(tab, ctx);
		});
		await screensOf(reader, async (held, ctx) => {
			assert.deepEqual(await held.computers({}, ctx), []);
			await assert.rejects(held.show({ ...tab, display: 2 }, ctx), { code: "forbidden" });
			await assert.rejects(held.close({ machine }, ctx), { code: "forbidden" });
			const listed = await held.tabs.watch(ctx);
			assert.deepEqual(listed.value.rows, [tab]);
			await listed.stop();
		});
		assert.deepEqual([opened.state.code, other.state.code], [0, 0]);
		await screensOf(who, (held, ctx) => held.close({ machine }, ctx));
		await until(() => opened.state.code !== 0 && other.state.code !== 0, "both closed");
		assert.deepEqual([opened.state.code, other.state.code], [4410, 4410]);
	});

	it("goes on watching what others show when they may only read from now on, and controls nothing", async () => {
		const who = await ann();
		const opened = await page(who);
		await opened.view();
		const other = await page(await owner(server, context));
		await other.view();
		assert.equal((await opened.ask({ do: "control", on: true })).controls, true);
		opened.does(pressKey(0xe1, true, 0));
		await until(async () => (await inputs()).at(-1) === "0401e10000", "input");
		await setRole(who.person, "viewer");
		await until(() => opened.events.some(({ controls }) => controls === false), "the news of it");
		await until(async () => (await inputs()).at(-1) === "07", "what was held to come up");
		const before = await inputs();
		opened.input(0.5);
		assert.equal((await opened.ask({ do: "control", on: true })).controls, false);
		assert.deepEqual(await inputs(), before);
		assert.equal(opened.state.code, 0);
	});
});

describe("a socket is over at once, and nothing it still brings arrives,", () => {
	/** Someone who controls the screen. */
	async function controlling(): Promise<{
		readonly who: Awaited<ReturnType<typeof ann>>;
		readonly opened: PlainPage;
	}> {
		const who = await ann();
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

	it("when the use of the machine is taken away, and nobody else shows it", async () => {
		const { who, opened } = await controlling();
		await nothingAfterTheEnd(opened, () => setRole(who.person, "viewer"), 4410);
	});

	it("when the machine is taken away, or they are out of the session", async () => {
		const { who, opened } = await controlling();
		await nothingAfterTheEnd(opened, () => setRole(who.person, "none"), 4403);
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

it("forgets what the tabs of a session showed once that is gone", async () => {
	const tab = { tab: "one" as TabId, machine, display: 0, label: "" };
	const gone = await testHarness(server, { plugins: [plugin] }, context);
	const me = await owner(server, context);
	const link = await server.client(me, context);
	await link.root(async (ctx) => {
		for (const one of [session, gone.session]) await (await ctx.get(SessionScreens, { session: one })).show(tab, ctx);
	}, context);
	const sessions = () => server.host.root(async (ctx) => (await ctx.get(TabsStore, {})).sessions({}, ctx), context);
	assert.equal((await sessions()).length, 2);
	await gone.close(context);
	await link.root(async (ctx) => {
		const pi = await server.host.root(async (inner) => (await inner.get(Things, {})).pi({}, inner), ctx);
		const all = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
		await all.removeWorkspace({ workspace: gone.session as unknown as WorkspaceId }, ctx);
	}, context);
	await harness.close(context);
	server = await server.restart(context);
	await until(async () => (await sessions()).length === 1, "it is forgotten");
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
		hers.does(press(0, true, 1, at), press(0, false, 1, at));
		await until(() => hers.events.some(({ dropped }) => dropped !== undefined), "the news of it");
		assert.deepEqual(
			(await inputs()).map((hex) => hex.slice(0, 2)),
			["02", "02", "05"],
		);
		await rm(join(folder, "types"));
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

	it("watch another display until the driver gives them the control of it", async () => {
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
		assert.equal((await inputs()).length, 2);
		mine.does(typeText("word") as Uint8Array);
		await until(async () => (await inputs()).length === 3, "what they type");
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
