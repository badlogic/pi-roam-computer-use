// The computer's screen in a pane beside a session: the screens the person may watch there, the nearest first, those of
// the project and of the Pi among them. Several: a choice above the picture.

import { idOf, type SessionId, ThingsList, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { RowNote, useHeld, useMessages, useThing } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { type ScreenId, ScreenKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { SCREEN_READ, ScreenView } from "./screen-view.tsx";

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
	if (shown === undefined) return <RowNote>{t("noScreens")}</RowNote>;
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
			<Screen key={shown.thing} thing={shown.thing} workspace={workspace} />
		</div>
	);
}

const NO_ROUTE = { value: undefined, inner: [], go: () => {}, replace: () => {} };

function Screen({ thing, workspace }: { readonly thing: ScreenId; readonly workspace: WorkspaceId }) {
	const { t } = useMessages(messages);
	const hold = useThing(ScreenKind, workspace, thing, SCREEN_READ);
	if (hold.kind === "loading") return null;
	if (hold.kind !== "ready") return <RowNote>{t("notAllowed")}</RowNote>;
	return <ScreenView held={hold.held} route={NO_ROUTE} thing={thing} workspace={workspace} />;
}

/** Session `session` as the workspace it is, by the same id. */
function placeOf(session: SessionId): WorkspaceId {
	return session as unknown as WorkspaceId;
}
