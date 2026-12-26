// The agents' tools on this Mac with the driver built from source, end to end: only where both are there
// (`scripts/build-driver.sh`, then `COMPUTER_USE_APP=<a running app of yours> npm test -- test/real-mac.test.ts`). It
// reads that app's window and presses nothing.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { agentAt, pluginCopy, TOOLS } from "./world.ts";

const driver = fileURLToPath(new URL("../driver/bin/computer-use-driver-macos", import.meta.url));
const app = process.env.COMPUTER_USE_APP;
const skip = process.platform !== "darwin" || !existsSync(driver) || app === undefined;

it("reads a window and takes its picture", { skip }, async () => {
	process.env.MAC_CU_DRIVER_MACOS = driver;
	const plugin = await pluginCopy();
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	try {
		const agent = await agentAt(server, plugin);
		await agent.addTools();
		const answer = await agent.script(`
			const app = ${JSON.stringify(app)};
			const times = {};
			const timed = async (name, call) => {
				const start = Date.now();
				const value = await call();
				(times[name] ??= []).push(Date.now() - start);
				return value;
			};
			let status, tree, shot;
			for (let turn = 0; turn < 3; turn++) {
				status = await timed("status", () => ${TOOLS}status({}));
				tree = await timed("tree", () => ${TOOLS}tree({ app }));
				shot = await timed("screenshot", () => ${TOOLS}screenshot({ app }));
			}
			return { permissions: status.permissions, elements: tree.elements.length, size: [shot.width, shot.height], times };
		`);
		assert.equal(answer.isError, false, answer.text);
		console.log(answer.text);
		await agent.close();
	} finally {
		await server.close(context);
		await rm(plugin, { recursive: true, force: true });
	}
});
