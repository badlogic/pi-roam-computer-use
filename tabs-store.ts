// The tabs of each session's remote desktop: one per screen someone opened there, of which computer and display. They are the
// session's, as its terminals are: everyone there sees the same ones, until one is closed. It checks no caller:
// `SessionScreens` does.

import {
	EpochMs,
	epochNow,
	epochPlus,
	eq,
	type FacetHost,
	int,
	invalid,
	method,
	obj,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	str,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { ScreenTab, TabId } from "./own.ts";
import { computerPlugin } from "./plugin.ts";

/** The most tabs of a session. */
const TABS_MAX = 12;

/** Every session's tabs, oldest first, and every write. */
export const TabsStore = computerPlugin.local("tabs", {
	version: 1,
	params: {},
	members: {
		tabs: queries(ScreenTab, { ofSession: obj({ session: SessionId }) }),
		/** Adds a tab, the last; refused past `TABS_MAX`. */
		add: method(obj({ session: SessionId, tab: TabId, machine: MachineId, display: int({ min: 0 }) })),
		/** Shows another computer or display in `tab`; one that is gone stays so. */
		change: method(obj({ session: SessionId, tab: TabId, machine: MachineId, display: int({ min: 0 }) })),
		/** Removes `tab`. Safe to repeat. */
		remove: method(obj({ session: SessionId, tab: TabId })),
	},
});

const Tabs = computerPlugin.table("tabs", {
	version: 1,
	columns: {
		session: SessionId,
		tab: str<TabId>(),
		machine: str<MachineId>(),
		display: int(),
		openedAt: EpochMs,
	},
	key: ["session", "tab"],
	indexes: { by_opened: ["session", "openedAt"] },
});

/** Serves `TabsStore` on `host`. */
export function serveTabs(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TabsStore, (_params, self) => {
		const tabs = self.table(Tabs);
		const ofSession = ({ session }: { readonly session: SessionId }) =>
			query(Tabs)
				.where((t) => eq(t.session, session))
				.orderBy((t) => t.openedAt, "asc");
		return {
			tabs: self.queries(
				tabs,
				{
					map: ({ tab, machine, display }) => ({ tab, machine, display }),
					reads: ["tab", "machine", "display"],
				},
				{ ofSession },
			),
			add: ({ session, tab, machine, display }, ctx) =>
				self.tx(async (tx) => {
					const { items } = await tx.page(tabs, ofSession({ session }), TABS_MAX);
					if (items.length === TABS_MAX) throw tooMany();
					// Later than the last: the order they were opened in is the row's.
					const now = epochNow();
					const last = items.at(-1)?.openedAt;
					const openedAt = last === undefined || now > last ? now : epochPlus(last, 1);
					tx.put(tabs, { session, tab, machine, display, openedAt });
					return null;
				}, ctx),
			change: ({ session, tab, machine, display }, ctx) =>
				self.tx(async (tx) => {
					if ((await tx.get(tabs, { session, tab })) !== undefined) {
						tx.update(tabs, { session, tab }, { machine, display });
					}
					return null;
				}, ctx),
			remove: ({ session, tab }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(tabs, { session, tab });
					return null;
				}, ctx),
		};
	});
}

function tooMany() {
	return invalid("args", `computer use: a session has ${TABS_MAX} remote desktops at most: close one first`, {
		message: messages.message("tooManyTabs", TABS_MAX),
	});
}
