// The objects that reach a computer for a caller, each asking the machine rule at every call: an agent needs Work on the
// machine, a person Use, read where they are now. What an agent does also ends when a right goes (`agent-rights.ts`).

import { join } from "node:path";
import {
	allow,
	type Caller,
	type Context,
	callerKeyOf,
	contribute,
	deny,
	type FacetHost,
	invalid,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Gives, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	type MachineHost,
	type MachineKeep,
	machineAccess,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { whileAllowed } from "./agent-rights.ts";
import { ComputerToolsKind } from "./contract.ts";
import pins from "./driver.json" with { type: "json" };
import { DriverFiles } from "./driver-file.ts";
import { againWhenLost, refusal } from "./driver-process.ts";
import { Drivers } from "./drivers.ts";
import { messages } from "./messages.ts";
import { AgentComputers, ComputerChecks } from "./own.ts";
import { computerPlugin } from "./plugin.ts";
import type { DriverStatus } from "./protocol.ts";

const NOT_AGENTS = deny("computer use: a session's own agents only");
const NO_TOOLS = deny("computer use: no computer use tools are given here", messages.message("toolsHidden"));
const NOT_A_PERSON = deny("computer use: people only");
const ADMITTED = allow({});

/** A machine a caller may use now, and its name. */
type Computer = { readonly host: MachineHost; readonly name: string };

/**
 * Machine `machine` for `caller` in `workspace`: refused unless the machine rule lets them use it now. With `sees` Read is
 * enough: they only see its screen, and whoever calls this made sure that someone shows it there.
 */
export async function reachFor(
	{ things, keep }: { readonly things: Reference<typeof Things>; readonly keep: MachineKeep },
	workspace: WorkspaceId,
	machine: MachineId,
	caller: Caller,
	context: Context,
	sees = false,
): Promise<Computer> {
	const answer = await things.answerOf({ workspace, thing: machine, callerKey: callerKeyOf(caller) }, context);
	const given = answer !== null && answer.implements === Machine.name ? answer : undefined;
	if (!sees || machineAccess(caller, given) === "none") checkMachine(machine, caller, given);
	// The rule let the caller in, so there is an answer (the server itself never calls).
	const name = given?.name ?? machine;
	const host = await reachMachine(things, keep, workspace, machine, context).catch((error: unknown) => {
		context.abortSignal?.throwIfAborted();
		throw unreachable(name, `: ${String(error)}`);
	});
	if (host === undefined) throw unreachable(name, "");
	return { host, name };
}

function unreachable(name: string, why: string) {
	return invalid("args", `computer use: ${name} can't be reached${why}`, {
		message: messages.message("unreachable", name),
	});
}

/** The drivers while the plugin is loaded. */
export type DriversNow = () => Drivers;

/** Makes the server's drivers, for as long as the plugin is loaded. */
export function openDrivers(host: FacetHost<PiRoamPrincipal>): DriversNow {
	let drivers: Drivers | undefined;
	contribute(host, computerPlugin.id("drivers"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.open(
			async () => {
				drivers = new Drivers(new DriverFiles(join(runtime.value.dataDir, computerPlugin.name), pins));
				return drivers;
			},
			async (opened) => opened.close(),
		);
	});
	return () => {
		if (drivers === undefined) {
			throw invalid("args", "computer use: the plugin is starting: try again", {
				message: messages.message("restarts"),
			});
		}
		return drivers;
	};
}

/** Serves the agents' object on `host`. */
export function serveAgents(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	host.serve(
		AgentComputers,
		({ session }, _principal, _admitted, self) => {
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const caller = { kind: "agent", session } as const;
			return {
				run: async ({ machine, command }, ctx) => {
					const action = { session, machine, command };
					return whileAllowed(action, ctx, async (context) => {
						const work = async () => {
							// Asked anew each time: whether they may, and the machine's connection.
							const at = await reachFor(
								{ things, keep: keep.value },
								placeOf(session),
								machine,
								caller,
								context,
							);
							const driver = await drivers().driver(at.host, at.name, context);
							const { fields, picture } = await driver.ask(command, context);
							const more = command.do === "status" ? await local(drivers(), at.host, context) : {};
							return { answer: JSON.stringify({ ...fields, ...more }), ...(picture && { picture }) };
						};
						try {
							return await againWhenLost(command.do, context, work);
						} catch (error) {
							context.abortSignal?.throwIfAborted();
							throw refusal(error);
						}
					});
				},
			};
		},
		{
			admit: ({ session }, principal, self) => {
				const given = self.get(Gives, {
					workspace: placeOf(session),
					callerKey: callerKeyOf(callerOfPrincipal(principal)),
				});
				return self.derive([given.answers], ([answers]) => {
					if (principal.kind !== "worker" || principal.session !== session) return NOT_AGENTS;
					const tools = Object.values(answers).some(
						({ kind, ticks }) => kind === ComputerToolsKind.name && ticks.includes("use"),
					);
					return tools ? ADMITTED : NO_TOOLS;
				});
			},
		},
	);
}

/** Serves the permissions' object of a place on `host`. */
export function serveChecks(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	host.serve(
		ComputerChecks,
		({ workspace }, principal, _admitted, self) => {
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const caller = callerOfPrincipal(principal);
			const reached = (machine: MachineId, context: Context) =>
				reachFor({ things, keep: keep.value }, workspace, machine, caller, context);
			return {
				check: async ({ machine }, ctx) => {
					const at = await reached(machine, ctx);
					try {
						return shown(
							await drivers().permissions(at.host, at.name, ctx),
							await local(drivers(), at.host, ctx),
						);
					} catch (error) {
						ctx.abortSignal?.throwIfAborted();
						throw refusal(error);
					}
				},
				request: async ({ machine }, ctx) => {
					const at = await reached(machine, ctx);
					try {
						const driver = await drivers().driver(at.host, at.name, ctx);
						const { fields } = await driver.ask({ do: "permissions", settings: true }, ctx);
						return shown(fields as unknown as DriverStatus, await local(drivers(), at.host, ctx));
					} catch (error) {
						ctx.abortSignal?.throwIfAborted();
						throw refusal(error);
					}
				},
			};
		},
		{
			// Whoever is present may ask; each call asks for Use on its machine.
			admit: ({ workspace }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				const given = self.get(Gives, { workspace, callerKey: callerKeyOf(caller) });
				return self.derive([given.answers], () => (caller.kind === "person" ? ADMITTED : NOT_A_PERSON));
			},
		},
	);
}

/** A developer's own driver, said wherever a status is read. */
async function local(drivers: Drivers, host: MachineHost, context: Context): Promise<{ localDriver?: string }> {
	const found = await drivers.find(host, context);
	const localDriver = found.kind === "found" ? await drivers.local(found.system) : undefined;
	return localDriver === undefined ? {} : { localDriver };
}

function shown(status: DriverStatus, more: { localDriver?: string }) {
	const { system, osVersion, locked, permissions, problem } = status;
	const holder = status.holder?.name ?? "";
	return { system, osVersion, locked, permissions: [...permissions], holder, ...(problem && { problem }), ...more };
}

/** Session `session` as the workspace it is, by the same id. */
function placeOf(session: SessionId): WorkspaceId {
	return session as unknown as WorkspaceId;
}
