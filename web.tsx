// The plugin on the page: the tools kind's page (its switches, and below them what each computer lets the plugin do), and
// its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, ComputerIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { ComputersPart } from "./computers-part.tsx";
import { COMPUTER_SWITCHES, ComputerToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, ComputerToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsTitle"),
		icon: ComputerIcon,
		switches: COMPUTER_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			status: { label: messages.message("toolStatus") },
			apps: { label: messages.message("toolApps") },
			tree: { label: messages.message("toolTree") },
			screenshot: { label: messages.message("toolScreenshot") },
			press: { label: messages.message("toolPress") },
			type: { label: messages.message("toolType") },
			key: { label: messages.message("toolKey") },
			click: { label: messages.message("toolClick"), line: messages.message("toolClickLine") },
			scroll: { label: messages.message("toolScroll") },
			close_menu: { label: messages.message("toolCloseMenu") },
		},
		more: ({ workspace }) => <ComputersPart workspace={workspace} />,
	});
});
