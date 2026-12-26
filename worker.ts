// The plugin on a session's worker: the computer use tools (`tools.ts`) through the computer use tools thing in effect,
// each while its switch is on, in the kind's namespace with its own make, config and switch.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, switchedTools, switchesTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { COMPUTER_SWITCHES, ComputerToolsKind } from "./contract.ts";
import { computerPlugin } from "./plugin.ts";
import { COMPUTER_DESCRIPTION, COMPUTER_INSTRUCTIONS, computerTools } from "./tools.ts";

export default defineFacet((host, self) => {
	switchesTools(self, ComputerToolsKind, {
		description: COMPUTER_DESCRIPTION,
		instructions: COMPUTER_INSTRUCTIONS,
		names: COMPUTER_SWITCHES,
		seed: "Computer use",
	});
	// A registry is read from an object's `self`, so the tools come from a host-lifetime object of their own.
	contribute(host, computerPlugin.id("agent"), (part) => {
		const { session } = part.registry(WorkerRuntime).value;
		const harness = part.registry(SessionHarness);
		switchedTools(part, ComputerToolsKind, computerTools({ session, harness: () => harness.value }));
	});
});
