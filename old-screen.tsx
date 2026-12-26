// A screen someone made while it was a thing of a place: where it is now.

import { RowNote, useMessages } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";

export function OldScreen() {
	const { t } = useMessages(messages);
	return <RowNote>{t("oldScreen")}</RowNote>;
}
