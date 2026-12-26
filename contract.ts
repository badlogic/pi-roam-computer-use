// The plugin's kinds. The computer use tools (`badlogic.mac-cu.tools`): whether the agents at and below a place may work
// with the apps of the machines they may work on, one switch per tool. Nobody has them until an Admin adds one: with
// them an agent operates every app of that computer's user. And a computer's screen (`badlogic.mac-cu.screen`), for people
// alone: seen and controlled from the page. Neither gives the other. Data only: every facet imports it.

import { admin, arr, bool, type IdOf, method, nul, obj, PersonId, type Static, str } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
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

const { seed: _seed, ...switches } = toolSwitches(COMPUTER_SWITCHES, "Computer use");

/** The computer use tools: one switch per tool; Use gives the agents those switched on. Not seeded, made by an Admin. */
export const ComputerToolsKind = computerPlugin.thing("tools", {
	...switches,
	make: { atLeast: admin, for: "people" },
});

/** A computer use tools thing's id. */
export type ComputerToolsId = IdOf<typeof ComputerToolsKind>;

/** Someone with a screen open: whether they control it, or only watch. */
export const Watcher = obj({ person: PersonId, name: str(), controls: bool() });

/** Someone with a screen open (see `Watcher`). */
export type Watcher = Static<typeof Watcher>;

/** A screen's one view. */
export const ScreenView = computerPlugin.view("screen");

/**
 * A computer's screen: which machine (`""`: none chosen yet) and who has it open now. Watch shows it, Control also works
 * its mouse and keyboard and chooses the machine: two rights of their own, an Admin's unless given to someone. A person
 * also needs Use on the machine. No right is an agent's.
 */
export const ScreenKind = computerPlugin.thing("screen", {
	version: 1,
	make: { atLeast: admin, for: "people" },
	state: { machine: str(), watchers: arr(Watcher) },
	methods: {
		/** Where a browser opens the screen's socket: signed in as the caller for one use, for this screen only. */
		attach: method(obj({}), obj({ url: str() })),
		/** Shows machine `machine` from now on; refused for one without a driver. */
		choose: method(obj({ machine: MachineId }), nul()),
	},
	ticks: {
		watch: { label: messages.message("tickWatch"), for: "people", gives: ["machine", "watchers", "attach"] },
		control: { label: messages.message("tickControl"), for: "people", gives: ["watch", "choose"] },
	},
});

/** A screen's id. */
export type ScreenId = IdOf<typeof ScreenKind>;

/** A screen's id's schema (see `ScreenId`). */
export const ScreenId = str<ScreenId>({ min: 1, max: 200 });
