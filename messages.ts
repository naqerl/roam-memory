// The memory plugin's texts people see: its tools kind's title, note and switch labels in Settings.

import { memoryPlugin } from "./plugin.ts";

/** The memory plugin's texts, by key. */
export const messages = memoryPlugin.messages({
	en: {
		kindTitle: "Memory",
		toolsNote:
			"Agents get a persistent recursive summary of their conversation, and can inspect, zoom into and refresh it.",
		toolsHidden: "Disabled here: agents here and below get no memory tools.",
		toolView: "View memory",
		toolViewLine: "Read the ordered memory view: recursive summaries of older messages.",
		toolZoom: "Zoom into memory",
		toolZoomLine: "Open a summary line's parts, or one original message in full.",
		toolDate: "Date of a message",
		toolDateLine: "Read when an original message was said.",
		toolRefresh: "Refresh memory",
		toolRefreshLine: "Capture new messages and summarize older blocks now.",
	},
});
