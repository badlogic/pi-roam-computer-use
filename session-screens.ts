// A session's screens for the people in it: what its tabs show, which screens are open, which
// computers can be shown at all, and where a page opens one. The rule
// is the terminals': Use of the machine in the session opens, works and closes its screen, Read alone watches one that is
// open there. Agents get nothing of it. The screens themselves go over a socket of their own (`screens.ts`).

import {
	allow,
	type Ctx,
	callerKeyOf,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	type SessionId,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Gives, givesTo, Things } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	machineAccess,
	machineAnswer,
	machineDenial,
} from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { type DriversNow, reachFor } from "./computers.ts";
import { messages } from "./messages.ts";
import type { OpenScreens } from "./open-screens.ts";
import { SessionScreens, screenPath } from "./own.ts";
import { TabsStore } from "./tabs-store.ts";

/** How long a computer may take to say what it is, for a list someone waits for. */
const LOOK_MS = 4000;

const PRESENT = allow({});
const NOT_HERE = deny("computer use: people present in this session only");

/** Serves `SessionScreens` on `host`. */
export function serveSessionScreens(host: FacetHost<PiRoamPrincipal>, screens: OpenScreens, drivers: DriversNow): void {
	host.serve(
		SessionScreens,
		({ session }, principal, _admitted, self) => {
			const workspace = placeOf(session);
			const caller = callerOfPrincipal(principal);
			const things = self.get(Things, {});
			const signIns = self.get(SignIns, {});
			const store = self.get(TabsStore, {});
			const keep = self.registry(MachineConnections);
			const needUse = async (machine: MachineId, ctx: Ctx) => {
				checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
				ctx.abortSignal?.throwIfAborted();
			};
			/** What `machine` runs: as known, else looked at for a moment. */
			const systemOf = async (machine: MachineId, ctx: Ctx) => {
				const known = await store.system({ machine }, ctx);
				if (known !== null && known !== "none") return known;
				const { context, cancel } = withCancel(ctx);
				const timer = setTimeout(() => cancel(new Error("no answer")), LOOK_MS);
				try {
					const { host } = await reachFor({ things, keep: keep.value }, workspace, machine, caller, context);
					const found = await drivers().find(host, context);
					const system = found.kind === "found" ? found.system.name : "none";
					// One without a driver may be another after an update: that is looked at each time.
					if (system !== "none") await store.remember({ machine, system }, ctx);
					return system;
				} catch {
					// Off, or slower than anyone waits: it is asked again the next time.
					ctx.abortSignal?.throwIfAborted();
					return null;
				} finally {
					clearTimeout(timer);
				}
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
				computers: async (_args, ctx) => {
					const { answers } = await ctx.get(Gives, { workspace, callerKey: callerKeyOf(caller) });
					const given = Object.entries(answers.value).filter(([, answer]) => answer.implements === Machine.name);
					const usable = given.filter(([, answer]) => machineAccess(caller, answer) === "use");
					return Promise.all(
						usable.map(async ([id]) => {
							const machine = id as MachineId;
							return { machine, system: await systemOf(machine, ctx) };
						}),
					);
				},
				show: async (tab, ctx) => {
					await needUse(tab.machine, ctx);
					await store.show({ session, desktop: tab }, ctx);
					return null;
				},
				close: async ({ machine }, ctx) => {
					await needUse(machine, ctx);
					screens.close(session, machine);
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
