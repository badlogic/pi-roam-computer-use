// The computer's screen in a pane beside a session: the screens the person may watch there, the nearest first, those of
// the project and of the Pi among them. Several: a choice above the picture. None: the computers, and a press on one makes
// its screen there and opens it.

import { idOf, type SessionId, ThingsList, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { HostedView, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { FirstScreen } from "./computer-choice.tsx";
import { type ScreenId, ScreenKind, ScreenView as ScreenViewId } from "./contract.ts";
import { messages } from "./messages.ts";

/** The pane. */
export function SessionScreen({ session }: SidePartProps<undefined>) {
	const { t } = useMessages(messages);
	const workspace = placeOf(session);
	const list = useHeld(ThingsList, { workspace, kind: ScreenKind.name, from: "" }, ["list"]);
	const [picked, setPicked] = useState<ScreenId>();
	if (list.kind !== "ready") return null;
	const screens = list.held.data.list.rows.flatMap((row) => {
		const thing = idOf(ScreenKind, row);
		return thing === undefined ? [] : [{ thing, name: row.name }];
	});
	const shown = screens.find(({ thing }) => thing === picked) ?? screens[0];
	if (shown === undefined) {
		return <FirstScreen onMade={(thing) => setPicked(thing as ScreenId)} workspace={workspace} />;
	}
	return (
		<div style={{ display: "flex", flexDirection: "column", flex: 1, height: "100%", minHeight: 0, minWidth: 0 }}>
			{screens.length > 1 ? (
				<select
					aria-label={t("screenTitle")}
					onChange={(event) => setPicked(event.target.value as ScreenId)}
					value={shown.thing}
				>
					{screens.map(({ thing, name }) => (
						<option key={thing} value={thing}>
							{name}
						</option>
					))}
				</select>
			) : null}
			<HostedView
				key={shown.thing}
				onPiece={() => {}}
				piece={[]}
				target={{ kind: "thing", workspace, thing: shown.thing }}
				view={ScreenViewId}
			/>
		</div>
	);
}

/** Session `session` as the workspace it is, by the same id. */
function placeOf(session: SessionId): WorkspaceId {
	return session as unknown as WorkspaceId;
}
