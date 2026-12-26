// A session's screens for the people in it: which are open, where a page opens one, and closing one for everyone. The rule
// is the terminals': Use of the machine in the session opens, works and closes its screen, Read alone watches one that is
// open there. Agents get nothing of it. The screens themselves go over a socket of their own (`screens.ts`).

import {
	allow,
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
import { SessionScreens, screenPath } from "./own.ts";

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
			return {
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
				close: async ({ machine }, ctx) => {
					checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
					ctx.abortSignal?.throwIfAborted();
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
