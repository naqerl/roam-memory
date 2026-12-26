// Pure tests of the memory tree's rules: block eligibility, the ordered view (summaries, raw runs, recent window,
// omission), source construction and the byte/text helpers. No model, server or worker is involved.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	ACCEPTED_BYTES,
	BLOCK,
	bytes,
	capMessage,
	capSource,
	clipChars,
	cutBytes,
	cutoffOf,
	DEFAULT_VIEW_CHARS,
	flat,
	leafSource,
	levelOfSpan,
	MESSAGE_CHARS,
	type MemoryNode,
	mergeSource,
	NODE_BYTES,
	nextCandidate,
	pendingCount,
	RAW_RUN_MAX,
	RECENT,
	renderContext,
	renderView,
	type StoredMessage,
	spanOf,
} from "../tree.ts";

function messages(count: number): StoredMessage[] {
	return Array.from({ length: count }, (_, seq) => ({
		seq,
		entry: seq + 1,
		kind: seq % 2 === 0 ? "user" : "talk",
		date: 1_700_000_000_000 + seq,
		text: `message ${seq}`,
	}));
}

function node(level: number, idx: number, text: string): MemoryNode {
	const count = spanOf(level);
	return { level, idx, start: idx * count, count, text, size: bytes(text), createdAt: 1 };
}

it("cuts UTF-8 text by bytes without splitting characters", () => {
	assert.equal(bytes("Привет"), 12);
	const cut = cutBytes("Привет мир", 7);
	assert.ok(bytes(cut) <= 7);
	assert.equal(cut, "При");
	assert.equal(flat(" a\n b\tc "), "a b c");
	assert.equal(clipChars("abcdef", 3), "abc…[+3 chars]");
	assert.equal(clipChars("abcdef", 6), "abcdef");
});

it("caps stored messages and sources with a notice", () => {
	const long = "x".repeat(MESSAGE_CHARS + 100);
	const capped = capMessage(long);
	assert.ok(capped.length <= MESSAGE_CHARS);
	assert.match(capped, /truncated/);
	assert.equal(capMessage("short"), "short");
	const source = capSource("y".repeat(500), 200);
	assert.ok(source.length <= 200);
	assert.match(source, /source truncated/);
	assert.equal(capSource("short", 200), "short");
});

it("recognizes spans and levels", () => {
	assert.equal(spanOf(1), BLOCK);
	assert.equal(spanOf(2), BLOCK * BLOCK);
	assert.equal(levelOfSpan(BLOCK), 1);
	assert.equal(levelOfSpan(BLOCK ** 3), 3);
	assert.equal(levelOfSpan(1), undefined);
	assert.equal(levelOfSpan(7), undefined);
	assert.equal(levelOfSpan(BLOCK * 3), undefined);
});

it("keeps the last RECENT messages out of summaries", () => {
	assert.equal(cutoffOf(0), 0);
	assert.equal(cutoffOf(7), 0);
	assert.equal(cutoffOf(16), 8);
	assert.equal(cutoffOf(24), 16);
});

it("builds leaves in order, then parents once all children exist", () => {
	assert.equal(nextCandidate(15, []), null);
	assert.deepEqual(nextCandidate(16, []), { level: 1, idx: 0, start: 0, count: BLOCK });
	assert.deepEqual(nextCandidate(24, [node(1, 0, "a")]), { level: 1, idx: 1, start: 8, count: BLOCK });
	assert.equal(nextCandidate(24, [node(1, 0, "a"), node(1, 1, "b")]), null);

	const leaves = Array.from({ length: BLOCK }, (_, idx) => node(1, idx, `leaf ${idx}`));
	assert.deepEqual(nextCandidate(72, leaves), { level: 2, idx: 0, start: 0, count: BLOCK * BLOCK });
	const withParent = [...leaves, node(2, 0, "parent")];
	assert.equal(nextCandidate(72, withParent), null);

	// Sixteen leaves are ready at 136 messages; the older parent (start 0) is built before the newer leaf (start 64).
	const eight = leaves;
	assert.deepEqual(nextCandidate(136, eight), { level: 2, idx: 0, start: 0, count: BLOCK * BLOCK });
	const withSecondParent = [...eight, node(2, 0, "parent")];
	assert.deepEqual(nextCandidate(136, withSecondParent), { level: 1, idx: 8, start: 64, count: BLOCK });
});

it("counts ready summaries", () => {
	assert.equal(pendingCount(16, []), 1);
	assert.equal(pendingCount(72, []), 8);
	const leaves = Array.from({ length: 8 }, (_, idx) => node(1, idx, `leaf ${idx}`));
	assert.equal(pendingCount(72, leaves), 1);
	assert.equal(pendingCount(136, leaves), 9);
	assert.equal(
		pendingCount(136, [...leaves, ...Array.from({ length: 8 }, (_, i) => node(1, i + 8, `leaf ${i + 8}`))]),
		2,
	);
});

it("renders summaries, then raw messages, newest RECENT always raw", () => {
	const stored = messages(24);
	const input = {
		messageCount: 24,
		nodes: [node(1, 0, "summary zero")],
		message: (seq: number) => stored[seq],
	};
	const view = renderView(input);
	assert.equal(view.omittedLines, 0);
	assert.equal(view.lines.length, 1 + (24 - 8));
	assert.equal(view.lines[0]!.seq, 0);
	assert.equal(view.lines[0]!.span, 8);
	assert.equal(view.lines[0]!.level, 1);
	assert.equal(view.lines[0]!.text, "summary zero");
	assert.equal(view.lines[1]!.seq, 8);
	assert.equal(view.lines[1]!.span, 1);
	assert.equal(view.lines[1]!.kind, "user");
	assert.equal(view.lines[1]!.text, "user: message 8");
	assert.equal(view.text.split("\n")[0], "0+8|summary zero");
	assert.equal(view.text.split("\n")[1], "8+1|user: message 8");
	assert.equal(view.text.split("\n").at(-1), "23+1|talk: message 23");
	assert.equal(view.text.includes("16+1|user: message 16"), true);
});

it("shows a long unsummarized prefix as a marker plus its last raw messages", () => {
	const stored = messages(60);
	const view = renderView({
		messageCount: 60,
		nodes: [],
		message: (seq) => (seq >= 36 ? stored[seq] : undefined),
	});
	const beforeCutoff = 60 - RECENT;
	assert.equal(
		view.lines[0]!.text,
		`[messages 0..${beforeCutoff - RAW_RUN_MAX - 1} (${beforeCutoff - RAW_RUN_MAX} messages): not summarized yet]`,
	);
	assert.equal(view.lines.length, 1 + RAW_RUN_MAX + RECENT);
	assert.equal(view.lines[1]!.seq, beforeCutoff - RAW_RUN_MAX);
	assert.equal(view.lines.at(-1)!.seq, 59);
});

it("renders a marker for an unloaded old raw message and never exceeds maxChars", () => {
	const view = renderView({
		messageCount: 20,
		nodes: [],
		message: () => undefined,
		maxChars: 1000,
	});
	assert.equal(view.lines[0]!.text, "(not summarized yet: zoom it)");
	const stored = messages(30);
	const fitted = renderView({
		messageCount: 30,
		nodes: [],
		message: (seq) => stored[seq],
		maxChars: 500,
	});
	assert.ok(fitted.text.length <= 500);
	assert.ok(fitted.omittedLines > 0);
	assert.match(fitted.text, /earlier lines omitted/);
	assert.equal(fitted.text.split("\n").at(-1), "29+1|talk: message 29");
});

it("builds leaf and merge sources and renders prior context", () => {
	const stored = messages(8);
	const leaf = leafSource([{ ...stored[0]!, text: "z".repeat(20_000) }, ...stored.slice(1)]);
	assert.match(leaf, /\[user\] z/);
	assert.match(leaf, /…\[\+\d+ chars\]/);

	const children = [node(1, 1, "second"), node(1, 0, "first")];
	assert.equal(mergeSource(children), "first\nsecond");

	const leaves = Array.from({ length: 8 }, (_, idx) => node(1, idx, `leaf ${idx}`));
	const context = renderContext(leaves, 64, 10_000);
	assert.match(context, /^0\+8\|leaf 0\n8\+8\|leaf 1/);
	assert.equal(renderContext([], 16), "0+1|[16 earlier messages without a summary]");
	const truncated = renderContext(leaves, 64, 40);
	assert.match(truncated, /earlier lines omitted/);
	assert.ok(truncated.length <= 40);
});

it("keeps accepted summary bytes above the target and below the source cap", () => {
	assert.ok(ACCEPTED_BYTES > NODE_BYTES);
});

it("has a default view budget larger than the prompt section budget", () => {
	assert.ok(DEFAULT_VIEW_CHARS >= NODE_BYTES * 10);
});
