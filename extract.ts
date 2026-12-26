// Turns committed Durable transcript entries into the memory log's messages: user words, assistant replies and
// tool calls, tool results as echo, and a handoff as a note. Compaction entries are skipped: Roam's compactor writes
// a summary of messages this plugin already captured in full; keeping it would duplicate them in the tree.
//
// Uses the harness's own author/mention helpers so sender blocks and expanded mentions are not mistaken for what a
// person or agent said. One entry may yield more than one message (an assistant reply with text and tool calls).

import { inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import { capMessage, clipChars, flat, type MessageKind } from "./tree.ts";

export interface ExtractedMessage {
	readonly entry: number;
	readonly kind: MessageKind;
	readonly date: number;
	readonly text: string;
}

/** Extracts messages from `records` (already in ascending entry order), with `now` as a missing timestamp's fallback. */
export function extractMessages(records: readonly EntryRecord[], now: number): ExtractedMessage[] {
	const out: ExtractedMessage[] = [];
	const push = (entry: number, kind: MessageKind, date: number, text: string) => {
		const bounded = capMessage(text);
		if (bounded.trim() === "") return;
		out.push({ entry, kind, date, text: bounded });
	};
	for (const record of records) {
		// Roam's own compaction summary and system prompt entries are not new conversation material.
		if (record.kind === "pi.compaction" || record.kind === "pi.system") continue;
		if (record.kind === "pi.reset") {
			const message = record.model?.[0];
			if (message?.role === "user") {
				const text = userText(message.content);
				if (text.trim() !== "") push(record.id, "note", timestampOf(message.timestamp, now), `[handoff]\n${text}`);
			}
			continue;
		}
		for (const message of record.model ?? []) {
			if (message.role === "user") {
				const author = inputAuthor(record);
				const content =
					author !== undefined && typeof message.content !== "string"
						? saidParts(message.content, record)
						: message.content;
				const said = userText(content as UserMessage["content"] | ReturnType<typeof saidParts>);
				if (said.trim() === "") continue;
				const kind: MessageKind = author?.kind === "subagent" ? "work" : "user";
				const label = author === undefined ? "" : authorLabel(author);
				push(record.id, kind, timestampOf(message.timestamp, now), label === "" ? said : `${label}: ${said}`);
				continue;
			}
			if (message.role === "assistant") {
				const texts: string[] = [];
				const calls: string[] = [];
				for (const part of message.content) {
					if (part.type === "text") {
						if (part.text.trim() !== "") texts.push(part.text);
					} else if (part.type === "toolCall") {
						const args = safeArgs(part.arguments);
						calls.push(`${part.name}(${clipChars(flat(args), 600)})`);
					}
				}
				const date = timestampOf(message.timestamp, now);
				if (texts.length > 0) push(record.id, "talk", date, texts.join("\n"));
				if (calls.length > 0) push(record.id, "tool", date, calls.join("\n"));
				continue;
			}
			if (message.role === "toolResult") {
				const content = contentText(message.content);
				const text = content === "" ? `${message.toolName}: (empty result)` : `${message.toolName}: ${content}`;
				push(record.id, "echo", timestampOf(message.timestamp, now), text);
			}
		}
	}
	return out;
}

function timestampOf(timestamp: unknown, fallback: number): number {
	return typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : fallback;
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: unknown) => {
			if (typeof part !== "object" || part === null) return "";
			const typed = part as { type?: unknown; text?: unknown };
			if (typed.type === "text" && typeof typed.text === "string") return typed.text;
			if (typed.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: unknown) => {
			if (typeof part !== "object" || part === null) return "";
			const typed = part as { type?: unknown; text?: unknown };
			if (typed.type === "text" && typeof typed.text === "string") return typed.text;
			if (typed.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function authorLabel(author: ReturnType<typeof inputAuthor> & object): string {
	switch (author.kind) {
		case "person":
			return "";
		case "agent":
			return `[session agent ${author.name}]`;
		case "subagent":
			return `[subagent ${author.name}]`;
		case "conversation":
			return `[${author.main ? "main" : "subagent"} agent ${author.name}]`;
		case "plugin":
			return `[plugin ${author.name}]`;
	}
}

function safeArgs(args: unknown): string {
	if (args === undefined) return "{}";
	try {
		const text = JSON.stringify(args);
		return typeof text === "string" ? text : String(args);
	} catch {
		return String(args);
	}
}
