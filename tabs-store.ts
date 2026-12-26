// What the plugin remembers of remote desktops: which computer and display each tab of a session shows, by the tab's id in the
// address, so it is the same after a reload and on another device; and which system each computer runs, as it was found
// last. It checks no caller: `SessionScreens` does.

import {
	EpochMs,
	epochNow,
	epochPlus,
	eq,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { MachineSystem, ScreenTab, type TabId } from "./own.ts";
import { computerPlugin } from "./plugin.ts";

/** The most tabs remembered of a session: the oldest beyond is forgotten, and asks which computer again. */
const TABS_MAX = 40;

export const TabsStore = computerPlugin.local("tabs", {
	version: 2,
	params: {},
	members: {
		/** Session `session`'s tabs, oldest first. */
		tabs: queries(ScreenTab, { ofSession: obj({ session: SessionId }) }),
		/** Tab `tab` shows this from now on. */
		show: method(obj({ session: SessionId, desktop: ScreenTab })),
		/** What `machine` ran when it was found last; nothing where it never was. */
		system: method(obj({ machine: MachineId }), union([MachineSystem, nul()])),
		remember: method(obj({ machine: MachineId, system: MachineSystem })),
	},
});

const Desktops = computerPlugin.table("desktops", {
	version: 1,
	columns: {
		session: SessionId,
		tab: str<TabId>(),
		machine: str<MachineId>(),
		display: int(),
		label: str(),
		openedAt: EpochMs,
	},
	key: ["session", "tab"],
	indexes: { by_opened: ["session", "openedAt"] },
});

const Systems = computerPlugin.table("systems", {
	version: 1,
	columns: { machine: str<MachineId>(), system: str<Static<typeof MachineSystem>>() },
	key: ["machine"],
});

/** Serves `TabsStore` on `host`. */
export function serveTabs(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TabsStore, (_params, self) => {
		const tabs = self.table(Desktops);
		const systems = self.table(Systems);
		const ofSession = ({ session }: { readonly session: SessionId }) =>
			query(Desktops)
				.where((t) => eq(t.session, session))
				.orderBy((t) => t.openedAt, "asc");
		return {
			tabs: self.queries(
				tabs,
				{
					map: ({ tab, machine, display, label }) => ({ tab, machine, display, label }),
					reads: ["tab", "machine", "display", "label"],
				},
				{ ofSession },
			),
			show: ({ session, desktop: { tab, machine, display, label } }, ctx) =>
				self.tx(async (tx) => {
					if ((await tx.get(tabs, { session, tab })) !== undefined) {
						tx.update(tabs, { session, tab }, { machine, display, label });
						return null;
					}
					const { items } = await tx.page(tabs, ofSession({ session }), TABS_MAX);
					if (items.length === TABS_MAX) tx.delete(tabs, { session, tab: items[0]!.tab });
					// Later than the last: the order they were opened in is the row's.
					const now = epochNow();
					const last = items.at(-1)?.openedAt;
					const openedAt = last === undefined || now > last ? now : epochPlus(last, 1);
					tx.put(tabs, { session, tab, machine, display, label, openedAt });
					return null;
				}, ctx),
			system: ({ machine }, ctx) => self.tx(async (tx) => (await tx.get(systems, { machine }))?.system ?? null, ctx),
			remember: ({ machine, system }, ctx) =>
				self.tx(async (tx) => {
					tx.put(systems, { machine, system });
					return null;
				}, ctx),
		};
	});
}
