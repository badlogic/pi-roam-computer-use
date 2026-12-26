// The agents' tools on a Windows computer over the SSH machine kind, end to end: a real Pi Roam server, its connection
// to the computer, the driver copied there and started in the desktop of the user signed in at its screen. Only where one
// is named:
//
//   COMPUTER_USE_WINDOWS='{"host":"127.0.0.1","port":22,"user":"me","identityFile":"/home/me/.ssh/id"}' \
//   npm test -- test/real-windows.test.ts
//
// It tries the released driver, downloaded as anybody's Pi does it; with `MAC_CU_DRIVER_WINDOWS=<an exe>` that one.
//
// It opens nothing: Calculator has to be open there, another app in front. It presses 1 + 2 = in it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SshHost, type SshHostId } from "@earendil-works/pi-roam/v1/ssh";
import { owner, TEST_MODEL_PROVIDER, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { agentAt, pluginCopy, TOOLS } from "./world.ts";

type Computer = { readonly host: string; readonly port: number; readonly user: string; readonly identityFile: string };

const computer = JSON.parse(process.env.COMPUTER_USE_WINDOWS ?? "null") as Computer | null;
const skip = computer === null;

let plugin: string;
let server: TestServer;
let agent: Awaited<ReturnType<typeof agentAt>>;
let machine: SshHostId;

before(async () => {
	if (skip) return;
	plugin = await pluginCopy();
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	agent = await agentAt(server, plugin);
	await agent.addTools();
	machine = await sshHost(computer!);
});
after(async () => {
	await close();
	if (plugin !== undefined) await rm(plugin, { recursive: true, force: true });
});

let closed: Promise<void> | undefined;

/** Ends the agent and its server, once. */
function close(): Promise<void> {
	closed ??= (async () => {
		await agent?.close();
		await server?.close(context);
	})();
	return closed;
}

/** The computer as an SSH host in the agent's session, its key trusted as it is now. */
async function sshHost({ host, port, user, identityFile }: Computer): Promise<SshHostId> {
	const keys = execFileSync("ssh-keyscan", ["-p", String(port), "-T", "30", host], { encoding: "utf8" });
	const hostKeys = keys
		.split("\n")
		.flatMap((line) => (/^\S+ ((?:ssh|ecdsa)-\S+ \S+)$/.exec(line.trim()) ?? []).slice(1));
	const by = { kind: "person", person: (await owner(server, context)).person } as const;
	const input = {
		address: { host, port, user },
		hostKeys,
		signIn: { kind: "system" as const, identityFile },
	};
	const { workspace } = agent.harness;
	const made = await server.host.root(
		async (ctx) => makeThing(await ctx.get(Things, {}), SshHost, { workspace, name: "Windows", input, by }, ctx),
		context,
	);
	return made.thing;
}

/** What script `code` returned, `machine` its computer. */
async function ran(code: string): Promise<Record<string, unknown>> {
	const answer = await agent.script(`const machine = ${JSON.stringify(machine)};
		const times = {};
		const timed = async (name, call) => {
			const start = Date.now();
			const value = await call();
			(times[name] ??= []).push(Date.now() - start);
			return value;
		};
		${code}`);
	assert.equal(answer.isError, false, answer.text);
	const value = JSON.parse(answer.text.slice(answer.text.indexOf("{")));
	console.log(JSON.stringify(value));
	return value;
}

/** Runs `line` of cmd.exe on the computer, past Pi. */
function direct(line: string): string {
	const { host, port, user, identityFile } = computer!;
	const known = ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"];
	return execFileSync("ssh", ["-i", identityFile, "-p", String(port), ...known, `${user}@${host}`, line], {
		encoding: "utf8",
	});
}

/** Where the drivers lie there. */
const FOLDER = "%LOCALAPPDATA%\\Pi\\badlogic.mac-cu";

it("finds Windows, puts the driver there and reads what is open", { skip }, async () => {
	const { system, permissions } = await ran(`
		const status = await timed("first status", () => ${TOOLS}status({ machine }));
		await timed("status", () => ${TOOLS}status({ machine }));
		const { apps } = await timed("apps", () => ${TOOLS}apps({ machine }));
		return { ...status, apps: apps.map(({ app }) => app), times };
	`);
	assert.deepEqual([system, permissions], ["windows", []]);
});

it("counts in Calculator while another app stays in front", { skip }, async () => {
	const value = await ran(`
		const app = "Calculator";
		for (const label of ["Clear", "One", "Plus", "Two"]) await timed("press", () => ${TOOLS}press({ machine, app, label }));
		const done = await timed("press and see", () => ${TOOLS}press({ machine, app, label: "Equals", see: "changes" }));
		const { elements } = await timed("tree", () => ${TOOLS}tree({ machine, app, label: "Display is" }));
		const shot = await timed("screenshot", () => ${TOOLS}screenshot({ machine, app }));
		const { before, after } = done.surroundings;
		return { display: elements[0]?.label, size: [shot.width, shot.height], bytes: atob(shot.data).length, before, after, times };
	`);
	assert.equal(value.display, "Display is 3");
	assert.deepEqual(value.after, value.before);
});

it("ends the driver with the plugin", { skip }, async () => {
	const names = () => direct(`dir /s /b /a-d "${FOLDER}"`).trim().split(/\r?\n/);
	const running = () => /computer-use-driver/i.test(direct("tasklist"));
	assert.equal(running(), true);
	await close();
	for (let tries = 0; running() && tries < 30; tries++) await new Promise((done) => setTimeout(done, 1000));
	assert.equal(running(), false);
	console.log(JSON.stringify(names().map((name) => name.split("\\").slice(-2).join("\\"))));
});
