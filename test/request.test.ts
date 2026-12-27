// Pure tests of the request-context rewrite: the merged system prompt (all `pi.system` entries replayed), old raw
// history dropped, the current turn kept with its assistant and tool results, and the previous completed exchange
// kept only while it fits the byte cap. No model, server or worker is involved.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type JsonObject,
	type Message,
	type SystemMessage,
	type Tool,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-roam/v1/worker";
import { memoryRequestMessages, PREVIOUS_EXCHANGE_BYTES } from "../request.ts";

function sys(sections: Record<string, string | null> = {}, more: Partial<SystemMessage> = {}): SystemMessage {
	return {
		role: "system",
		content: "",
		timestamp: 1,
		...(Object.keys(sections).length === 0 ? {} : { sections }),
		...more,
	};
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function call(id: string, args: JsonObject = { code: "return 1;" }): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("codemode", args, { id })], { stopReason: "toolUse" });
}

function answer(text: string): AssistantMessage {
	return fauxAssistantMessage(fauxText(text));
}

function result(callId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "codemode",
		content: [fauxText(text)],
		isError: false,
		timestamp: 1,
	};
}

function tool(name: string): Tool {
	return { name, description: `the ${name} tool`, parameters: { type: "object", properties: {} } };
}

const baseline = sys({ codemode: "<codemode>base</codemode>", memory: "<memory>old view</memory>" });

it("keeps the system prompt, drops old history and keeps the current turn with its tool results", () => {
	const messages: Message[] = [
		baseline,
		user("first question"),
		call("c1"),
		result("c1", "first result"),
		answer("first answer"),
		user("second question"),
		answer("second answer"),
		user("third question"),
		call("c2"),
		result("c2", "third result"),
	];
	const rewritten = memoryRequestMessages(messages);
	assert.ok(rewritten !== undefined);
	assert.equal(rewritten[0]!.role, "system");
	assert.deepEqual((rewritten[0] as SystemMessage).sections, baseline.sections);
	assert.equal(rewritten.filter((message) => message.role === "system").length, 1);
	// The small second exchange is the previous exchange and is kept; everything before it is dropped.
	assert.deepEqual(
		rewritten.slice(1).map((message) => message.role),
		["user", "assistant", "user", "assistant", "toolResult"],
	);
	assert.deepEqual(rewritten.slice(1, 3), [messages[5], messages[6]]);
	assert.deepEqual(rewritten.slice(3), [messages[7], messages[8], messages[9]]);
	assert.equal(rewritten.includes(messages[1]!), false, "the first question is not sent");
	assert.equal(rewritten.includes(messages[3]!), false, "the first tool result is not sent");
	// The input array and its messages are untouched.
	assert.equal(messages.length, 10);
	assert.equal(messages[0], baseline);
});

it("replays later system messages into the leading system message", () => {
	const t1 = tool("read");
	const t2 = tool("bash");
	const messages: Message[] = [
		sys({ codemode: "<codemode>base</codemode>", go: "<go>on</go>" }, { toolsAdded: [t1], timestamp: 10 }),
		user("first question"),
		answer("first answer"),
		sys({ memory: "<memory>view one</memory>" }),
		user("second question"),
		answer("second answer"),
		sys({ memory: "<memory>view two</memory>", go: null }, { toolsAdded: [t2] }),
		user("third question"),
	];
	const rewritten = memoryRequestMessages(messages, { previousExchangeBytes: 0 });
	assert.ok(rewritten !== undefined);
	const systems = rewritten.filter((message) => message.role === "system");
	assert.equal(systems.length, 1);
	const merged = systems[0] as SystemMessage;
	assert.equal(rewritten[0], merged);
	assert.deepEqual(merged.sections, {
		codemode: "<codemode>base</codemode>",
		memory: "<memory>view two</memory>",
	});
	assert.deepEqual(
		(merged.toolsAdded ?? []).map((item) => item.name),
		["read", "bash"],
	);
	assert.equal(merged.timestamp, 10);
	assert.deepEqual(rewritten.slice(1), [messages[7]]);
});

it("keeps the previous exchange only while it fits the cap, and never when the cap is 0", () => {
	const small: Message[] = [
		baseline,
		user("first question"),
		answer("first answer"),
		user("second question"),
		answer("second answer"),
		user("third question"),
	];
	const kept = memoryRequestMessages(small);
	assert.ok(kept !== undefined);
	assert.deepEqual(kept.slice(1), [small[3], small[4], small[5]]);

	// The same exchange with a result over the cap is dropped.
	const big: Message[] = [
		baseline,
		user("first question"),
		call("c1"),
		result("c1", "x".repeat(PREVIOUS_EXCHANGE_BYTES + 1)),
		answer("first answer"),
		user("second question"),
	];
	const dropped = memoryRequestMessages(big);
	assert.ok(dropped !== undefined);
	assert.deepEqual(dropped.slice(1), [big[5]]);

	// A lower cap drops what the default keeps.
	const lowered = memoryRequestMessages(small, { previousExchangeBytes: 100 });
	assert.ok(lowered !== undefined);
	assert.deepEqual(lowered.slice(1), [small[5]]);

	// Cap 0 turns the previous exchange off.
	const off = memoryRequestMessages(small, { previousExchangeBytes: 0 });
	assert.ok(off !== undefined);
	assert.deepEqual(off.slice(1), [small[5]]);
});

it("drops a segment between user messages that has no assistant answer", () => {
	const messages: Message[] = [baseline, user("queued one"), user("queued two")];
	const rewritten = memoryRequestMessages(messages);
	assert.ok(rewritten !== undefined);
	assert.deepEqual(rewritten.slice(1), [messages[2]]);
});

it("returns undefined when there is no user message, so the request stays unchanged", () => {
	assert.equal(memoryRequestMessages([baseline, answer("orphan answer")]), undefined);
	assert.equal(memoryRequestMessages([baseline, call("c1"), result("c1", "result")]), undefined);
	assert.equal(memoryRequestMessages([]), undefined);
});

it("handles messages without any system message", () => {
	const messages: Message[] = [user("first question"), answer("first answer"), user("second question")];
	const rewritten = memoryRequestMessages(messages);
	assert.ok(rewritten !== undefined);
	assert.deepEqual(rewritten, [messages[0], messages[1], messages[2]]);
	const trimmed = memoryRequestMessages(messages, { previousExchangeBytes: 0 });
	assert.deepEqual(trimmed, [messages[2]]);
});

it("returns undefined when keeping the current turn would orphan a tool result", () => {
	// A user message between an assistant's tool call and its result: keeping only from that user message would send a
	// result whose call is gone, so the request is left as it was.
	const messages: Message[] = [baseline, user("question"), call("c1"), user("steer"), result("c1", "result")];
	assert.equal(memoryRequestMessages(messages, { previousExchangeBytes: 0 }), undefined);
	// With the previous exchange kept the call is there, so the messages can be rewritten.
	const rewritten = memoryRequestMessages(messages);
	assert.ok(rewritten !== undefined);
	assert.deepEqual(rewritten.slice(1), [messages[1], messages[2], messages[3], messages[4]]);
});

it("keeps only the last user turn when several exchanges exceed the cap", () => {
	const messages: Message[] = [baseline];
	for (let index = 0; index < 5; index++) {
		messages.push(user(`question ${index}`));
		messages.push(call(`c${index}`));
		messages.push(result(`c${index}`, "y".repeat(PREVIOUS_EXCHANGE_BYTES + 1000)));
		messages.push(answer(`answer ${index}`));
	}
	messages.push(user("last question"));
	const rewritten = memoryRequestMessages(messages);
	assert.ok(rewritten !== undefined);
	assert.equal(rewritten.length, 2);
	assert.equal(rewritten[0]!.role, "system");
	assert.equal(rewritten[1], messages.at(-1));
});
