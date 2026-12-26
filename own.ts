// The memory plugin's own contracts: the remote store a session's worker writes and reads, keyed by the worker's
// session and the conversation key, and the schemas every answer uses. Only a session's worker is admitted; the
// server-local database object (`own.server.ts`) is never served to a person or a worker directly.

import {
	arr,
	bool,
	EpochMs,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { memoryPlugin } from "./plugin.ts";
import {
	BLOCK,
	CONTEXT_CHARS,
	KINDS,
	MAX_LEVEL,
	MAX_VIEW_CHARS,
	MESSAGE_CHARS,
	PAGE_CHARS,
	SOURCE_CHARS,
} from "./tree.ts";

/** A stored message's kind, as the memory tool and view name it. */
export const MessageKindSchema = oneOf(...KINDS);

/** One message the worker extracted from committed transcript entries. */
export const StoredMessageInput = obj({
	entry: int({ min: 1 }),
	kind: MessageKindSchema,
	date: EpochMs,
	text: str({ max: MESSAGE_CHARS }),
});

export const StateFields = { conversation: ConversationKey };

export const CaptureFields = {
	conversation: ConversationKey,
	afterEntryId: int({ min: 0 }),
	throughEntryId: int({ min: 1 }),
	messages: arr(StoredMessageInput, { max: 200 }),
	now: EpochMs,
};

export const ViewFields = {
	conversation: ConversationKey,
	maxChars: opt(int({ min: 1000, max: MAX_VIEW_CHARS })),
};

export const ZoomFields = {
	conversation: ConversationKey,
	id: int({ min: 0 }),
	span: opt(int({ min: 1 })),
	offset: opt(int({ min: 0 })),
	limit: opt(int({ min: 1, max: PAGE_CHARS })),
};

export const DateFields = {
	conversation: ConversationKey,
	id: int({ min: 0 }),
};

export const PutNodeFields = {
	conversation: ConversationKey,
	level: int({ min: 1, max: MAX_LEVEL }),
	idx: int({ min: 0 }),
	start: int({ min: 0 }),
	count: int({ min: 1 }),
	text: str({ min: 1, max: 4096 }),
	now: EpochMs,
};

export const SetErrorFields = {
	conversation: ConversationKey,
	error: str({ max: 500 }),
	now: EpochMs,
};

/** A conversation's memory state: how far its transcript was captured, how many messages it has, and pending work. */
export const MemoryState = obj({
	lastEntryId: int({ min: 0 }),
	messageCount: int({ min: 0 }),
	updatedAt: EpochMs,
	lastError: str(),
	pendingNodes: int({ min: 0 }),
});

/** A line of the ordered memory view. Raw messages (`level` 0) carry kind/date/entry. */
export const ViewLineSchema = obj({
	seq: int({ min: 0 }),
	span: int({ min: 1 }),
	level: int({ min: 0 }),
	kind: opt(MessageKindSchema),
	date: opt(EpochMs),
	entry: opt(int({ min: 1 })),
	text: str({ max: 4096 }),
});

/** The ordered memory view, its formatted text and current state. */
export const ViewAnswer = obj({
	text: str(),
	lines: arr(ViewLineSchema, { max: 2000 }),
	messageCount: int({ min: 0 }),
	pendingNodes: int({ min: 0 }),
	omittedLines: int({ min: 0 }),
	lastEntryId: int({ min: 0 }),
	updatedAt: EpochMs,
	lastError: str(),
});

/** A child of a zoomed summary: another summary or an original message. */
export const ZoomChild = obj({
	seq: int({ min: 0 }),
	span: int({ min: 1 }),
	level: int({ min: 0 }),
	kind: opt(MessageKindSchema),
	date: opt(EpochMs),
	entry: opt(int({ min: 1 })),
	text: str(),
});

/** A summary line's parts, or a page of one original message. */
export const ZoomAnswer = obj({
	seq: int({ min: 0 }),
	span: int({ min: 1 }),
	level: int({ min: 0 }),
	kind: opt(MessageKindSchema),
	date: opt(EpochMs),
	entry: opt(int({ min: 1 })),
	offset: int({ min: 0 }),
	totalChars: int({ min: 0 }),
	text: str(),
	children: arr(ZoomChild, { max: BLOCK }),
});

/** When one original message was said. */
export const DateAnswer = obj({
	seq: int({ min: 0 }),
	date: EpochMs,
	iso: str(),
	entry: int({ min: 1 }),
	kind: MessageKindSchema,
});

/** The next summary to build: its block and the prompt input (source and prior context). */
export const NodeJobSchema = obj({
	level: int({ min: 1, max: MAX_LEVEL }),
	idx: int({ min: 0 }),
	start: int({ min: 0 }),
	count: int({ min: 1 }),
	source: str({ max: SOURCE_CHARS + 200 }),
	context: str({ max: CONTEXT_CHARS + 200 }),
});

/** A stored summary row as putNode answers it. */
export const StoredNode = obj({
	level: int({ min: 1, max: MAX_LEVEL }),
	idx: int({ min: 0 }),
	start: int({ min: 0 }),
	count: int({ min: 1 }),
	text: str(),
	size: int({ min: 0 }),
	createdAt: EpochMs,
});

export const CaptureResult = obj({ applied: bool(), state: MemoryState });
export const PutNodeResult = obj({ node: StoredNode, created: bool() });

/** What `refresh` answers: how much was captured and summarized, the new state, and an error if summarizing failed. */
export const RefreshAnswer = obj({
	captured: int({ min: 0 }),
	summarized: int({ min: 0 }),
	state: MemoryState,
	error: opt(str()),
});

/** A session worker's read/write access to its session's memory tree. */
export const MemoryStore = memoryPlugin.remote("store", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: {
		status: method(obj(StateFields), MemoryState),
		capture: method(obj(CaptureFields), CaptureResult),
		view: method(obj(ViewFields), ViewAnswer),
		zoom: method(obj(ZoomFields), ZoomAnswer),
		date: method(obj(DateFields), DateAnswer),
		nextNode: method(obj(StateFields), union([NodeJobSchema, nul()])),
		putNode: method(obj(PutNodeFields), PutNodeResult),
		setError: method(obj(SetErrorFields), MemoryState),
	},
});
