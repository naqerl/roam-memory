// The memory plugin on the page: its tools kind's page (`switchesPage`: its switches in Settings) and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, MemoryIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { MEMORY_SWITCHES, MemoryToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, MemoryToolsKind, {
		makeRow: CheckRow,
		title: messages.message("kindTitle"),
		icon: MemoryIcon,
		switches: MEMORY_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			view: {
				label: messages.message("toolView"),
				line: messages.message("toolViewLine"),
			},
			zoom: {
				label: messages.message("toolZoom"),
				line: messages.message("toolZoomLine"),
			},
			date: {
				label: messages.message("toolDate"),
				line: messages.message("toolDateLine"),
			},
			refresh: {
				label: messages.message("toolRefresh"),
				line: messages.message("toolRefreshLine"),
			},
		},
	});
});
