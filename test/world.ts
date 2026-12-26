// What the end-to-end tests share: a copy of the plugin a test server loads, and This device passing for a Mac whose
// driver is the stand-in.

import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Ctx, BACKGROUND_CONTEXT as context, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ids, owner, type TestServer, testHarness, within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { type ComputerToolsId, ComputerToolsKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * The plugin's own files in a folder of their own: the repository can't be a test server's plugin, as Pi Roam's built-in
 * plugins under its `node_modules` would lie inside it.
 */
export async function pluginCopy(): Promise<string> {
	const copy = await mkdtemp(join(tmpdir(), "mac-cu-plugin-"));
	for (const name of await readdir(ROOT))
		if (/\.(ts|tsx|css|json|md)$/.test(name) && name !== "package-lock.json")
			await cp(join(ROOT, name), join(copy, name));
	return copy;
}

/** Makes this machine say it is a Mac on macOS 26.4 and run the stand-in driver, until the answer is called. */
export async function passForMac(): Promise<() => Promise<void>> {
	const folder = await mkdtemp(join(tmpdir(), "mac-cu-mac-"));
	const bin = join(folder, "bin");
	await mkdir(bin);
	await writeFile(join(bin, "uname"), '#!/bin/sh\n[ "$1" = -m ] && echo arm64 || echo Darwin\n');
	await writeFile(join(bin, "sw_vers"), "#!/bin/sh\necho 26.4\n");
	for (const name of await readdir(bin)) await chmod(join(bin, name), 0o755);
	const before = process.env.PATH;
	process.env.PATH = `${bin}:${before}`;
	process.env.MAC_CU_DRIVER_MACOS = join(ROOT, "test/stand-in-driver.mjs");
	// The driver is copied away from the recording it plays.
	process.env.STAND_IN_FIXTURE = join(ROOT, "test/screen.fixture");
	return async () => {
		process.env.PATH = before;
		delete process.env.MAC_CU_DRIVER_MACOS;
		await rm(folder, { recursive: true, force: true });
	};
}

/** This device's id. */
export async function thisDevice(ctx: Ctx) {
	const device = await ctx.get(OneThing, { kind: ThisDevice.name });
	return ids.thing(await until(device.thing, (id) => id !== "", within("This device", ctx)), ThisDevice);
}

/** The tools' names in a script, up to their verb. */
export const TOOLS = "tools.badlogic__mac_cu__tools__";

/** A session's agent on `server` that works on This device, and what a test does with it. */
export async function agentAt(server: TestServer, plugin: string) {
	const me = await owner(server, context);
	const machine = await server.host.root(thisDevice, context);
	const location = { machine, folder: ids.folder(server.home) };
	const harness = await testHarness(server, { plugins: [plugin], location }, context);
	const { workspace } = harness;
	return {
		harness,
		workspace,
		close: () => harness.close(context),
		/** What script `code` answers the model. */
		script: async (code: string): Promise<{ readonly text: string; readonly isError: boolean }> => {
			harness.respond([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("ok")]),
			]);
			const { status } = await harness.ask("Go on.", context);
			if (status !== "done") throw new Error(`the run ended ${status}`);
			const { text, isError } = harness.results().findLast((entry) => entry.tool === "codemode")!;
			return { text, isError };
		},
		/** Adds the tools to the agent's session as the owner, and waits until the agent has them. */
		addTools: async (): Promise<ComputerToolsId> => {
			const link = await server.client(me, context);
			const thing = await link.root(async (ctx) => {
				const place = withTicks(await ctx.get(Workspace, { workspace }), "make")!;
				const input = { disabled: [] };
				const made = await place.makeThing({ kind: ComputerToolsKind.name, name: "Computer use", input }, ctx);
				return ids.thing(made.thing, ComputerToolsKind);
			}, context);
			await harness.held(thing, (held) => held.granted.has("use"), within("the tools held", context));
			return thing;
		},
		/** Switches a tool as the owner. */
		switchTool: async (thing: ComputerToolsId, tool: "press" | "screenshot" | "tree", on: boolean): Promise<void> => {
			const link = await server.client(me, context);
			await link.root(async (ctx) => {
				const ref = await ctx.get(ComputerToolsKind.contract, { workspace, thing });
				await withTicks(ref, "edit")!.switchTool({ tool, on }, ctx);
			}, context);
		},
	};
}
