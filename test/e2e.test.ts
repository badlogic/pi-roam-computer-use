// The agents' tools from a script to the driver: nobody has them until a person adds the thing; then a script works the
// app of the machine the session works on, its screenshot an image block; a switch and a lost role stop the next call.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, afterEach, before, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import {
	ids,
	owner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { type ComputerToolsId, ComputerToolsKind } from "../contract.ts";
import { passForMac, pluginCopy, thisDevice } from "./world.ts";

const TOOLS = "tools.badlogic__mac_cu__tools__";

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
let harness: TestHarness;
let me: PagePerson;
beforeEach(async () => {
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	me = await owner(server, context);
	const machine = await server.host.root(thisDevice, context);
	const location = { machine, folder: ids.folder(server.home) };
	harness = await testHarness(server, { plugins: [plugin], location }, context);
});
afterEach(async () => {
	try {
		await harness?.close(context);
	} finally {
		await server?.close(context);
	}
});

/** What script `code` answers the model. */
async function script(code: string): Promise<{ readonly text: string; readonly isError: boolean }> {
	harness.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("ok")]),
	]);
	assert.equal((await harness.ask("Go on.", context)).status, "done");
	const { text, isError } = harness.results().findLast((entry) => entry.tool === "codemode")!;
	return { text, isError };
}

/** The value a script returned, from its text. */
const returned = ({ text }: { readonly text: string }) => JSON.parse(text.slice(text.indexOf("{")));

/** Adds the tools to the agent's session as the owner. */
async function addTools(): Promise<ComputerToolsId> {
	const link = await server.client(me, context);
	const thing = await link.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: harness.workspace }), "make")!;
		const made = await place.makeThing(
			{ kind: ComputerToolsKind.name, name: "Computer use", input: { disabled: [] } },
			ctx,
		);
		return ids.thing(made.thing, ComputerToolsKind);
	}, context);
	await harness.held(thing, (held) => held.granted.has("use"), within("the tools held", context));
	return thing;
}

/** Runs `fn` on the tools thing as the owner. */
async function switchTool(thing: ComputerToolsId, tool: "press", on: boolean): Promise<void> {
	const link = await server.client(me, context);
	await link.root(async (ctx) => {
		const ref = await ctx.get(ComputerToolsKind.contract, { workspace: harness.workspace, thing });
		await withTicks(ref, "edit")!.switchTool({ tool, on }, ctx);
	}, context);
}

it("gives nobody the tools until a person adds them, and an agent can't add them itself", async () => {
	assert.match((await script(`return ${TOOLS}status({})`)).text, /not a function|unknown|no tool/i);
	const made = await script(`return ${TOOLS}make({})`);
	assert.equal(made.isError, true);
	assert.match(made.text, /people only|ask a person|Admin/);
});

it("works an app of the session's machine from a script, its pictures image blocks", async () => {
	await addTools();
	const answer = await script(`
		const status = await ${TOOLS}status({});
		const { apps } = await ${TOOLS}apps({});
		const pressed = await ${TOOLS}press({ app: "Notes", label: "Save", see: "screenshot" });
		const shot = await ${TOOLS}screenshot({ app: "Notes" });
		image(shot);
		image(pressed.screenshot);
		const refused = await ${TOOLS}press({ app: "Notes", label: "Same" }).catch((error) => error.message);
		return {
			system: status.system, local: status.localDriver !== undefined, apps: apps.length, did: pressed.did,
			mime: shot.mimeType, large: atob(shot.data).length > 200_000, refused,
		};
	`);
	assert.equal(answer.isError, false, answer.text);
	const { refused, ...value } = returned(answer);
	assert.deepEqual(value, {
		system: "macos",
		local: true,
		apps: 1,
		did: "pressed Save in Notes",
		mime: "image/png",
		large: true,
	});
	assert.match(refused, /2 elements match.*candidates/);
	assert.deepEqual([harness.errors, server.errors], [[], []]);
});

it("takes a switched off tool away, and refuses a machine the agents may not work on", async () => {
	const tools = await addTools();
	await switchTool(tools, "press", false);
	await until(
		(await harness.held(tools, () => true, within("held", context))).ref.state,
		(state) => state.kind === "live",
		context,
	);
	assert.equal((await script(`return ${TOOLS}press({ app: "Notes", label: "Save" })`)).isError, true);
	const other = await script(`return ${TOOLS}status({ machine: "no-such-machine" })`);
	assert.equal(other.isError, true);
	assert.match(other.text, /not available/);
});
