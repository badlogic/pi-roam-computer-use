// What a session's agents may do with a computer, for as long as they do it: Work on the machine, the computer use tools in
// effect at the session, and the switches of what the action does and shows. An action can take half a minute, and begins
// late where the driver has to be copied first. When one of these goes meanwhile it does not begin, or stops where it is.

import {
	type Context,
	type Ctx,
	callerKeyOf,
	forbidden,
	idOf,
	type NativeWatchable,
	type SessionId,
	ThingsList,
	type WorkspaceId,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Gives } from "@earendil-works/pi-roam/v1/server";
import { machineDenial } from "@earendil-works/pi-roam/v1/server/environments";
import { type COMPUTER_SWITCHES, ComputerToolsKind } from "./contract.ts";
import type { Command } from "./protocol.ts";

/** An action on a computer by the agents of a session. */
export type Action = { readonly session: SessionId; readonly machine: MachineId; readonly command: Command };

type Switch = (typeof COMPUTER_SWITCHES)[number];

/** How long an action goes on while it is worked out anew whether it may: a role changed somewhere. */
const UNSURE_MS = 500;

/** The switches `command` needs: its own, and that of what it shows besides. */
function switchesOf({ do: verb, see }: Command): readonly Switch[] {
	const own = verb === "permissions" ? "status" : verb;
	if (see === undefined) return [own];
	return [own, see === "screenshot" ? "screenshot" : "tree"];
}

/** Does `work` with a context that ends with the caller's, and as soon as the agents may not do `action` any more. */
export async function whileAllowed<T>(action: Action, ctx: Ctx, work: (context: Context) => Promise<T>): Promise<T> {
	const { context, cancel } = withCancel(ctx);
	const rights = await rightsOf(action, ctx);
	let doubt: ReturnType<typeof setTimeout> | undefined;
	const end = (why: string) => cancel(forbidden(`computer use: ${why}: it stopped where it was`));
	const look = async () => {
		const why = rights.missing();
		if (why === "unsure") doubt ??= setTimeout(() => end("whether this is allowed could not be told"), UNSURE_MS);
		else {
			clearTimeout(doubt);
			doubt = undefined;
			if (why !== undefined) end(why);
		}
	};
	try {
		const missing = rights.missing();
		if (missing !== undefined) throw forbidden(`computer use: ${missing}: nothing was done`);
		await rights.follow(look, context);
		return await work(context);
	} finally {
		clearTimeout(doubt);
		cancel();
		rights.release();
	}
}

/** What says whether `action` is allowed, held for as long as it takes. */
async function rightsOf({ session, machine, command }: Action, ctx: Ctx) {
	// A session is a workspace, by the same id.
	const workspace = session as unknown as WorkspaceId;
	const caller = { kind: "agent", session } as const;
	const { answers } = await ctx.get(Gives, { workspace, callerKey: callerKeyOf(caller) });
	const { list } = await ctx.get(ThingsList, { workspace, kind: ComputerToolsKind.name, from: "" });
	const listed = await list.watch(ctx);
	/** The tools in effect: the nearest that are not hidden. */
	const inEffect = () => {
		const row = list.value.rows.findLast(({ hidden }) => !hidden);
		return row && idOf(ComputerToolsKind, row);
	};
	const thing = inEffect();
	if (thing === undefined) throw forbidden("computer use: no computer use tools are given here");
	const tools = await ctx.get(ComputerToolsKind.contract, { workspace, thing });
	const missing = (): string | undefined => {
		if (inEffect() !== thing) return "other computer use tools apply here now";
		if (tools.state.value.kind === "loading") return "unsure";
		const off = withTicks(tools, "use")?.disabled.value;
		if (off === undefined) return "the computer use tools were taken away";
		const switched = switchesOf(command).find((name) => off.includes(name));
		if (switched !== undefined) return `${switched} is switched off here`;
		const answer = answers.value[machine];
		return machineDenial(machine, caller, answer?.implements === Machine.name ? answer : undefined)?.text;
	};
	return {
		missing,
		/** Calls `changed` at each change of any of it. */
		follow: async (changed: () => Promise<void>, context: Context): Promise<void> => {
			listed.start(changed);
			const { disabled } = withTicks(tools, "use")!;
			const watched: readonly Pick<NativeWatchable<unknown>, "watch">[] = [tools.state, disabled, answers];
			for (const source of watched) {
				const watch = await source.watch(context);
				watch.start(changed);
			}
			await changed();
		},
		release: () => {
			void listed.stop();
			tools.release();
		},
	};
}
