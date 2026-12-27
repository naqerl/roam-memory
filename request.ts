// The request context sent to the model once a conversation's memory holds messages: the system prompt as the
// latest request rendered it (every `pi.system` entry replayed in order, so the current prompt sections - the
// rendered `<memory>` view among them - and the current tools are one leading system message) and only the current
// turn, with the previous completed exchange kept while it fits a small byte cap. The stored transcript is never
// changed; only the messages of that one request are.

import { getCurrentSystemMessage, type Message } from "@earendil-works/pi-roam/v1/worker";
import { bytes } from "./tree.ts";

/** UTF-8 bytes of the previous completed exchange kept before the current turn; 0 turns keeping it off. */
export const PREVIOUS_EXCHANGE_BYTES = 16_000;

export interface RequestRewrite {
	/** The byte cap for the previous exchange; the default is `PREVIOUS_EXCHANGE_BYTES`. */
	readonly previousExchangeBytes?: number;
}

/**
 * The messages for one request when memory has captured messages: the merged system message, the previous completed
 * exchange if it fits `previousExchangeBytes`, then everything from the last `user` message to the end (the current
 * turn's assistant and toolResult messages stay paired and in order). Undefined when the messages cannot be rewritten
 * safely - no `user` message, or a tool result in the kept messages whose call is not - so the caller leaves the
 * request as it was. The input messages are not modified.
 */
export function memoryRequestMessages(
	messages: readonly Message[],
	options: RequestRewrite = {},
): readonly Message[] | undefined {
	const cap = options.previousExchangeBytes ?? PREVIOUS_EXCHANGE_BYTES;
	const history = messages.filter((message) => message.role !== "system");
	const current = history.findLastIndex((message) => message.role === "user");
	if (current < 0) return undefined;

	// The previous exchange runs from the `user` message before the current turn up to it; it is kept only when it was
	// answered (it holds an assistant message) and its serialized UTF-8 size fits the cap.
	let from = current;
	if (cap > 0) {
		const before = history.findLastIndex((message, index) => index < current && message.role === "user");
		if (before >= 0) {
			const exchange = history.slice(before, current);
			if (exchange.some((message) => message.role === "assistant") && bytes(JSON.stringify(exchange)) <= cap) {
				from = before;
			}
		}
	}

	const kept = history.slice(from);
	if (!paired(kept)) return undefined;
	const system = getCurrentSystemMessage(messages);
	return system === undefined ? kept : [system, ...kept];
}

/** Whether every tool result of `messages` answers a tool call of an assistant message of `messages`. */
function paired(messages: readonly Message[]): boolean {
	const calls = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "toolCall") calls.add(part.id);
		}
	}
	return messages.every((message) => message.role !== "toolResult" || calls.has(message.toolCallId));
}
