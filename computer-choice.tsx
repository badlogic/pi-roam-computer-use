// The computers whose screen a person may open in a session, a button on each: those they may use, and those someone else
// shows there now. Each is asked anything only once it is chosen.

import { Button } from "@earendil-works/elanor-react";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { ErrorLine, RowHeading, RowList, RowNote, useMessages, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";

/** A computer to choose, and whether its screen is open in the session. */
export type Computer = { readonly machine: MachineId; readonly name: string; readonly isOpen: boolean };

/** `computers`, a button on each. */
export function ComputerChoice({
	computers,
	onPick,
	error,
}: {
	readonly computers: readonly Computer[];
	readonly onPick: (machine: MachineId) => void;
	readonly error: string | undefined;
}) {
	const { t } = useMessages(messages);
	return (
		<div data-screen-choice="">
			<RowHeading>{t("chooseMachine")}</RowHeading>
			{computers.length === 0 ? <RowNote>{t("noScreens")}</RowNote> : null}
			<RowList>
				{computers.map(({ machine, name, isOpen }) => (
					<ValueRow
						control={<Button onClick={() => onPick(machine)}>{t("choose")}</Button>}
						data={{ "data-screen-machine": machine }}
						key={machine}
						label={isOpen ? t("isOpen", name) : name}
					/>
				))}
			</RowList>
			<ErrorLine text={error} />
		</div>
	);
}
