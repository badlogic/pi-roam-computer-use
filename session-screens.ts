// A session's screens for the people in it: its tabs, which screens are open, and where a page opens one. The rule
// is the terminals': Use of the machine in the session opens, works and closes its screen, Read alone watches one that is
// open there. Agents get nothing of it. The screens themselves go over a socket of their own (`screens.ts`).

import {
	allow,
	type Ctx,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	type SessionId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, givesTo, Things } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	machineAccess,
	machineAnswer,
	machineDenial,
} from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { messages } from "./messages.ts";
import type { OpenScreens } from "./open-screens.ts";
import { type ScreenTab, SessionScreens, screenPath, type TabId } from "./own.ts";
import { TabsStore } from "./tabs-store.ts";

const PRESENT = allow({});
const NOT_HERE = deny("computer use: people present in this session only");

/** Serves `SessionScreens` on `host`. */
export function serveSessionScreens(host: FacetHost<PiRoamPrincipal>, screens: OpenScreens): void {
	host.serve(
		SessionScreens,
		({ session }, principal, _admitted, self) => {
			const workspace = placeOf(session);
			const caller = callerOfPrincipal(principal);
			const things = self.get(Things, {});
			const signIns = self.get(SignIns, {});
			const store = self.get(TabsStore, {});
			const tabsNow = async (ctx: Ctx) => (await store.tabs.ofSession.page({ session }, 100, ctx)).items;
			const tabOf = async (tab: TabId, ctx: Ctx) => (await tabsNow(ctx)).find((row) => row.tab === tab);
			const needUse = async (machine: MachineId, ctx: Ctx) => {
				checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
				ctx.abortSignal?.throwIfAborted();
			};
			/** Takes a tab off `machine`: with Use of it, or once there is no such machine any more. */
			const mayTake = async (machine: MachineId, ctx: Ctx) => {
				if ((await things.kindOf({ thing: machine }, ctx)) !== null) await needUse(machine, ctx);
			};
			/** Tab `before` is gone: with the last one of its machine that screen is over for everyone here. */
			const ended = async ({ machine }: ScreenTab, ctx: Ctx) => {
				if (!(await tabsNow(ctx)).some((row) => row.machine === machine)) screens.close(session, machine);
			};
			return {
				tabs: self.list("tabs", [[store.tabs.ofSession, { session }]]).value,
				open: self.follow<MachineId[]>(async (observer, context) => {
					const tell = () => {
						const value = screens.shownIn(session);
						observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, context);
					};
					return { value: screens.shownIn(session), detach: screens.watch(tell) };
				}),
				attach: async ({ machine }, ctx) => {
					const answer = await machineAnswer(things, workspace, machine, caller, ctx);
					const access = machineAccess(caller, answer);
					if (access === "none") {
						const denial = machineDenial(machine, caller, answer)!;
						throw forbidden(denial.text, { message: denial.message });
					}
					if (access === "read" && !screens.isOpen(session, machine)) {
						throw forbidden("computer use: nobody shows this screen here now", {
							message: messages.message("notOpen"),
						});
					}
					// The calling sign-in: one object serves every sign-in of the person.
					const signedIn = ctx.principal;
					if (signedIn?.kind !== "person" || signedIn.signIn === undefined) {
						throw forbidden("computer use: a screen opens for a signed-in person", {
							message: messages.message("noSignIn"),
						});
					}
					return signIns.urlToken({ signIn: signedIn.signIn, path: screenPath(session, machine) }, ctx);
				},
				openTab: async ({ tab, machine, display }, ctx) => {
					await needUse(machine, ctx);
					await store.add({ session, tab, machine, display }, ctx);
					return null;
				},
				changeTab: async ({ tab, machine, display }, ctx) => {
					const before = await tabOf(tab, ctx);
					await needUse(machine, ctx);
					if (before !== undefined && before.machine !== machine) await mayTake(before.machine, ctx);
					await store.change({ session, tab, machine, display }, ctx);
					if (before !== undefined && before.machine !== machine) await ended(before, ctx);
					return null;
				},
				closeTab: async ({ tab }, ctx) => {
					const before = await tabOf(tab, ctx);
					if (before === undefined) return null;
					await mayTake(before.machine, ctx);
					await store.remove({ session, tab }, ctx);
					await ended(before, ctx);
					return null;
				},
			};
		},
		{
			admit: ({ session }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				const given = givesTo(self, placeOf(session), caller);
				return self.derive([given], ([answers]) =>
					caller.kind === "person" && Object.hasOwn(answers, session) ? PRESENT : NOT_HERE,
				);
			},
		},
	);
}

/** Session `session` as the workspace it is, by the same id. */
export function placeOf(session: SessionId): WorkspaceId {
	return session as unknown as WorkspaceId;
}
