// The remote desktop's entry of a session's area, a tab per desktop, and which of those tabs this page has open.
//
// Its name is not the one it had while all desktops shared one tab ("screen"): the area remembers how many tabs an entry has,
// and one remembered as the only tab would lead to a tab of its own at each press and never be in front itself.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { plugin } from "@earendil-works/pi-roam/v1/web";
import type { TabId } from "./own.ts";
import { computerPlugin } from "./plugin.ts";

export const DesktopTab = plugin(computerPlugin.name).sidePart<TabId | undefined>("desktop");

/** What each tab open on this page shows: they stay mounted behind another. */
const open = new Map<TabId, { readonly session: SessionId; readonly machine: MachineId }>();

/** Notes that tab `tab` shows `machine`, until the answer is called. */
export function noteTab(tab: TabId, session: SessionId, machine: MachineId): () => void {
	const shows = { session, machine };
	open.set(tab, shows);
	return () => {
		if (open.get(tab) === shows) open.delete(tab);
	};
}

/** The tab of `session` on this page that shows `machine`, other than `tab`. */
export function tabShowing(machine: MachineId, session: SessionId, tab: TabId): TabId | undefined {
	return [...open].find(([one, shows]) => one !== tab && shows.session === session && shows.machine === machine)?.[0];
}
