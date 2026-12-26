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
	type SignInId,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { ids, owner, person, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { Controlling, type ScreenId, ScreenKind, Watching } from "../contract.ts";
import { screenPath } from "../own.ts";
import { encodeFeedback } from "../picture.ts";
import { Decoder, encode, KIND } from "../protocol.ts";
import { moveTo, typeText } from "../screen-input.ts";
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

let folder: string;
let server: TestServer;
let pi: WorkspaceId;
let machine: Awaited<ReturnType<typeof thisDevice>>;
let screen: ScreenId;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "screen-socket-"));
	for (const name of ["LOG", "MISSING", "NEWS", "SLOW"])
		process.env[`STAND_IN_${name}`] = join(folder, name.toLowerCase());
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
	for (const name of ["LOG", "MISSING", "NEWS", "SLOW"]) delete process.env[`STAND_IN_${name}`];
	await rm(folder, { recursive: true, force: true });
});

/** What reached the driver, a line each. */
const log = async () => (await readFile(join(folder, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const inputs = async () => (await log()).filter((line) => line.startsWith("input ")).map((line) => line.slice(6));
const news = (event: object) => appendFile(join(folder, "news"), `${JSON.stringify(event)}\n`);

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`waited for ${what}; the driver's log: ${(await log()).join(" | ")}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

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

/** A page of person `who`, signed in anew, with the screen's socket open and everything it brought. */
async function page(who: { readonly person: PersonId; readonly name: string }) {
	const { signIn, url } = await server.host.root(async (ctx) => {
		const signIns = await ctx.get(SignIns, {});
		const said = { provider: "test", subject: who.person, label: "a page", kind: "browser" } as const;
		const issued = await signIns.issue({ ...who, ...said }, ctx);
		return { ...issued, ...(await signIns.urlToken({ signIn: issued.signIn, path: screenPath(pi, screen) }, ctx)) };
	}, context);
	const socket = new WebSocket(`ws://127.0.0.1:${server.port}${url}`);
	socket.binaryType = "arraybuffer";
	const events: Record<string, unknown>[] = [];
	const answers = new Map<number, Record<string, unknown>>();
	const state = { pictures: 0, code: 0, view: 0 };
	const page = { signIn: signIn as SignInId, socket, events, state, ask, input, view, drawn };
	const decoder = new Decoder(({ kind, id, body }) => {
		if (kind === KIND.video || kind === KIND.still) state.pictures++;
		else {
			const fields = JSON.parse(new TextDecoder().decode(body));
			if (kind === KIND.event) events.push(fields);
			else answers.set(id, { ...fields, failed: kind === KIND.failure });
		}
	});
	socket.onmessage = ({ data }) => decoder.push(new Uint8Array(data));
	socket.onclose = ({ code }) => {
		state.code = code;
	};
	let last = 0;
	const text = (value: object) => new TextEncoder().encode(JSON.stringify(value));
	async function ask(request: object): Promise<Record<string, unknown>> {
		const id = ++last;
		socket.send(encode(KIND.request, id, text(request)));
		await until(() => answers.has(id), `the answer to ${JSON.stringify(request)}`);
		return answers.get(id)!;
	}
	/** Sends input whatever it was told: a page of someone who does not care what they may. */
	function input(x: number, view = state.view): void {
		socket.send(encode(KIND.input, view, moveTo({ x, y: 0 })));
	}
	/** Asks for the pictures and says that the first is drawn, unless it is not. */
	async function view(isDrawn = true): Promise<void> {
		const answer = await ask({ do: "view", codecs: ["h264"], width: 640, height: 360 });
		assert.equal(answer.codec, "h264", JSON.stringify(answer));
		state.view = Number(answer.view);
		if (isDrawn) drawn(1);
	}
	/** Says which video picture was drawn last. */
	function drawn(video: number, view = state.view): void {
		const feedback = { video, still: 0, needsKey: false, needsSharp: false, width: 640, height: 360 };
		socket.send(encode(KIND.feedback, view, encodeFeedback(feedback)));
	}
	await until(() => socket.readyState !== WebSocket.CONNECTING, "the socket");
	return page;
}
type Page = Awaited<ReturnType<typeof page>>;

const ann = () => person(server, { name: "Ann", in: [pi], role: "editor" }, context);

/** Goes on sending input until `opened` is closed, and longer; then nothing of it may have come after the release. */
async function nothingAfterTheEnd(opened: Page, end: () => Promise<unknown>, code: number): Promise<void> {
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
			opened.input(0.5);
			await until(async () => (await inputs()).at(-1)?.startsWith("01") === true, "input");
			await role(who.person, Controlling, false);
			await until(
				() => opened.events.filter(({ controls }) => controls === false).length === turn,
				"the news of it",
			);
			const before = await inputs();
			assert.equal(before.at(-1), "07");
			opened.input(0.5);
			await opened.ask({ do: "ping" });
			assert.deepEqual(await inputs(), before);
			assert.equal(opened.state.code, 0);
		}
	});
});

describe("a socket is over at once, and nothing it still brings arrives,", () => {
	/** Someone who controls the screen. */
	async function controlling(): Promise<{ readonly who: Awaited<ReturnType<typeof ann>>; readonly opened: Page }> {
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
		const mine = await server.client(await owner(server, context), context);
		await mine.root(async (ctx) => {
			const held = withTicks(await ctx.get(ScreenKind.contract, { workspace: pi, thing: screen }), "watch")!;
			await until(() => held.watchers.value.length === 1, "the watcher gone from the list");
		}, context);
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
		const frame = encode(KIND.input, opened.state.view, typeText("a")[0]!);
		frame[4] = frame[4]! | 0x80;
		opened.socket.send(frame);
		await until(() => opened.state.code !== 0, "the close");
		assert.equal((await inputs()).at(-1), "07");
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
		await news({ locked: true });
		await until(() => opened.events.some(({ locked }) => locked === true), "the news of it");
		const before = await inputs();
		assert.equal(before.at(-1), "07");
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
