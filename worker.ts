// The plugin on a session's worker: the computer use tools (`tools.ts`) through the computer use tools thing in effect,
// each while its switch is on. Without such a thing an agent sees nothing of the plugin, and no agent makes or switches
// one: that is an Admin's.

import { agentKind, contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, switchedTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { ComputerToolsKind } from "./contract.ts";
import { computerPlugin } from "./plugin.ts";
import { COMPUTER_DESCRIPTION, COMPUTER_INSTRUCTIONS, computerTools } from "./tools.ts";

/** The tools' namespace: listed only while an agent has them. */
const NAMESPACE = {
	name: agentKind(ComputerToolsKind.name),
	description: COMPUTER_DESCRIPTION,
	instructions: COMPUTER_INSTRUCTIONS,
};

export default defineFacet((host) => {
	// A registry is read from an object's `self`, so the tools come from a host-lifetime object of their own.
	contribute(host, computerPlugin.id("agent"), (part) => {
		const { session } = part.registry(WorkerRuntime).value;
		const harness = part.registry(SessionHarness);
		switchedTools(part, ComputerToolsKind, computerTools({ session, harness: () => harness.value }), NAMESPACE);
	});
});
