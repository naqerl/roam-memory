// End-to-end tests of the memory plugin through a real server, session worker and harness on a faux model
// (`testHarness`; no live model): memory tools, the prompt section, persistence across a worker restart, the
// after-run summary task, and on-demand `refresh` after a summarizer failure.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import {
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TOOLS = "naqerl__memory__tools";

type ViewLine = {
	readonly seq: number;
	readonly span: number;
	readonly level: number;
	readonly kind?: string;
	readonly date?: number;
	readonly entry?: number;
	readonly text: string;
};
type ViewAnswer = {
	readonly text: string;
	readonly lines: ViewLine[];
	readonly messageCount: number;
	readonly pendingNodes: number;
	readonly omittedLines: number;
	readonly lastEntryId: number;
	readonly updatedAt: number;
	readonly lastError: string;
};
type ZoomAnswer = {
	readonly seq: number;
	readonly span: number;
	readonly level: number;
	readonly kind?: string;
	readonly date?: number;
	readonly entry?: number;
	readonly offset: number;
	readonly totalChars: number;
	readonly text: string;
	readonly children: ViewLine[];
};
type DateAnswer = {
	readonly seq: number;
	readonly date: number;
	readonly iso: string;
	readonly entry: number;
	readonly kind: string;
};
type RefreshAnswer = {
	readonly captured: number;
	readonly summarized: number;
	readonly state: {
		readonly messageCount: number;
		readonly pendingNodes: number;
		readonly lastError: string;
		readonly lastEntryId: number;
	};
	readonly error?: string;
};

function parse<T>(text: string): T {
	return JSON.parse(text.slice(text.indexOf("{"))) as T;
}

function toolCall(code: string) {
	return fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
}

function textAnswer(text: string) {
	return fauxAssistantMessage([fauxText(text)]);
}

let t: TestServer;
let h: TestHarness;

/** Waits until the worker has no run or background task left (the after-run MemoryTask finished). */
async function idle(): Promise<void> {
	const open = await h.harness(context);
	await until(open.active, (active) => !active, context);
}
beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
});
afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
	}
});

it("surfaces captured messages through the tools and the prompt section and survives a restart", async () => {
	h.respond([textAnswer("First answer.")]);
	const first = await h.ask("First question.", context);
	assert.equal(first.status, "done");
	await idle();
	assert.equal(h.results().length, 0);

	const script =
		"const view = await tools." +
		TOOLS +
		"__view({}); " +
		"const zoomed = await tools." +
		TOOLS +
		"__zoom({ id: 0 }); " +
		"const when = await tools." +
		TOOLS +
		"__date({ id: 0 }); " +
		"return { view, zoomed, when };";
	h.respond([toolCall(script), textAnswer("Second answer.")]);
	const second = await h.ask("Second question.", context);
	assert.equal(second.status, "done");
	await idle();
	const result = h.results().at(-1)!;
	assert.equal(result.isError, false, result.text);
	const parsed = parse<{ view: ViewAnswer; zoomed: ZoomAnswer; when: DateAnswer }>(result.text);

	assert.equal(parsed.view.messageCount, 2);
	assert.equal(parsed.view.pendingNodes, 0);
	assert.equal(parsed.view.lines.length, 2);
	assert.deepEqual(
		parsed.view.lines.map((line) => [line.seq, line.span, line.kind, line.text]),
		[
			[0, 1, "user", "user: First question."],
			[1, 1, "talk", "talk: First answer."],
		],
	);
	assert.match(parsed.view.text, /^0\+1\|user: First question\.\n1\+1\|talk: First answer\.$/);
	assert.equal(parsed.zoomed.seq, 0);
	assert.equal(parsed.zoomed.span, 1);
	assert.equal(parsed.zoomed.text, "First question.");
	assert.equal(parsed.zoomed.totalChars, "First question.".length);
	assert.equal(parsed.zoomed.children.length, 0);
	assert.equal(parsed.when.seq, 0);
	assert.equal(parsed.when.kind, "user");
	assert.equal(parsed.when.iso, new Date(parsed.when.date).toISOString());
	assert.ok(parsed.when.entry >= 1);

	const sections = h.sections();
	const memory = sections.get("memory");
	assert.ok(memory !== undefined, "the memory section is sent to the model");
	assert.match(memory, /0\+1\|user: First question\./);
	assert.match(memory, /1\+1\|talk: First answer\./);
	assert.match(memory, /naqerl__memory__tools/);

	// A restarted worker sees the same server-side memory store and its own earlier messages.
	await h.restart(context);
	const afterRestart =
		"const view = await tools." +
		TOOLS +
		"__view({}); " +
		"const zoomed = await tools." +
		TOOLS +
		"__zoom({ id: 0 }); " +
		"return { view, zoomed };";
	h.respond([toolCall(afterRestart), textAnswer("Third answer.")]);
	const third = await h.ask("Third question.", context);
	assert.equal(third.status, "done");
	await idle();
	const restartedResult = parse<{ view: ViewAnswer; zoomed: ZoomAnswer }>(h.results().at(-1)!.text);
	assert.equal(restartedResult.view.messageCount, 6);
	assert.equal(restartedResult.zoomed.text, "First question.");
	assert.match(h.sections().get("memory") ?? "", /0\+1\|user: First question\./);
});

it("summarizes old messages after a run and shows the recursive line in the prompt", async () => {
	const detail = "detail ".repeat(20);
	for (let i = 1; i <= 7; i++) {
		h.respond([textAnswer(`Reply ${i}. ${detail}`)]);
		const settled = await h.ask(`Question ${i}. ${detail}`, context);
		assert.equal(settled.status, "done");
		await idle();
	}
	h.respond([textAnswer(`Reply 8. ${detail}`), textAnswer(" 0+8| User greetings and eight replies. \n")]);
	const eighth = await h.ask(`Question 8. ${detail}`, context);
	assert.equal(eighth.status, "done");
	await idle();

	// Request 9 sees the leaf summary (0+8) followed by the last RECENT raw messages, and the view reports no pending work.
	const script =
		"const view = await tools." +
		TOOLS +
		"__view({}); " +
		"const zoomed = await tools." +
		TOOLS +
		"__zoom({ id: 0, span: 8 }); " +
		"const refreshed = await tools." +
		TOOLS +
		"__refresh({ maxNodes: 0 }); " +
		"const when = await tools." +
		TOOLS +
		"__date({ id: 0 }); " +
		"return { view, zoomed, refreshed, when };";
	h.respond([toolCall(script), textAnswer("Ninth answer.")]);
	const ninth = await h.ask("Question 9.", context);
	assert.equal(ninth.status, "done");
	await idle();
	const result = h.results().at(-1)!;
	assert.equal(result.isError, false, result.text);
	const parsed = parse<{
		view: ViewAnswer;
		zoomed: ZoomAnswer;
		refreshed: RefreshAnswer;
		when: DateAnswer;
	}>(result.text);

	assert.equal(parsed.view.messageCount, 16);
	assert.equal(parsed.view.pendingNodes, 0);
	assert.equal(parsed.view.lines.length, 9);
	assert.equal(parsed.view.lines[0]!.seq, 0);
	assert.equal(parsed.view.lines[0]!.span, 8);
	assert.equal(parsed.view.lines[0]!.level, 1);
	assert.equal(parsed.view.lines[0]!.kind, undefined);
	assert.equal(parsed.view.lines[0]!.text, "User greetings and eight replies.");
	assert.match(parsed.view.text, /^0\+8\|User greetings and eight replies\.\n/);
	assert.deepEqual(
		parsed.view.lines.slice(1).map((line) => line.seq),
		[8, 9, 10, 11, 12, 13, 14, 15],
	);

	assert.equal(parsed.zoomed.seq, 0);
	assert.equal(parsed.zoomed.span, 8);
	assert.equal(parsed.zoomed.level, 1);
	assert.equal(parsed.zoomed.text, "User greetings and eight replies.");
	assert.equal(parsed.zoomed.children.length, 8);
	assert.deepEqual(
		parsed.zoomed.children.map((child) => [child.seq, child.span, child.level, child.kind]),
		[
			[0, 1, 0, "user"],
			[1, 1, 0, "talk"],
			[2, 1, 0, "user"],
			[3, 1, 0, "talk"],
			[4, 1, 0, "user"],
			[5, 1, 0, "talk"],
			[6, 1, 0, "user"],
			[7, 1, 0, "talk"],
		],
	);
	assert.match(parsed.zoomed.children[0]!.text, /^user: Question 1\./);
	assert.equal(parsed.when.kind, "user");

	// refresh during the ninth run captured the user input and the tool-calling assistant entry, built nothing new.
	assert.equal(parsed.refreshed.captured, 2);
	assert.equal(parsed.refreshed.summarized, 0);
	assert.equal(parsed.refreshed.state.messageCount, 18);
	assert.equal(parsed.refreshed.state.lastError, "");
	assert.equal(parsed.refreshed.error, undefined);

	const memory = h.sections().get("memory") ?? "";
	assert.match(memory, /0\+8\|User greetings and eight replies\./);
});

it("records a summarizer failure in lastError and clears it with refresh", async () => {
	const detail = "detail ".repeat(20);
	for (let i = 1; i <= 7; i++) {
		h.respond([textAnswer(`Reply ${i}. ${detail}`)]);
		assert.equal((await h.ask(`Question ${i}. ${detail}`, context)).status, "done");
		await idle();
	}
	const failed = fauxAssistantMessage([], { stopReason: "error", errorMessage: "summarizer unavailable" });
	h.respond([textAnswer(`Reply 8. ${detail}`), failed]);
	assert.equal((await h.ask(`Question 8. ${detail}`, context)).status, "done");
	await idle();

	const script =
		"const before = await tools." +
		TOOLS +
		"__view({}); " +
		"const refreshed = await tools." +
		TOOLS +
		"__refresh({ maxNodes: 4 }); " +
		"const after = await tools." +
		TOOLS +
		"__view({}); " +
		"return { before, refreshed, after };";
	h.respond([toolCall(script), textAnswer("Recovered summary."), textAnswer("Ninth answer.")]);
	const ninth3 = await h.ask(`Question 9. ${detail}`, context);
	assert.equal(ninth3.status, "done");
	await idle();
	const result = h.results().at(-1)!;
	assert.equal(result.isError, false, result.text);
	const parsed = parse<{ before: ViewAnswer; refreshed: RefreshAnswer; after: ViewAnswer }>(result.text);

	assert.match(parsed.before.lastError, /summarizer unavailable/);
	assert.equal(parsed.before.pendingNodes, 1);
	assert.equal(parsed.refreshed.captured, 2);
	assert.equal(parsed.refreshed.summarized, 1);
	assert.equal(parsed.refreshed.state.lastError, "");
	assert.equal(parsed.refreshed.error, undefined);
	assert.equal(parsed.after.lastError, "");
	assert.equal(parsed.after.lines[0]!.text, "Recovered summary.");
	assert.match(parsed.after.text, /^0\+8\|Recovered summary\./);
});

it("sends the memory view and only the current turn once memory holds messages", async () => {
	// First exchange: a large tool result, answered; before memory holds anything the request is unchanged.
	h.respond([toolCall(`return "${"x".repeat(20_000)}";`), textAnswer("Answer one.")]);
	assert.equal((await h.ask("Question one.", context)).status, "done");
	await idle();
	assert.equal(h.results().length, 1, "with empty memory the request keeps its history");

	// Second exchange: memory holds the first one, and its exchange is over the cap, so only the new question is sent.
	h.respond([textAnswer("Answer two.")]);
	assert.equal((await h.ask("Question two.", context)).status, "done");
	await idle();
	assert.equal(h.results().length, 0, "the old raw exchange is not sent");
	const memory = h.sections().get("memory") ?? "";
	assert.match(memory, /Question one\./);
	assert.match(memory, /Answer one\./);

	// Third exchange: the current turn's tool call and result are sent; the old history is not.
	const script = `const view = await tools.${TOOLS}__view({}); return view;`;
	h.respond([toolCall(script), textAnswer("Answer three.")]);
	assert.equal((await h.ask("Question three.", context)).status, "done");
	await idle();
	assert.equal(h.results().length, 1, "the current turn's tool result is sent");
	assert.equal(h.results()[0]!.tool, "codemode");
	assert.match(h.sections().get("memory") ?? "", /Question two\./);

	// Fourth exchange: the small third exchange is the previous exchange and fits the cap, so it is kept.
	h.respond([textAnswer("Answer four.")]);
	assert.equal((await h.ask("Question four.", context)).status, "done");
	await idle();
	assert.equal(h.results().length, 1, "a previous exchange under the cap is kept");
});
