// The agents' tools from a script to the driver, given by the rules of Pi Roam's terminal tools: a script works the app of the
// machine the session works on, its screenshot an image block; a switch and a machine they may not work on stop the next
// call.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { owner, person, TEST_MODEL_PROVIDER, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ComputerToolsKind } from "../contract.ts";
import { agentAt, passForMac, pluginCopy, TOOLS, thisDevice } from "./world.ts";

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

let server: TestServer;
let agent: Awaited<ReturnType<typeof agentAt>>;
/** What the driver was asked. */
let log: string;
beforeEach(async () => {
	log = join(await mkdtemp(join(tmpdir(), "e2e-")), "log");
	process.env.STAND_IN_LOG = log;
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	agent = await agentAt(server, plugin);
});
afterEach(async () => {
	try {
		await agent?.close();
	} finally {
		await server?.close(context);
		delete process.env.STAND_IN_LOG;
		await rm(dirname(log), { recursive: true, force: true });
	}
});

/** The value a script returned, from its text. */
const returned = ({ text }: { readonly text: string }) => JSON.parse(text.slice(text.indexOf("{")));

it("gives an agent the tools as it has the terminal ones, and their switches to nobody below their rung", async () => {
	const listed = async () => (await agent.script(`return await api("badlogic__mac_cu__tools")`)).text;
	assert.match(await listed(), /close_menu/);
	assert.equal((await agent.script(`return ${TOOLS}status({})`)).isError, false);
	// An agent switches its own tools with an Admin's rights alone, a person as an Editor.
	const tools = await agent.addTools();
	const change = `return ${TOOLS}switch({ thing: ${JSON.stringify(tools)}, tool: "press", on: false })`;
	assert.equal((await agent.script(change)).isError, true);
	await agent.switchTool(tools, "press", false);
	assert.doesNotMatch(await listed(), /__press/);
});

it("works an app of the session's machine from a script, its pictures image blocks", async () => {
	await agent.addTools();
	const answer = await agent.script(`
		const status = await ${TOOLS}status({});
		const { apps } = await ${TOOLS}apps({});
		const pressed = await ${TOOLS}press({ app: "Notes", label: "Save", see: "screenshot" });
		const shot = await ${TOOLS}screenshot({ app: "Notes" });
		image(shot);
		image(pressed.screenshot);
		const refused = await ${TOOLS}press({ app: "Notes", label: "Same" }).catch((error) => error.message);
		return {
			system: status.system, local: status.localDriver !== undefined, apps: apps.map((app) => app.administrator === true), did: pressed.did,
			mime: shot.mimeType, large: atob(shot.data).length > 200_000, refused,
		};
	`);
	assert.equal(answer.isError, false, answer.text);
	const { refused, ...value } = returned(answer);
	assert.deepEqual(value, {
		system: "macos",
		local: true,
		apps: [false, true],
		did: "pressed Save in Notes",
		mime: "image/png",
		large: true,
	});
	assert.match(refused, /2 elements match.*candidates/);
	assert.deepEqual([agent.harness.errors, server.errors], [[], []]);
});

it("gives a script what a long text shows and what is selected, as the driver says it", async () => {
	await agent.addTools();
	const answer = await agent.script(`return (await ${TOOLS}tree({ app: "Terminal" })).elements[0]`);
	assert.equal(answer.isError, false, answer.text);
	const { ref, role, at, ...said } = returned(answer);
	assert.deepEqual([ref, role, at], ["e1", "TextArea", [0, 0, 800, 600]]);
	assert.deepEqual(said, {
		label: "shell",
		labelLength: 400,
		value: "Last login",
		valueLength: 9000,
		inView: "error: it failed",
		inViewFrom: 8900,
		inViewLength: 2500,
		inViewUnknown: true,
		end: "it failed",
		selected: "failed",
		selectedLength: 3000,
		later: "a field of a newer driver",
	});
	assert.match((await agent.script(`return await api("badlogic__mac_cu__tools__tree")`)).text, /inViewUnknown/);
});

it("takes a switched off tool away, and refuses a machine the agents may not work on", async () => {
	const tools = await agent.addTools();
	await agent.switchTool(tools, "press", false);
	assert.equal((await agent.script(`return ${TOOLS}press({ app: "Notes", label: "Save" })`)).isError, true);
	const other = await agent.script(`return ${TOOLS}status({ machine: "no-such-machine" })`);
	assert.equal(other.isError, true);
	assert.match(other.text, /not available/);
});

it("shows after an action nothing whose tool is switched off, and does not do the action either", async () => {
	const tools = await agent.addTools();
	const press = (see: string) => agent.script(`return ${TOOLS}press({ app: "Notes", label: "Save", see: "${see}" })`);
	assert.equal((await press("screenshot")).isError, false);
	await agent.switchTool(tools, "screenshot", false);
	await agent.switchTool(tools, "tree", false);
	for (const see of ["screenshot", "changes"]) {
		const refused = await press(see);
		assert.equal(refused.isError, true);
		assert.match(refused.text, /switched off here: nothing was done/);
	}
	assert.equal((await agent.script(`return ${TOOLS}press({ app: "Notes", label: "Save" })`)).isError, false);
	// Pressed twice: what was refused did not happen.
	const pressed = (await readFile(log, "utf8")).split("\n").filter((line) => line === "press Save");
	assert.equal(pressed.length, 2);
});

it("lets an Editor switch the tools, and a Viewer only see how they are", async () => {
	const tools = await agent.addTools();
	const { workspace } = agent;
	for (const [role, mayEdit] of [
		["editor", true],
		["viewer", false],
	] as const) {
		const who = await person(server, { name: role, in: [workspace], role }, context);
		const link = await server.client(who, context);
		await link.root(async (ctx) => {
			const held = await ctx.get(ComputerToolsKind.contract, { workspace, thing: tools });
			assert.deepEqual([held.granted.has("read"), held.granted.has("edit")], [true, mayEdit]);
		}, context);
	}
});

describe("an action whose right goes while it is under way", () => {
	/** Presses `label`, takes the right away with `take` once the driver has it or is being started, and what became of it. */
	async function pressed(label: string, when: (lines: string[]) => boolean, take: () => Promise<unknown>) {
		const answer = agent.script(`return ${TOOLS}press({ app: "Notes", label: "${label}" })`);
		const lines = async () => (await readFile(log, "utf8").catch(() => "")).split("\n");
		while (!when(await lines())) await new Promise((resolve) => setTimeout(resolve, 5));
		await take();
		const { isError, text } = await answer;
		assert.equal(isError, true, text);
		return { text, lines: await lines() };
	}
	/** Takes Work on This device from the agents of the session. */
	const noWork = async () => {
		const machine = await server.host.root(thisDevice, context);
		const link = await server.client(await owner(server, context), context);
		await link.root(async (ctx) => {
			const place = withTicks(await ctx.get(Workspace, { workspace: agent.workspace }), "share")!;
			const party = { kind: "agent", session: agent.workspace } as never;
			await place.setRole({ party, role: "none", thing: machine }, ctx);
		}, context);
	};

	for (const what of ["the use of the machine", "its switch"] as const) {
		it(`does not begin where the driver was still starting: ${what}`, async () => {
			const held = join(dirname(log), "held");
			await writeFile(held, "");
			process.env.STAND_IN_HELD = held;
			try {
				const tools = await agent.addTools();
				const starting = (lines: string[]) => lines.includes("starting");
				const { text, lines } = await pressed("Save", starting, () =>
					what === "its switch" ? agent.switchTool(tools, "press", false) : noWork(),
				);
				assert.match(text, /it stopped where it was/);
				await rm(held);
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.equal(lines.includes("press Save"), false);
				assert.doesNotMatch(await readFile(log, "utf8"), /press Save/);
			} finally {
				delete process.env.STAND_IN_HELD;
			}
		});
	}

	it("is taken back at the driver when its switch is turned off", async () => {
		const tools = await agent.addTools();
		const under = (lines: string[]) => lines.some((line) => line.startsWith("never "));
		const { text, lines } = await pressed("Never", under, () => agent.switchTool(tools, "press", false));
		assert.match(text, /press is switched off here: it stopped/);
		const id = lines.find((line) => line.startsWith("never "))!.slice(6);
		await until(async () => (await readFile(log, "utf8")).includes(`cancel ${id}`));
	});

	it("is taken back when the agents may no longer work on the machine", async () => {
		await agent.addTools();
		const { lines } = await pressed("Never", (all) => all.some((line) => line.startsWith("never ")), noWork);
		const id = lines.find((line) => line.startsWith("never "))!.slice(6);
		await until(async () => (await readFile(log, "utf8")).includes(`cancel ${id}`));
	});
});

async function until(done: () => Promise<boolean>): Promise<void> {
	while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 5));
}
