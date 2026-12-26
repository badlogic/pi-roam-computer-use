// What the plugin's own facets share: the agents' object their tools call, and the permissions' object the page asks.

import { arr, bool, bytes, method, obj, opt, Server, SessionId, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { computerPlugin } from "./plugin.ts";
import { Command, Permission } from "./protocol.ts";

/**
 * The computers of a session, for its agents alone: `run` does one command on a machine they may work on, and answers
 * the driver's JSON, a picture's bytes beside it (bytes cross a link as they are). For a session's own worker while a
 * computer use tools thing gives its agents Use.
 */
export const AgentComputers = computerPlugin.remote("agent-computers", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		run: method(obj({ machine: MachineId, command: Command }), obj({ answer: str(), picture: opt(bytes()) })),
	},
});

/** What a computer lets the plugin do, as a person is shown it. */
export const ComputerCheck = obj({
	system: str(),
	osVersion: str(),
	locked: bool(),
	permissions: arr(Permission),
	/** The program its system's settings list for the permissions; empty where there is none. */
	holder: str(),
	/** A developer's own driver runs in place of the released one: its file. */
	localDriver: opt(str()),
});

/**
 * What the computers of a place let the plugin do, for a person with Use there: `check` reads the permissions of one,
 * `request` brings up its system's own prompts and settings page for the missing ones.
 */
export const ComputerChecks = computerPlugin.remote("computer-checks", {
	version: 1,
	params: { workspace: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		check: method(obj({ machine: MachineId }), ComputerCheck),
		request: method(obj({ machine: MachineId }), ComputerCheck),
	},
});
