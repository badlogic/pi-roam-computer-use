// A second computer for the tests: a machine of a small plugin of their own, the server's own files and programs under another
// name, so that whatever the plugin under test does with two computers can be tried with one.

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, type KindName, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { owner, type TestServer } from "@earendil-works/pi-roam/v1/testing";

const PLUGIN = "test.second-computer";
const KIND = `${PLUGIN}.computer`;

/** Its plugin's folder. */
export async function secondComputerPlugin(): Promise<string> {
	const folder = await mkdtemp(join(tmpdir(), "second-computer-"));
	await mkdir(join(folder, "home"));
	const manifest = {
		name: PLUGIN,
		version: "0.0.1",
		title: "A second computer",
		description: "For tests.",
		requires: ["pi.environments"],
	};
	await writeFile(join(folder, "plugin.json"), JSON.stringify(manifest));
	await writeFile(
		join(folder, "contract.ts"),
		`import { editor, obj, plugin } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
export const testPlugin = plugin("${PLUGIN}");
export const Computer = testPlugin.thing("computer", {
	implements: Machine, version: 1, make: { atLeast: editor }, input: obj({}), ticks: {},
});
`,
	);
	await writeFile(
		join(folder, "server.ts"),
		`import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv, thingServer } from "@earendil-works/pi-roam/v1/server";
import { MachineHosts, machineGone, machineStatus } from "@earendil-works/pi-roam/v1/server/environments";
import { Computer, testPlugin } from "./contract.ts";
const HOME = ${JSON.stringify(join(folder, "home"))};
const connect = async () => ({
	host: { env: new NodeExecutionEnv({ cwd: "/" }), home: HOME, hidden: [], platform: "posix", uploads: HOME, fetch: (a, b) => fetch(a, b) },
	close: () => {},
});
export default defineFacet((host) => {
	thingServer(host, Computer, {
		implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
		deleted: (machine, ctx) => machineGone(machine, ctx),
	});
	contribute(host, testPlugin.id("host"), (self) => self.contribute(MachineHosts, { kind: Computer.name, connect }));
});
`,
	);
	return folder;
}

/** Makes one named \`name\` in the Pi of \`server\`, as its owner. */
export async function makeComputer(server: TestServer, name: string, context: Context): Promise<MachineId> {
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const link = await server.client(await owner(server, context), context);
	return link.root(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "make")!;
		const { thing } = await place.makeThing({ kind: KIND as KindName, name, input: {} }, ctx);
		// Made of a kind that is a machine.
		return thing as unknown as MachineId;
	}, context);
}
