// The plugin on the page: the tools kind's page (its switches, and below them what each computer lets the plugin do), a
// computer's screen as a view of its own and as a pane beside a session, and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, ComputerIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { ScreenMake } from "./computer-choice.tsx";
import { ComputersPart } from "./computers-part.tsx";
import { COMPUTER_SWITCHES, ComputerToolsKind, ScreenKind, ScreenView as ScreenViewId } from "./contract.ts";
import { messages } from "./messages.ts";
import { computerPlugin } from "./plugin.ts";
import { SCREEN_READ, ScreenView } from "./screen-view.tsx";
import { SessionScreen } from "./session-screen.tsx";

/** The pane beside a session. */
const ScreenPane = plugin(computerPlugin.name).sidePart<undefined>("screen");

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	thingPage(self, ScreenKind, {
		title: messages.message("screenTitle"),
		icon: ComputerIcon,
		make: { component: ScreenMake },
		views: [
			{
				id: ScreenViewId,
				title: messages.message("screenView"),
				area: "main",
				component: ScreenView,
				read: SCREEN_READ,
			},
		],
	});
	self.contribute(SessionParts, [
		sidePart({
			token: ScreenPane,
			title: messages.message("screenTitle"),
			icon: ComputerIcon,
			component: SessionScreen,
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
