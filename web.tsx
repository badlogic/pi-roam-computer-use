// The plugin on the page: the tools kind's page (its switches, and below them what each computer lets the plugin do), the
// remote desktop as a pane beside a session, and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, ComputerIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { ComputersPart } from "./computers-part.tsx";
import { COMPUTER_SWITCHES, ComputerToolsKind, OldScreenKind, OldScreenView } from "./contract.ts";
import { messages } from "./messages.ts";
import { OldScreen } from "./old-screen.tsx";
import type { TabId } from "./own.ts";
import { computerPlugin } from "./plugin.ts";
import { ScreenTabName, SessionScreen, screenRoute } from "./session-screen.tsx";
import { nameOfTab } from "./tab-names.ts";

/** The pane beside a session. */
const ScreenPane = plugin(computerPlugin.name).sidePart<TabId | undefined>("screen");

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	thingPage(self, OldScreenKind, {
		title: messages.message("screenTitle"),
		icon: ComputerIcon,
		views: [
			{
				id: OldScreenView,
				title: messages.message("screenView"),
				area: "main",
				component: OldScreen,
				read: [],
			},
		],
	});
	self.contribute(SessionParts, [
		sidePart({
			token: ScreenPane,
			title: messages.message("screenTitle"),
			icon: ComputerIcon,
			component: SessionScreen,
			route: screenRoute,
			// One each: several can be open, side by side where there is room.
			tabs: "each",
			tabTitle: nameOfTab,
			tabName: ScreenTabName,
			// Behind another tab it stops its video and is there again at once.
			keepMounted: true,
		}),
	]);
	switchesPage(self, ComputerToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsTitle"),
		icon: ComputerIcon,
		switches: COMPUTER_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			status: { label: messages.message("toolStatus"), line: messages.message("toolStatusLine") },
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
