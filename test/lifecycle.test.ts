// No driver outlives what started it: the plugin reloaded, the server closed or killed hard. Counted as processes of the
// machine, by the folder each test's drivers run from.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { agentAt, passForMac, pluginCopy, TOOLS } from "./world.ts";

let undo: () => Promise<void>;
before(async () => {
	undo = await passForMac();
});
after(() => undo());

/** How many drivers run from below `home`. */
const running = (home: string) =>
	new Promise<number>((resolve) =>
		execFile("pgrep", ["-f", `${home}/Library/Caches/badlogic.mac-cu/.*driver`], (_none, out) =>
			resolve(out.split("\n").filter(Boolean).length),
		),
	);

async function untilRunning(home: string, count: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	while ((await running(home)) !== count) {
		assert.ok(Date.now() < deadline, `${await running(home)} drivers run, not ${count}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

it("ends with a reload of the plugin, which starts another at the next use, and with the server", async () => {
	const plugin = await pluginCopy();
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	const { home } = server;
	try {
		const agent = await agentAt(server, plugin);
		await agent.addTools();
		const status = async () => assert.equal((await agent.script(`return ${TOOLS}status({})`)).isError, false);
		await status();
		await untilRunning(home, 1);
		const texts = join(plugin, "messages.ts");
		await writeFile(texts, (await readFile(texts, "utf8")).replace('"Computer use tools"', '"Edited"'));
		await server.apply(context);
		await untilRunning(home, 0);
		await status();
		await untilRunning(home, 1);
		await agent.close();
	} finally {
		await server.close(context);
		await rm(plugin, { recursive: true, force: true });
	}
	await untilRunning(home, 0);
});

it("ends with a server killed hard", async () => {
	const home = await mkdtemp(join(tmpdir(), "hard-end-"));
	const child = spawn(
		process.execPath,
		[
			...["--import", "@earendil-works/pi-roam/v1/testing/register"],
			fileURLToPath(new URL("hard-end-child.ts", import.meta.url)),
			home,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	try {
		await new Promise<void>((resolve, reject) => {
			child.stdout.on("data", (text) => String(text).includes("ready") && resolve());
			child.once("exit", () => reject(new Error("the child ended early")));
		});
		await untilRunning(home, 1);
		child.kill("SIGKILL");
		await untilRunning(home, 0);
	} finally {
		child.kill("SIGKILL");
		await rm(home, { recursive: true, force: true });
	}
});
