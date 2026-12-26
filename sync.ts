// Captures newly committed transcript entries into the memory store and builds up to `maxNodes` summaries. It is
// shared by the after-run task and the `refresh` tool and takes a structural store/transcript client, so tests can
// drive it with a fake store and scripted completion (no worker or live model).

import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { extractMessages } from "./extract.ts";
import { type CompleteSummary, requestOf, summarize } from "./summarize.ts";
import type { NodeJob, StoredMessage } from "./tree.ts";

/** Entries read per transcript page (Durable's entries page bound is generous; 32 is the search index's size). */
export const PAGE_SIZE = 32;

export interface StateView {
	readonly lastEntryId: number;
	readonly messageCount: number;
	readonly updatedAt: number;
	readonly lastError: string;
	readonly pendingNodes: number;
}

export interface CaptureInput {
	readonly conversation: string;
	readonly afterEntryId: number;
	readonly throughEntryId: number;
	readonly messages: readonly {
		readonly entry: number;
		readonly kind: StoredMessage["kind"];
		readonly date: number;
		readonly text: string;
	}[];
	readonly now: number;
}

export interface StoreClient {
	status(conversation: string): Promise<StateView>;
	capture(input: CaptureInput): Promise<{ applied: boolean; state: StateView }>;
	nextNode(conversation: string): Promise<NodeJob | null>;
	putNode(input: {
		readonly conversation: string;
		readonly level: number;
		readonly idx: number;
		readonly start: number;
		readonly count: number;
		readonly text: string;
		readonly now: number;
	}): Promise<{ created: boolean }>;
	setError(conversation: string, error: string, now: number): Promise<StateView>;
}

export interface TranscriptClient {
	/** The newest committed entry id visible in the conversation, or 0 when there are no entries. */
	upper(): Promise<number>;
	/** Up to PAGE_SIZE entries of the conversation with ids within [minEntryId, maxEntryId], ascending. */
	page(minEntryId: number, maxEntryId: number): Promise<readonly EntryRecord[]>;
}

export interface SyncInput {
	readonly conversation: string;
	readonly store: StoreClient;
	readonly transcript: TranscriptClient;
	readonly complete: CompleteSummary;
	readonly signal: AbortSignal;
	readonly now: () => number;
	/** How many summaries to build in this pass (the after-run task uses a small number; refresh may ask more). */
	readonly maxNodes: number;
}

export interface SyncResult {
	readonly state: StateView;
	readonly captured: number;
	readonly summarized: number;
	readonly error?: string;
}

/** Captures new entries, then summarizes the oldest eligible blocks until none or maxNodes. */
export async function syncAndSummarize(input: SyncInput): Promise<SyncResult> {
	const { conversation, store, transcript, signal, now } = input;
	let state = await store.status(conversation);
	let captured = 0;

	const upper = await transcript.upper();
	let pages = 0;
	while (state.lastEntryId < upper && pages < 10_000) {
		pages++;
		signal.throwIfAborted();
		const minEntryId = state.lastEntryId + 1;
		const records = await transcript.page(minEntryId, upper);
		if (records.length === 0) break;
		const ordered = records
			.filter((record) => record.id >= minEntryId && record.id <= upper)
			.sort((a, b) => a.id - b.id);
		if (ordered.length === 0) break;
		const throughEntryId = ordered[ordered.length - 1]!.id;
		const extracted = extractMessages(ordered, now());
		const result = await store.capture({
			conversation,
			afterEntryId: state.lastEntryId,
			throughEntryId,
			messages: extracted.map((message) => ({
				entry: message.entry,
				kind: message.kind,
				date: message.date,
				text: message.text,
			})),
			now: now(),
		});
		state = result.state;
		if (!result.applied) continue;
		captured += extracted.length;
		if (throughEntryId >= upper) break;
		if (ordered.length < PAGE_SIZE) break;
	}

	let summarized = 0;
	for (let built = 0; built < input.maxNodes; built++) {
		signal.throwIfAborted();
		const job = await store.nextNode(conversation);
		if (job === null) break;
		try {
			const line = await summarize(requestOf(job), input.complete, signal);
			await store.putNode({
				conversation,
				level: job.level,
				idx: job.idx,
				start: job.start,
				count: job.count,
				text: line,
				now: now(),
			});
			summarized++;
		} catch (error) {
			if (signal.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			const failed = await store.setError(conversation, message, now());
			return { state: failed, captured, summarized, error: message };
		}
	}

	state = await store.status(conversation);
	return { state, captured, summarized };
}
