// The agents' tools from a script to the driver: nobody has them until a person adds the thing; then a script works the
// app of the machine the session works on, its screenshot an image block; a switch and a lost role stop the next call.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, afterEach, before, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { agentAt, passForMac, pluginCopy, TOOLS } from "./world.ts";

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
beforeEach(async () => {
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	agent = await agentAt(server, plugin);
});
afterEach(async () => {
	try {
		await agent?.close();
	} finally {
		await server?.close(context);
	}
});

/** The value a script returned, from its text. */
const returned = ({ text }: { readonly text: string }) => JSON.parse(text.slice(text.indexOf("{")));

it("gives nobody the tools until a person adds them, and an agent can't add them itself", async () => {
	assert.match((await agent.script(`return ${TOOLS}status({})`)).text, /not a function|unknown|no tool/i);
	const made = await agent.script(`return ${TOOLS}make({})`);
	assert.equal(made.isError, true);
	assert.match(made.text, /people only|ask a person|Admin/);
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
	assert.deepEqual([agent.harness.errors, server.errors], [[], []]);
});

it("takes a switched off tool away, and refuses a machine the agents may not work on", async () => {
	const tools = await agent.addTools();
	await agent.switchTool(tools, "press", false);
	assert.equal((await agent.script(`return ${TOOLS}press({ app: "Notes", label: "Save" })`)).isError, true);
	const other = await agent.script(`return ${TOOLS}status({ machine: "no-such-machine" })`);
	assert.equal(other.isError, true);
	assert.match(other.text, /not available/);
});
