// The plugin on the server: the tools' switches, the drivers, and the objects that reach a computer (`computers.ts`).

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { openDrivers, serveAgents, serveChecks } from "./computers.ts";
import { COMPUTER_SWITCHES, ComputerToolsKind } from "./contract.ts";
import { computerPlugin } from "./plugin.ts";
import { serveScreens } from "./screens.ts";
import { serveSignInLives } from "./sign-in-lives.ts";
import { serveTabs } from "./tabs-store.ts";

/** The tools' switches, a value per thing. */
const ComputerSwitches = computerPlugin.thingValue(ComputerToolsKind, "switches", switchesValue(COMPUTER_SWITCHES));

export default defineFacet((host) => {
	serveToolSwitches(host, ComputerToolsKind, COMPUTER_SWITCHES, ComputerSwitches);
	const drivers = openDrivers(host);
	serveAgents(host, drivers);
	serveChecks(host, drivers);
	serveSignInLives(host);
	serveTabs(host);
	serveScreens(host, drivers);
});
