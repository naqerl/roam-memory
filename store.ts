// The memory store on the server: messages, recursive summary nodes and capture state per (session, conversation),
// in the plugin's own Chord tables. A session's worker is the only writer, through `MemoryStore`; the database object
// is local and checks no caller beyond the worker admission. Rows of a session removed for good are purged with
// `forget`.
//
// Every summary is a pure read of stored messages and child nodes (tree.ts); this file only loads/saves rows and
// enforces the tree's shape (BLOCK ** level messages, wholly before the recent window, children present).

import {
	and,
	EpochMs,
	eq,
	type FacetHost,
	type Factory,
	gte,
	int,
	invalid,
	json,
	lt,
	type PiRoamPrincipal,
	query,
	SessionId,
	str,
	type Tx,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MemoryDb } from "./own.server.ts";
import { MessageKindSchema } from "./own.ts";
import { memoryPlugin } from "./plugin.ts";
import {
	ACCEPTED_BYTES,
	BLOCK,
	bytes,
	clipChars,
	cutoffOf,
	DEFAULT_VIEW_CHARS,
	flat,
	leafSource,
	levelOfSpan,
	type MemoryNode,
	type MessageKind,
	mergeSource,
	NODE_BYTES,
	nextCandidate,
	nodeMap,
	PAGE_CHARS,
	pendingCount,
	RAW_RUN_MAX,
	RECENT,
	renderContext,
	renderView,
	type StoredMessage,
	spanOf,
} from "./tree.ts";

/** One capture row's fixed columns. */
const States = memoryPlugin.table("states", {
	version: 1,
	columns: {
		session: SessionId,
		conversation: str(),
		lastEntryId: int(),
		messageCount: int(),
		updatedAt: EpochMs,
		lastError: str(),
	},
	key: ["session", "conversation"],
});

/** One row per captured transcript message, in seq order per conversation. */
const Messages = memoryPlugin.table("messages", {
	version: 1,
	columns: {
		session: SessionId,
		conversation: str(),
		seq: int(),
		entry: int(),
		kind: json(MessageKindSchema, { version: 1 }),
		date: EpochMs,
		text: str(),
	},
	key: ["session", "conversation", "seq"],
});

/** One row per built summary node, keyed by its level and index. */
const Nodes = memoryPlugin.table("nodes", {
	version: 1,
	columns: {
		session: SessionId,
		conversation: str(),
		level: int(),
		idx: int(),
		start: int(),
		count: int(),
		text: str(),
		size: int(),
		createdAt: EpochMs,
	},
	key: ["session", "conversation", "level", "idx"],
});

type StateRow = {
	readonly session: SessionId;
	readonly conversation: string;
	readonly lastEntryId: number;
	readonly messageCount: number;
	readonly updatedAt: EpochMs;
	readonly lastError: string;
};

type NodeRow = {
	readonly session: SessionId;
	readonly conversation: string;
	readonly level: number;
	readonly idx: number;
	readonly start: number;
	readonly count: number;
	readonly text: string;
	readonly size: number;
	readonly createdAt: EpochMs;
};

const EMPTY_STATE = {
	lastEntryId: 0,
	messageCount: 0,
	updatedAt: 0 as EpochMs,
	lastError: "",
} as const;

/** Serves `MemoryDb` on `host`. */
export function serveMemoryDb(host: FacetHost<PiRoamPrincipal>): void {
	const implementation: Factory<typeof MemoryDb, PiRoamPrincipal> = (_params, self) => {
		const states = self.table(States);
		const messages = self.table(Messages);
		const nodesTable = self.table(Nodes);

		const loadNodes = async (tx: Tx, session: SessionId, conversation: ConversationKey): Promise<MemoryNode[]> => {
			const rows: MemoryNode[] = [];
			const q = query(Nodes).where((row) => and(eq(row.session, session), eq(row.conversation, conversation)));
			for await (const row of tx.rows(nodesTable, q)) {
				rows.push({
					level: row.level,
					idx: row.idx,
					start: row.start,
					count: row.count,
					text: row.text,
					size: row.size,
					createdAt: row.createdAt,
				});
			}
			return rows;
		};

		const loadMessagesRange = async (
			tx: Tx,
			session: SessionId,
			conversation: ConversationKey,
			from: number,
			to: number,
		): Promise<StoredMessage[]> => {
			if (to <= from) return [];
			const out: StoredMessage[] = [];
			const q = query(Messages)
				.where((row) =>
					and(eq(row.session, session), eq(row.conversation, conversation), gte(row.seq, from), lt(row.seq, to)),
				)
				.orderBy((row) => row.seq, "asc");
			for await (const row of tx.rows(messages, q)) {
				out.push({
					seq: row.seq,
					entry: row.entry,
					kind: row.kind,
					date: row.date,
					text: row.text,
				});
			}
			return out;
		};

		/** The state row as the worker reads it, with the number of summaries ready now. */
		const stateView = async (tx: Tx, session: SessionId, conversation: ConversationKey) => {
			const row = (await tx.get(states, { session, conversation })) ?? { session, conversation, ...EMPTY_STATE };
			const nodes = row.messageCount > 0 ? await loadNodes(tx, session, conversation) : [];
			return {
				lastEntryId: row.lastEntryId,
				messageCount: row.messageCount,
				updatedAt: row.updatedAt,
				lastError: row.lastError,
				pendingNodes: pendingCount(row.messageCount, nodes),
			};
		};

		return {
			status: ({ session, conversation }, ctx) => self.tx(async (tx) => stateView(tx, session, conversation), ctx),

			capture: ({ session, conversation, afterEntryId, throughEntryId, messages: incoming, now }, ctx) =>
				self.tx(async (tx) => {
					const row = (await tx.get(states, { session, conversation })) ?? {
						session,
						conversation,
						...EMPTY_STATE,
					};
					if (row.lastEntryId !== afterEntryId) {
						return {
							applied: false,
							state: await stateView(tx, session, conversation),
						};
					}
					let seq = row.messageCount;
					for (const message of incoming) {
						tx.put(messages, {
							session,
							conversation,
							seq,
							entry: message.entry,
							kind: message.kind,
							date: message.date,
							text: message.text,
						});
						seq++;
					}
					const next: StateRow = {
						session,
						conversation,
						lastEntryId: throughEntryId,
						messageCount: seq,
						updatedAt: now,
						lastError: row.lastError,
					};
					tx.put(states, next);
					const nodes = seq > 0 ? await loadNodes(tx, session, conversation) : [];
					return {
						applied: true,
						state: {
							lastEntryId: next.lastEntryId,
							messageCount: next.messageCount,
							updatedAt: next.updatedAt,
							lastError: next.lastError,
							pendingNodes: pendingCount(next.messageCount, nodes),
						},
					};
				}, ctx),

			view: ({ session, conversation, maxChars }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(states, { session, conversation });
					if (row === undefined || row.messageCount === 0) {
						return {
							text: "",
							lines: [],
							messageCount: 0,
							pendingNodes: 0,
							omittedLines: 0,
							lastEntryId: row?.lastEntryId ?? 0,
							updatedAt: row?.updatedAt ?? EMPTY_STATE.updatedAt,
							lastError: row?.lastError ?? "",
						};
					}
					const count = row.messageCount;
					const treeNodes = await loadNodes(tx, session, conversation);
					const from = Math.max(0, count - (RECENT + RAW_RUN_MAX));
					const recent = await loadMessagesRange(tx, session, conversation, from, count);
					const bySeq = new Map(recent.map((message) => [message.seq, message]));
					const rendered = renderView({
						messageCount: count,
						nodes: treeNodes,
						message: (seq) => bySeq.get(seq),
						maxChars: maxChars ?? DEFAULT_VIEW_CHARS,
					});
					return {
						text: rendered.text,
						lines: rendered.lines.map((line) => ({
							seq: line.seq,
							span: line.span,
							level: line.level,
							...(line.kind === undefined ? {} : { kind: line.kind }),
							...(line.date === undefined ? {} : { date: line.date as EpochMs }),
							...(line.entry === undefined ? {} : { entry: line.entry }),
							text: line.text,
						})),
						messageCount: count,
						pendingNodes: pendingCount(count, treeNodes),
						omittedLines: rendered.omittedLines,
						lastEntryId: row.lastEntryId,
						updatedAt: row.updatedAt,
						lastError: row.lastError,
					};
				}, ctx),

			zoom: ({ session, conversation, id, span = 1, offset = 0, limit = PAGE_CHARS }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(states, { session, conversation });
					const count = row?.messageCount ?? 0;
					if (span === 1) {
						if (id >= count) {
							throw invalid(
								"args",
								`memory_zoom: no message at id ${id} (this conversation has ${count} messages)`,
							);
						}
						const message = await tx.get(messages, { session, conversation, seq: id });
						if (message === undefined) {
							throw invalid("args", `memory_zoom: no message at id ${id}`);
						}
						const total = message.text.length;
						if (offset > total) {
							throw invalid("args", `memory_zoom: offset ${offset} is past the message's ${total} characters`);
						}
						let end = Math.min(total, offset + limit);
						if (end < total && /[\ud800-\udbff]/.test(message.text[end - 1] ?? "")) end--;
						return {
							seq: id,
							span: 1,
							level: 0,
							kind: message.kind,
							date: message.date,
							entry: message.entry,
							offset,
							totalChars: total,
							text: message.text.slice(offset, end),
							children: [],
						};
					}
					const level = levelOfSpan(span);
					if (level === undefined) {
						throw invalid(
							"args",
							`memory_zoom: span must be 1 or a power of ${BLOCK} (${BLOCK}, ${BLOCK * BLOCK}, ...)`,
						);
					}
					if (id % span !== 0) {
						throw invalid("args", `memory_zoom: id ${id} is not a multiple of span ${span}`);
					}
					if (id + span > count) {
						throw invalid("args", `memory_zoom: ${id}+${span} is past the conversation's ${count} messages`);
					}
					const node = await tx.get(nodesTable, { session, conversation, level, idx: id / span });
					if (node === undefined) {
						throw invalid(
							"args",
							`memory_zoom: no summary at ${id}+${span}; the view shows raw messages as id+1 (use span 1)`,
						);
					}
					let children: {
						seq: number;
						span: number;
						level: number;
						kind?: MessageKind;
						date?: EpochMs;
						entry?: number;
						text: string;
					}[] = [];
					if (level === 1) {
						const block = await loadMessagesRange(tx, session, conversation, node.start, node.start + node.count);
						children = block.map((message) => ({
							seq: message.seq,
							span: 1,
							level: 0,
							kind: message.kind,
							date: message.date as EpochMs,
							entry: message.entry,
							text: `${message.kind}: ${clipChars(flat(message.text), NODE_BYTES * 2)}`,
						}));
					} else {
						const first = node.idx * BLOCK;
						const block = await loadNodes(tx, session, conversation);
						const byNode = nodeMap(block);
						const picked: MemoryNode[] = [];
						for (let child = first; child < first + BLOCK; child++) {
							const found = byNode.get(`${level - 1}:${child}`);
							if (found !== undefined) picked.push(found);
						}
						children = picked.map((child) => ({
							seq: child.start,
							span: child.count,
							level: child.level,
							text: child.text,
						}));
					}
					return {
						seq: node.start,
						span: node.count,
						level: node.level,
						offset: 0,
						totalChars: node.text.length,
						text: node.text,
						children,
					};
				}, ctx),

			date: ({ session, conversation, id }, ctx) =>
				self.tx(async (tx) => {
					const message = await tx.get(messages, { session, conversation, seq: id });
					if (message === undefined) throw invalid("args", `memory_date: no message at id ${id}`);
					return {
						seq: id,
						date: message.date,
						iso: new Date(message.date).toISOString(),
						entry: message.entry,
						kind: message.kind,
					};
				}, ctx),

			nextNode: ({ session, conversation }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(states, { session, conversation });
					if (row === undefined || row.messageCount === 0) return null;
					const treeNodes = await loadNodes(tx, session, conversation);
					const candidate = nextCandidate(row.messageCount, treeNodes);
					if (candidate === null) return null;
					if (candidate.level === 1) {
						const block = await loadMessagesRange(
							tx,
							session,
							conversation,
							candidate.start,
							candidate.start + candidate.count,
						);
						if (block.length !== candidate.count) return null;
						return {
							...candidate,
							source: leafSource(block),
							context: renderContext(treeNodes, candidate.start),
						};
					}
					const first = candidate.idx * BLOCK;
					const byNode = nodeMap(treeNodes);
					const children: MemoryNode[] = [];
					for (let child = first; child < first + BLOCK; child++) {
						const found = byNode.get(`${candidate.level - 1}:${child}`);
						if (found === undefined) return null;
						children.push(found);
					}
					if (children.length !== BLOCK) return null;
					return {
						...candidate,
						source: mergeSource(children),
						context: renderContext(treeNodes, candidate.start),
					};
				}, ctx),

			putNode: ({ session, conversation, level, idx, start, count, text, now }, ctx) =>
				self.tx(async (tx) => {
					const span = spanOf(level);
					if (count !== span || start !== idx * span) {
						throw invalid(
							"args",
							`memory: node ${level}/${idx} must cover ${span} messages starting at ${idx * span}`,
						);
					}
					if (bytes(text) > ACCEPTED_BYTES) {
						throw invalid("args", `memory: summary line exceeds ${ACCEPTED_BYTES} bytes`);
					}
					const key = { session, conversation, level, idx };
					const existing = await tx.get(nodesTable, key);
					if (existing !== undefined) {
						return {
							node: {
								level: existing.level,
								idx: existing.idx,
								start: existing.start,
								count: existing.count,
								text: existing.text,
								size: existing.size,
								createdAt: existing.createdAt,
							},
							created: false,
						};
					}
					const row = await tx.get(states, { session, conversation });
					if (row === undefined) throw invalid("args", "memory: no captured messages for this conversation");
					if (start + count > cutoffOf(row.messageCount)) {
						throw invalid("args", "memory: a summary must lie wholly before the recent window");
					}
					const treeNodes = await loadNodes(tx, session, conversation);
					if (level === 1) {
						const block = await loadMessagesRange(tx, session, conversation, start, start + count);
						if (block.length !== count) {
							throw invalid("args", "memory: the block's messages are incomplete");
						}
					} else {
						const byNode = nodeMap(treeNodes);
						for (let child = idx * BLOCK; child < (idx + 1) * BLOCK; child++) {
							if (!byNode.has(`${level - 1}:${child}`)) {
								throw invalid("args", "memory: a parent summary needs all its children first");
							}
						}
					}
					const stored: NodeRow = {
						session,
						conversation,
						level,
						idx,
						start,
						count,
						text,
						size: bytes(text),
						createdAt: now,
					};
					tx.put(nodesTable, stored);
					tx.put(states, { ...row, lastError: "", updatedAt: now });
					return {
						node: {
							level: stored.level,
							idx: stored.idx,
							start: stored.start,
							count: stored.count,
							text: stored.text,
							size: stored.size,
							createdAt: stored.createdAt,
						},
						created: true,
					};
				}, ctx),

			setError: ({ session, conversation, error, now }, ctx) =>
				self.tx(async (tx) => {
					const row = (await tx.get(states, { session, conversation })) ?? {
						session,
						conversation,
						...EMPTY_STATE,
					};
					const next: StateRow = {
						...row,
						lastError: error.slice(0, 500),
						updatedAt: now,
					};
					tx.put(states, next);
					const treeNodes = next.messageCount > 0 ? await loadNodes(tx, session, conversation) : [];
					return {
						lastEntryId: next.lastEntryId,
						messageCount: next.messageCount,
						updatedAt: next.updatedAt,
						lastError: next.lastError,
						pendingNodes: pendingCount(next.messageCount, treeNodes),
					};
				}, ctx),

			forget: ({ session }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(messages, (row) => eq(row.session, session));
					tx.deleteWhere(nodesTable, (row) => eq(row.session, session));
					tx.deleteWhere(states, (row) => eq(row.session, session));
					return null;
				}, ctx),
		};
	};
	host.serve(MemoryDb, implementation);
}
