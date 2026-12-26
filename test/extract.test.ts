// Pure tests of transcript extraction: compaction and system entries are skipped, a handoff becomes a note, user
// and subagent inputs keep their kinds and author labels, assistant text/tool calls split into rows and tool results
// are echoes.

import assert from "node:assert/strict";
import { it } from "node:test";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { extractMessages } from "../extract.ts";

function record(id: number, kind: string, model: unknown, data: unknown = {}): EntryRecord {
	return { id, kind, data, model, at: id } as unknown as EntryRecord;
}

it("extracts messages from transcript entries and skips compaction and system entries", () => {
	const now = 9_999_999;
	const records = [
		record(1, "pi.user", [{ role: "user", content: [{ type: "text", text: "Hello memory" }], timestamp: 1001 }]),
		record(2, "pi.compaction", [{ role: "user", content: "COMPACT SUMMARY", timestamp: 1002 }]),
		record(3, "pi.reset", [{ role: "user", content: [{ type: "text", text: "Handoff text" }], timestamp: 1003 }]),
		record(4, "pi.system", [{ role: "user", content: "system prompt", timestamp: 1004 }]),
		record(5, "pi.assistant", [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Answer text" },
					{ type: "thinking", thinking: "hidden thought" },
					{ type: "toolCall", name: "codemode", arguments: { code: "return 1" } },
				],
				timestamp: 1005,
			},
		]),
		record(6, "pi.tool", [
			{
				role: "toolResult",
				toolName: "codemode",
				content: [{ type: "text", text: "1" }],
				timestamp: 1006,
			},
		]),
		record(7, "pi.assistant", [
			{ role: "assistant", content: [{ type: "thinking", thinking: "only thought" }], timestamp: 1007 },
		]),
	];
	const extracted = extractMessages(records, now);
	assert.deepEqual(extracted, [
		{ entry: 1, kind: "user", date: 1001, text: "Hello memory" },
		{ entry: 3, kind: "note", date: 1003, text: "[handoff]\nHandoff text" },
		{ entry: 5, kind: "talk", date: 1005, text: "Answer text" },
		{ entry: 5, kind: "tool", date: 1005, text: 'codemode({"code":"return 1"})' },
		{ entry: 6, kind: "echo", date: 1006, text: "codemode: 1" },
	]);
});

it("labels subagent reports as work and strips the sender block", () => {
	const author = { kind: "subagent", conversation: "7", name: "Scout", outcome: "answered" };
	const records = [
		record(
			1,
			INPUT_ENTRY,
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "<sender>Scout</sender>" },
						{ type: "text", text: "Found the answer." },
					],
					timestamp: 2001,
				},
			],
			{ author },
		),
		record(
			2,
			INPUT_ENTRY,
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "<sender>Owner</sender>" },
						{ type: "text", text: "A person's words" },
					],
					timestamp: 2002,
				},
			],
			{ author: { kind: "person", person: "p1", name: "Owner" } },
		),
	];
	const extracted = extractMessages(records, 0);
	assert.deepEqual(extracted, [
		{ entry: 1, kind: "work", date: 2001, text: "[subagent Scout]: Found the answer." },
		{ entry: 2, kind: "user", date: 2002, text: "A person's words" },
	]);
});

it("falls back to now for missing timestamps, clips tool arguments, and drops empty text", () => {
	const records = [
		record(1, "pi.user", [{ role: "user", content: "   " }]),
		record(2, "pi.assistant", [
			{
				role: "assistant",
				content: [{ type: "toolCall", name: "bash", arguments: { command: "x".repeat(2000) } }],
			},
		]),
		record(3, "pi.tool", [{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "" }] }]),
	];
	const extracted = extractMessages(records, 4242);
	assert.equal(extracted.length, 2);
	assert.equal(extracted[0]!.kind, "tool");
	assert.equal(extracted[0]!.date, 4242);
	assert.ok(extracted[0]!.text.length < 700);
	assert.match(extracted[0]!.text, /…\[\+\d+ chars\]/);
	assert.equal(extracted[1]!.kind, "echo");
	assert.equal(extracted[1]!.text, "bash: (empty result)");
});
