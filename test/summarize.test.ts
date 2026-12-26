// Scripted tests of the summarizer loop and its prompt: no live model is called. A fake completion returns queued
// messages and records the prompts it got; every request and reply is plain data.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	COMPACT_SYSTEM_PROMPT,
	type CompleteSummary,
	compactionTask,
	type SummaryReply,
	type SummaryRequest,
	summarize,
	tooLongPrompt,
} from "../summarize.ts";
import { bytes, NODE_BYTES, type NodeJob, SOURCE_CHARS } from "../tree.ts";

const signal = new AbortController().signal;

function request(source: string, patch: Partial<SummaryRequest> = {}): SummaryRequest {
	return { level: 1, start: 8, count: 8, source, context: "0+8|earlier line", ...patch };
}

function reply(text: string, patch: Partial<SummaryReply> = {}): SummaryReply {
	return { stopReason: "stop", content: [{ type: "text", text }], ...patch };
}

type Seen = { readonly system: string; readonly prompt: string; readonly signal: AbortSignal };

function scripted(replies: readonly SummaryReply[]): { complete: CompleteSummary; seen: Seen[] } {
	const seen: Seen[] = [];
	const queue = [...replies];
	const complete: CompleteSummary = async (input) => {
		seen.push(input);
		const next = queue.shift();
		if (next === undefined) throw new Error("scripted completion: no reply left");
		return next;
	};
	return { complete, seen };
}

it("accepts a short source as its own line without calling a model", async () => {
	const { complete, seen } = scripted([]);
	const line = await summarize(request("short source\nline two"), complete, signal);
	assert.equal(line, "short source line two");
	assert.equal(seen.length, 0);
});

it("sends the adapted OptChat prompt and strips an id+n| head", async () => {
	const source = "user: please check the build and report\n".repeat(30);
	assert.ok(bytes(source) > NODE_BYTES);
	const { complete, seen } = scripted([reply("  0+8| asked to check the build and report.  \n")]);
	const line = await summarize(request(source), complete, signal);
	assert.equal(line, "asked to check the build and report.");
	assert.equal(seen.length, 1);
	assert.equal(seen[0]!.system, COMPACT_SYSTEM_PROMPT);
	assert.match(seen[0]!.prompt, /<chat>\n0\+8\|earlier line\n<\/chat>/);
	assert.match(seen[0]!.prompt, /Compaction: compress messages 8 to 15/);
	assert.match(seen[0]!.prompt, new RegExp(`-{${NODE_BYTES}}`));
	assert.match(seen[0]!.prompt, /<input>\n/);
});

it("asks again when a line is too long and accepts the shorter one", async () => {
	const source = "a".repeat(800);
	const long = "b".repeat(700);
	const { complete, seen } = scripted([reply(long), reply("short enough")]);
	const line = await summarize(request(source), complete, signal);
	assert.equal(line, "short enough");
	assert.equal(seen.length, 2);
	assert.match(seen[1]!.prompt, /Too long: your line is 700 bytes, over the 512-byte limit/);
	assert.ok(seen[1]!.prompt.includes("| ← LIMIT"));
});

it("accepts a line up to ACCEPTED_BYTES when it is shorter than its source", async () => {
	const source = "a".repeat(900);
	const line600 = "b".repeat(600);
	const { complete, seen } = scripted([reply(line600)]);
	const line = await summarize(request(source), complete, signal);
	assert.equal(line, line600);
	assert.equal(seen.length, 1);
});

it("cuts attempts off at the token limit, tool calls and empty answers", async () => {
	const source = "a".repeat(800);
	const { complete, seen } = scripted([
		reply("x".repeat(300), { stopReason: "length" }),
		{ stopReason: "toolUse", content: [{ type: "toolCall" }] },
		reply("   "),
		reply("final line"),
	]);
	const line = await summarize(request(source), complete, signal);
	assert.equal(line, "final line");
	assert.equal(seen.length, 4);
});

it("falls back to the shortest tried line cut to NODE_BYTES when none passes", async () => {
	const source = "a".repeat(900);
	const { complete } = scripted([
		reply("x".repeat(700)),
		reply("y".repeat(680)),
		reply("y".repeat(680)),
		reply("y".repeat(680)),
		reply("y".repeat(680)),
	]);
	const line = await summarize(request(source), complete, signal);
	assert.ok(bytes(line) <= NODE_BYTES);
	assert.equal(line, "y".repeat(NODE_BYTES));
});

it("throws after five empty answers or a model error", async () => {
	const source = "a".repeat(800);
	const empty = scripted([reply(""), reply(""), reply(""), reply(""), reply("")]);
	await assert.rejects(summarize(request(source), empty.complete, signal), /no whole line in 5 tries/);
	assert.equal(empty.seen.length, 5);

	const failed = scripted([reply("", { stopReason: "error", errorMessage: "boom" })]);
	await assert.rejects(summarize(request(source), failed.complete, signal), /boom/);

	const aborted = scripted([reply("", { stopReason: "aborted" })]);
	await assert.rejects(summarize(request(source), aborted.complete, signal), /aborted/);
});

it("prompts a parent merge with the child lines and prior context", () => {
	const parent = compactionTask({ level: 2, start: 64, count: 64, source: "0+8|one\n8+8|two", context: "0+64|older" });
	assert.match(parent, /merge the 8 adjacent lines covering messages 64 to 127/);
	assert.match(parent, /<chat> holds the summaries of earlier messages before 64/);
	assert.equal(tooLongPrompt(600, "abc").includes("600 bytes"), true);
	assert.equal(tooLongPrompt(600, "abc").includes("abc| ← LIMIT"), true);
});

it("accepts a NodeJob shape through its request adapter", async () => {
	const job: NodeJob = {
		level: 1,
		idx: 0,
		start: 0,
		count: 8,
		source: "short enough",
		context: "",
	};
	const { complete } = scripted([]);
	assert.equal(await summarize(job, complete, signal), "short enough");
	assert.ok(job.source.length < SOURCE_CHARS);
});
