// The plugin's kinds. The computer use tools (`badlogic.mac-cu.tools`): whether the agents at and below a place may work
// with the apps of the machines they may work on, one switch per tool. Nobody has them until an Admin adds one: with
// them an agent operates every app of that computer's user. Data only: every facet imports it.

import { admin, type IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { computerPlugin } from "./plugin.ts";

/** The tools' switches, in the order Settings shows them. */
export const COMPUTER_SWITCHES = [
	"status",
	"apps",
	"tree",
	"screenshot",
	"press",
	"type",
	"key",
	"click",
	"scroll",
	"close_menu",
] as const;

const { seed: _seed, ...switches } = toolSwitches(COMPUTER_SWITCHES, "Computer use");

/** The computer use tools: one switch per tool; Use gives the agents those switched on. Not seeded, made by an Admin. */
export const ComputerToolsKind = computerPlugin.thing("tools", {
	...switches,
	make: { atLeast: admin, for: "people" },
});

/** A computer use tools thing's id. */
export type ComputerToolsId = IdOf<typeof ComputerToolsKind>;
