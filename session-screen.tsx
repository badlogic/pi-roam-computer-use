// The remote desktop beside a session: a computer's screen, as a terminal is the session's too. Whoever may use a computer
// there opens and works its screen; whoever may only read sees one that is open. With one computer it is open at once; which
// one is in the address, so it comes back with the page.

import { Button } from "@earendil-works/elanor-react";
import { checkValue, idOf, type SessionId } from "@earendil-works/pi-roam/v1";
import { MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	NotAvailable,
	type RouteShape,
	RowNote,
	useAction,
	useHeld,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { ComputerChoice } from "./computer-choice.tsx";
import { messages } from "./messages.ts";
import { SessionScreens } from "./own.ts";
import { OpenScreen } from "./screen-view.tsx";

/** The pane's piece of the address: the machine shown, or none. */
export const screenRoute: RouteShape<MachineId | undefined> = {
	parse: ([machine, ...rest]) => {
		if (machine === undefined) return { value: undefined, inner: [] };
		// A segment of the address: checked before it is taken as an id.
		if (rest.length > 0 || checkValue(MachineId, machine) !== undefined) return undefined;
		return { value: machine as MachineId, inner: [] };
	},
	format: (machine) => (machine === undefined ? [] : [machine]),
};

/** How soon a screen that others show is looked for again after it was closed. */
const AGAIN_MS = 1000;

/** The pane; started over when what it needs could not be had and the person asks for it again. */
export function SessionScreen({ session, route }: SidePartProps<MachineId | undefined>) {
	const [turn, setTurn] = useState(0);
	return <Pane again={() => setTurn(turn + 1)} key={turn} route={route} session={session} />;
}

function Pane({
	session,
	route,
	again,
}: Pick<SidePartProps<MachineId | undefined>, "session" | "route"> & { readonly again: () => void }) {
	const { t } = useMessages(messages);
	const machines = useHeld(Machines, { workspace: session as never }, ["machines"]);
	const screens = useHeld(SessionScreens, { session }, ["open"]);
	const { run, overlap, error } = useAction(screens.kind === "ready" ? screens.held : undefined);
	const own = useSessionMachine(session);
	/** Closed here by the person, or for everyone: a single computer does not open by itself again. */
	const [isLeft, setLeft] = useState(false);
	/** Rises when a screen someone else showed was closed: shown again, it is there again. */
	const [turn, setTurn] = useState(0);
	if (screens.kind === "unavailable" || machines.kind === "unavailable") return <NotAvailable />;
	const failed = [screens, machines].find((hold) => hold.kind === "failed");
	if (failed !== undefined) {
		return (
			<div data-screen-failed="">
				<ErrorLine text={failed.error} />
				<Button onClick={again}>{t("again")}</Button>
			</div>
		);
	}
	if (screens.kind !== "ready" || machines.kind !== "ready") return <RowNote>{t("connecting")}</RowNote>;
	const { open } = screens.held.data;
	const rows = machines.held.data.machines.rows;
	const computers = rows
		.filter(({ machine, access }) => access === "use" || (access === "read" && open.includes(machine)))
		.map(({ machine, name }) => ({ machine, name, isOpen: open.includes(machine) }))
		// The one the session works on first.
		.sort((a, b) => Number(b.machine === own) - Number(a.machine === own));
	const [first, second] = computers;
	const machine = route.value ?? (isLeft || second !== undefined ? undefined : first?.machine);
	const shown = rows.find((row) => row.machine === machine);
	const leave = () => {
		setLeft(true);
		route.replace(undefined);
	};
	if (shown === undefined || shown.access === "none") {
		return <ComputerChoice computers={computers} error={error} onPick={(one) => route.go(one)} />;
	}
	const { plain } = screens.held;
	const mayUse = shown.access === "use";
	if (!mayUse && !open.includes(shown.machine)) return <RowNote>{t("notOpen")}</RowNote>;
	return (
		<OpenScreen
			attach={(ctx) => plain.attach({ machine: shown.machine }, ctx)}
			closeForAll={() => void run((ctx) => plain.close({ machine: shown.machine }, ctx))}
			// Another machine, or a right that is another now, is another screen: nothing of the last one stays.
			key={`${shown.machine} ${shown.access} ${turn}`}
			machine={shown.machine}
			mayUse={mayUse}
			onLeft={() => (mayUse ? leave() : void setTimeout(() => setTurn(turn + 1), AGAIN_MS))}
			overlap={overlap}
			other={computers.length > 1 ? leave : undefined}
			workspace={session as never}
		/>
	);
}

/** What is read of the session's agent. */
const LOCATION = ["location"] as const;

/** The machine session `session` works on, once it is known. */
function useSessionMachine(session: SessionId): MachineId | undefined {
	const agents = useThings(session, { kind: AgentKind });
	// Rows come nearest last: the session's own is linked right there.
	const nearest = agents.kind === "ready" ? agents.rows.at(-1) : undefined;
	const own = nearest?.from === null ? idOf(AgentKind, nearest) : undefined;
	const agent = useThing(AgentKind, session, own, LOCATION);
	return agent.kind === "ready" ? agent.held.data.location?.machine : undefined;
}
