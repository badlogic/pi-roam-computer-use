// The computers a person may use at a place, to choose one from: where a screen is made, in a session's pane that has none
// yet, and where a screen shows another one. Each is asked anything only once it is chosen.

import { Button } from "@earendil-works/elanor-react";
import { mayMake, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import {
	ChoiceRow,
	ComputerIcon,
	ErrorLine,
	type MakeProps,
	RowHeading,
	RowList,
	RowNote,
	useAction,
	useHeld,
	useMakeIn,
	useMakeState,
	useMessages,
	usePeople,
	useWorkspace,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import { type ScreenInput, ScreenKind } from "./contract.ts";
import { messages } from "./messages.ts";

/** A computer to choose: its machine and name. */
export type Computer = { readonly machine: MachineId; readonly name: string };

/** The computers the person may use at `workspace`; none while they load. */
function useComputers(workspace: WorkspaceId): readonly Computer[] | undefined {
	const machines = useHeld(Machines, { workspace }, ["machines"]);
	const rows = machines.kind === "ready" ? machines.held.data.machines.rows : undefined;
	return useMemo(() => rows?.filter(({ access }) => access === "use"), [rows]);
}

/** The computers at `workspace`, a button on each. */
export function ComputerChoice({
	workspace,
	onPick,
	pending,
	error,
}: {
	readonly workspace: WorkspaceId;
	readonly onPick: (computer: Computer) => void;
	readonly pending: boolean;
	readonly error: string | undefined;
}) {
	const { t } = useMessages(messages);
	const computers = useComputers(workspace);
	if (computers === undefined) return null;
	return (
		<div data-screen-choice="">
			<RowHeading>{t("chooseMachine")}</RowHeading>
			<RowNote>{computers.length === 0 ? t("noComputers") : t("chooseNote")}</RowNote>
			<RowList>
				{computers.map(({ machine, name }) => (
					<ValueRow
						control={
							<Button disabled={pending} onClick={() => onPick({ machine, name })}>
								{t("choose")}
							</Button>
						}
						data={{ "data-screen-machine": machine }}
						key={machine}
						label={name}
					/>
				))}
			</RowList>
			<ErrorLine text={error} />
		</div>
	);
}

/** What the pane reads of its session: what the person may make there. */
const MAKES = ["makes"] as const;

/** The first screen of `workspace`: a press on a computer makes it and `onMade` opens it; or who can, for anyone else. */
export function FirstScreen({
	workspace,
	onMade,
}: {
	readonly workspace: WorkspaceId;
	readonly onMade: (thing: ThingId) => void;
}) {
	const place = useWorkspace(workspace, MAKES);
	const makeIn = useMakeIn();
	const { run, pending, error } = useAction();
	if (place.kind !== "ready") return null;
	if (!mayMake(place.held.data.makes, ScreenKind)) return <WhoCan workspace={workspace} />;
	const pick = async ({ machine, name }: Computer) => {
		const made = await run((ctx) => makeIn(workspace, ScreenKind, { name, input: { machine } }, ctx));
		if (made.kind === "done") onMade(made.value.thing);
	};
	return <ComputerChoice error={error} onPick={(one) => void pick(one)} pending={pending} workspace={workspace} />;
}

/** The people who can add a screen at `workspace`, by name. */
function WhoCan({ workspace }: { readonly workspace: WorkspaceId }) {
	const { t } = useMessages(messages);
	const people = usePeople(workspace);
	if (people.kind === "loading") return null;
	const rows = people.kind === "ready" ? people.rows : [];
	const names = rows.flatMap(({ party, name, role }) =>
		party.kind === "person" && role === "admin" && name !== "" ? [name] : [],
	);
	return (
		<div data-screen-who="">
			<RowNote>{names.length === 0 ? t("noScreens") : t("whoCan", names.join(", "))}</RowNote>
		</div>
	);
}

/** The make form: which computer the new screen shows; named as it is. The only one is chosen already. */
export function ScreenMake({ workspace, prefill, blocked, onState }: MakeProps<ScreenInput>) {
	const { t } = useMessages(messages);
	const computers = useComputers(workspace);
	const [picked, setPicked] = useState(prefill?.machine);
	const only = computers?.length === 1 ? computers[0] : undefined;
	const chosen = computers?.find(({ machine }) => machine === picked) ?? only;
	useMakeState(onState, () => {
		if (computers === undefined) return { kind: "waiting" };
		if (chosen === undefined) return { kind: "missing", line: t("chooseMachine") };
		return { kind: "ready", input: { machine: chosen.machine }, name: chosen.name };
	}, [computers, chosen, t]);
	if (computers === undefined) return null;
	return (
		<div data-screen-make="">
			<RowNote>{computers.length === 0 ? t("noComputers") : t("chooseNote")}</RowNote>
			<RowList>
				{computers.map(({ machine, name }) => (
					<ChoiceRow
						Icon={ComputerIcon}
						current={machine === chosen?.machine}
						data={{ "data-screen-machine": machine }}
						disabled={blocked}
						key={machine}
						name={name}
						onChoose={() => setPicked(machine)}
					/>
				))}
			</RowList>
		</div>
	);
}
