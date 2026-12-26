// The plugin's kinds. The computer use tools (`badlogic.mac-cu.tools`): whether the agents at and below a place may work
// with the apps of the machines they may work on, one switch per tool, by the rules of Pi Roam's own terminal tools: whoever
// has a shell on a computer has this power there already. Seeded with every switch on. A screen is no thing: it belongs to
// the session it is open in (`own.ts`). Data only: every facet imports it.

import { admin, type IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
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

/** The computer use tools: one switch per tool; Use gives the agents those switched on (`toolSwitches`). */
export const ComputerToolsKind = computerPlugin.thing("tools", toolSwitches(COMPUTER_SWITCHES, "Computer use tools"));

/** A computer use tools thing's id. */
export type ComputerToolsId = IdOf<typeof ComputerToolsKind>;

/**
 * What a screen was until 0.3: a thing. Nobody makes one any more; those that were made stay, say so, and can be removed.
 */
export const OldScreenKind = computerPlugin.thing("screen", {
	version: 2,
	state: {},
	ticks: { read: { label: messages.message("tickWatch"), for: "people", gives: [], atLeast: admin } },
});

/** Its one view. */
export const OldScreenView = computerPlugin.view("screen");
