// The computers whose screen a person may open in a session, a button on each. Each is asked anything only once it is chosen.

import { Button } from "@earendil-works/elanor-react";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { RowHeading, RowList, RowNote, useMessages, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";

/** `computers`, a button on each. */
export function ComputerChoice({
	computers,
	onPick,
}: {
	readonly computers: readonly { readonly machine: MachineId; readonly name: string }[];
	readonly onPick: (machine: MachineId) => void;
}) {
	const { t } = useMessages(messages);
	return (
		<div data-screen-choice="">
			{computers.length === 0 ? <RowNote>{t("noScreens")}</RowNote> : <RowHeading>{t("chooseMachine")}</RowHeading>}
			<RowList>
				{computers.map(({ machine, name }) => (
					<ValueRow
						control={<Button onClick={() => onPick(machine)}>{t("choose")}</Button>}
						data={{ "data-screen-machine": machine }}
						key={machine}
						label={name}
					/>
				))}
			</RowList>
		</div>
	);
}
