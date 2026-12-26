// Pure memory-tree rules shared by the server store, the worker and tests: message kinds, caps, the block tree
// (BLOCK adjacent messages become one summary line, BLOCK adjacent summaries become the next level's line), the
// ordered view with a raw recent window, and the text helpers (UTF-8 byte cuts, one-line flattening).
//
// A line in the view is `id+n|text`: the n messages from id (0-based) on. A raw recent message is shown as a line of
// one (`id+1|kind: clipped text`). Only complete blocks wholly before the recent window are summarized, so a summary
// never hides what the request's recent context still holds raw.

export const KINDS = ["user", "talk", "tool", "echo", "note", "work"] as const;
export type MessageKind = (typeof KINDS)[number];

/** Messages per summary block (a leaf covers BLOCK messages; level l covers BLOCK ** l). */
export const BLOCK = 8;
/** Level cap: BLOCK ** MAX_LEVEL messages (16,777,216) fit the tree. */
export const MAX_LEVEL = 8;
/** Newest messages always shown raw (and kept out of new summaries until they fall outside this window). */
export const RECENT = 8;
/** The target size of a summary line, and the tolerance accepted without asking the model again. */
export const NODE_BYTES = 512;
export const ACCEPTED_BYTES = 640;
/** Per-message text kept in the store (the original holds the rest). */
export const MESSAGE_CHARS = 100_000;
/** What a leaf summary's input may include from one message, and from the whole block. */
export const LEAF_MESSAGE_CHARS = 12_000;
export const SOURCE_CHARS = 100_000;
/** The prompt section's view budget, and the tool's default and maximum. */
export const PROMPT_VIEW_CHARS = 14_000;
export const DEFAULT_VIEW_CHARS = 16_000;
export const MAX_VIEW_CHARS = 60_000;
/** Raw recent/fallback line clipping. */
export const RAW_LINE_CHARS = 320;
export const RAW_RUN_MAX = 16;
/** Characters of one zoom page into an original message. */
export const PAGE_CHARS = 25_000;
/** The context shown to the summarizer before its input. */
export const CONTEXT_CHARS = 10_000;

export interface StoredMessage {
	readonly seq: number;
	readonly entry: number;
	readonly kind: MessageKind;
	readonly date: number;
	readonly text: string;
}

export interface MemoryNode {
	readonly level: number;
	readonly idx: number;
	readonly start: number;
	readonly count: number;
	readonly text: string;
	readonly size: number;
	readonly createdAt: number;
}

export interface NodeCandidate {
	readonly level: number;
	readonly idx: number;
	readonly start: number;
	readonly count: number;
}

export interface NodeJob extends NodeCandidate {
	readonly source: string;
	readonly context: string;
}

export interface ViewLine {
	readonly seq: number;
	readonly span: number;
	readonly level: number;
	readonly kind?: MessageKind;
	readonly date?: number;
	readonly entry?: number;
	readonly text: string;
}

export interface RenderedView {
	readonly lines: readonly ViewLine[];
	readonly text: string;
	readonly omittedLines: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** UTF-8 byte length of `text`. */
export function bytes(text: string): number {
	return encoder.encode(text).length;
}

/** Newlines (and tabs) collapsed to spaces, so one line stays one line in the view. */
export function flat(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The first `limit` UTF-8 bytes of `text`, without a broken character at the end. */
export function cutBytes(text: string, limit = NODE_BYTES): string {
	if (bytes(text) <= limit) return text;
	return decoder.decode(encoder.encode(text).subarray(0, limit)).replace(/\uFFFD+$/, "");
}

/** A character clip that never splits a surrogate pair, with a marker of what was left out. */
export function clipChars(text: string, max: number): string {
	if (text.length <= max) return text;
	let cut = max;
	if (cut > 0 && /[\ud800-\udbff]/.test(text[cut - 1] ?? "")) cut--;
	const omitted = text.length - cut;
	return `${text.slice(0, cut)}…[+${omitted} chars]`;
}

/** A stored message's text is bounded; a longer original can still be read in the transcript. */
export function capMessage(text: string): string {
	if (text.length <= MESSAGE_CHARS) return text;
	const omitted = text.length - MESSAGE_CHARS + 40;
	const notice = `\n[truncated ${omitted} characters]`;
	return `${text.slice(0, MESSAGE_CHARS - notice.length - 1)}…${notice}`;
}

/** Characters of a source cap, keeping the head and saying how much was cut. */
export function capSource(text: string, max = SOURCE_CHARS): string {
	if (text.length <= max) return text;
	const omitted = text.length - max + 40;
	const notice = `\n[source truncated: ${omitted} characters omitted]`;
	return `${text.slice(0, max - notice.length)}${notice}`;
}

export function spanOf(level: number): number {
	return BLOCK ** level;
}

/** The level whose span is `span`, or undefined when `span` is not BLOCK ** l for l >= 1. */
export function levelOfSpan(span: number): number | undefined {
	if (!Number.isSafeInteger(span) || span < BLOCK) return undefined;
	let spanNow = BLOCK;
	for (let level = 1; level <= MAX_LEVEL; level++) {
		if (spanNow === span) return level;
		spanNow *= BLOCK;
	}
	return undefined;
}

export function nodeKey(level: number, idx: number): string {
	return `${level}:${idx}`;
}

export function nodeMap(nodes: readonly MemoryNode[]): Map<string, MemoryNode> {
	const map = new Map<string, MemoryNode>();
	for (const node of nodes) map.set(nodeKey(node.level, node.idx), node);
	return map;
}

/** Messages before this index are eligible for summaries; the last RECENT messages stay raw. */
export function cutoffOf(messageCount: number): number {
	return Math.max(0, messageCount - RECENT);
}

/** Whether node (level, idx) can exist now: within the cutoff, and for level > 1 all BLOCK children exist. */
function eligible(level: number, idx: number, cutoff: number, keys: ReadonlySet<string>): boolean {
	const span = spanOf(level);
	const end = (idx + 1) * span;
	if (end > cutoff) return false;
	if (level === 1) return true;
	const firstChild = idx * BLOCK;
	for (let child = 0; child < BLOCK; child++) {
		if (!keys.has(nodeKey(level - 1, firstChild + child))) return false;
	}
	return true;
}

/** The most useful missing summary now: oldest start first, then lower level (leaves before their parent). */
export function nextCandidate(messageCount: number, nodes: readonly MemoryNode[]): NodeCandidate | null {
	const cutoff = cutoffOf(messageCount);
	const keys = new Set(nodes.map((node) => nodeKey(node.level, node.idx)));
	let best: NodeCandidate | undefined;
	for (let level = 1; level <= MAX_LEVEL; level++) {
		const span = spanOf(level);
		if (span > cutoff) break;
		const complete = Math.floor(cutoff / span);
		for (let idx = 0; idx < complete; idx++) {
			if (keys.has(nodeKey(level, idx))) continue;
			if (!eligible(level, idx, cutoff, keys)) continue;
			const start = idx * span;
			if (best === undefined || start < best.start || (start === best.start && level < best.level)) {
				best = { level, idx, start, count: span };
			}
		}
	}
	return best ?? null;
}

/** How many unbuilt summaries are ready now (their input exists and lies before the recent window). */
export function pendingCount(messageCount: number, nodes: readonly MemoryNode[]): number {
	const cutoff = cutoffOf(messageCount);
	const keys = new Set(nodes.map((node) => nodeKey(node.level, node.idx)));
	let count = 0;
	for (let level = 1; level <= MAX_LEVEL; level++) {
		const span = spanOf(level);
		if (span > cutoff) break;
		const complete = Math.floor(cutoff / span);
		for (let idx = 0; idx < complete; idx++) {
			if (keys.has(nodeKey(level, idx))) continue;
			if (eligible(level, idx, cutoff, keys)) count++;
		}
	}
	return count;
}

/** The source of a leaf summary: its BLOCK original messages, each clipped for the summarizer. */
export function leafSource(messages: readonly StoredMessage[]): string {
	const lines = messages.map((message) => `[${message.kind}] ${clipChars(flat(message.text), LEAF_MESSAGE_CHARS)}`);
	return capSource(lines.join("\n"));
}

/** The source of a higher-level summary: its BLOCK child summaries, flattened. */
export function mergeSource(children: readonly MemoryNode[]): string {
	const lines = [...children].sort((a, b) => a.idx - b.idx).map((child) => flat(child.text));
	return capSource(lines.join("\n"));
}

export function lineText(line: ViewLine): string {
	return `${line.seq}+${line.span}|${line.text}`;
}

export function formatLines(lines: readonly ViewLine[]): string {
	return lines.map(lineText).join("\n");
}

/** Drop the oldest whole lines until the text fits, prefixing how many were left out. */
function fitLines(
	lines: readonly ViewLine[],
	maxChars: number,
): { lines: readonly ViewLine[]; text: string; omittedLines: number } {
	const rendered = lines.map(lineText);
	const total = rendered.reduce((sum, line) => sum + line.length + 1, 0);
	if (total <= maxChars) {
		return { lines, text: rendered.join("\n"), omittedLines: 0 };
	}
	const markerReserve = 110;
	const budget = Math.max(200, maxChars - markerReserve);
	const kept: string[] = [];
	let used = 0;
	let start = lines.length;
	for (let i = lines.length - 1; i >= 0; i--) {
		const cost = rendered[i]!.length + 1;
		if (kept.length > 0 && used + cost > budget) break;
		kept.unshift(rendered[i]!);
		used += cost;
		start = i;
	}
	const omitted = start;
	const marker = omitted > 0 ? `[${omitted} earlier lines omitted; use memory_view with a larger maxChars]` : "";
	const text = [marker, ...kept].filter((part) => part !== "").join("\n");
	return {
		lines: lines.slice(start),
		text: text.length <= maxChars ? text : text.slice(text.length - maxChars),
		omittedLines: omitted,
	};
}

export interface RenderViewInput {
	readonly messageCount: number;
	readonly nodes: readonly MemoryNode[];
	/** A raw message by seq; undefined when not loaded (shown as a not-summarized marker instead). */
	readonly message: (seq: number) => StoredMessage | undefined;
	readonly maxChars?: number;
}

/**
 * The ordered memory view: for the prefix before the recent window, the largest aligned summary lines that exist,
 * raw messages where none does (a long unsummarized run shows its last RAW_RUN_MAX messages and a marker for the
 * rest); then the last RECENT messages raw. Fits `maxChars` by omitting oldest lines and saying so.
 */
export function renderView(input: RenderViewInput): RenderedView {
	const { messageCount, nodes, message } = input;
	const maxChars = input.maxChars ?? DEFAULT_VIEW_CHARS;
	const byNode = nodeMap(nodes);
	const cutoff = cutoffOf(messageCount);

	const nodeStarting = (seq: number): MemoryNode | undefined => {
		for (let level = MAX_LEVEL; level >= 1; level--) {
			const span = spanOf(level);
			if (seq % span !== 0) continue;
			if (seq + span > cutoff) continue;
			const found = byNode.get(nodeKey(level, seq / span));
			if (found !== undefined) return found;
		}
		return undefined;
	};

	const rawLine = (seq: number): ViewLine => {
		const found = message(seq);
		if (found === undefined) {
			return { seq, span: 1, level: 0, text: "(not summarized yet: zoom it)" };
		}
		return {
			seq,
			span: 1,
			level: 0,
			kind: found.kind,
			date: found.date,
			entry: found.entry,
			text: `${found.kind}: ${clipChars(flat(found.text), RAW_LINE_CHARS)}`,
		};
	};

	const lines: ViewLine[] = [];
	let at = 0;
	while (at < cutoff) {
		const summary = nodeStarting(at);
		if (summary !== undefined) {
			lines.push({
				seq: summary.start,
				span: summary.count,
				level: summary.level,
				text: summary.text,
			});
			at += summary.count;
			continue;
		}
		let end = at + 1;
		while (end < cutoff && nodeStarting(end) === undefined) end++;
		const run = end - at;
		if (run <= RAW_RUN_MAX) {
			for (let seq = at; seq < end; seq++) lines.push(rawLine(seq));
		} else {
			const markerEnd = end - RAW_RUN_MAX;
			lines.push({
				seq: at,
				span: 1,
				level: 0,
				text: `[messages ${at}..${markerEnd - 1} (${markerEnd - at} messages): not summarized yet]`,
			});
			for (let seq = markerEnd; seq < end; seq++) lines.push(rawLine(seq));
		}
		at = end;
	}
	for (let seq = cutoff; seq < messageCount; seq++) lines.push(rawLine(seq));

	const fitted = fitLines(lines, maxChars);
	return { lines: fitted.lines, text: fitted.text, omittedLines: fitted.omittedLines };
}

/**
 * The context shown to the summarizer: the summary lines before `before` (raw gaps appear only as markers). Fits
 * `contextChars` by dropping oldest lines.
 */
export function renderContext(nodes: readonly MemoryNode[], before: number, contextChars = CONTEXT_CHARS): string {
	const byNode = nodeMap(nodes);
	const lines: { seq: number; span: number; text: string }[] = [];
	const nodeStarting = (seq: number): MemoryNode | undefined => {
		for (let level = MAX_LEVEL; level >= 1; level--) {
			const span = spanOf(level);
			if (seq % span !== 0) continue;
			if (seq + span > before) continue;
			const found = byNode.get(nodeKey(level, seq / span));
			if (found !== undefined) return found;
		}
		return undefined;
	};
	let at = 0;
	while (at < before) {
		const summary = nodeStarting(at);
		if (summary !== undefined) {
			lines.push({ seq: summary.start, span: summary.count, text: summary.text });
			at += summary.count;
			continue;
		}
		let end = at + 1;
		while (end < before && nodeStarting(end) === undefined) end++;
		lines.push({
			seq: at,
			span: 1,
			text: `[${end - at} earlier messages without a summary]`,
		});
		at = end;
	}
	const rendered = lines.map((line) => `${line.seq}+${line.span}|${line.text}`);
	let total = rendered.reduce((sum, line) => sum + line.length + 1, 0);
	let start = 0;
	let marker = "";
	while (start < rendered.length - 1) {
		const candidate = start > 0 ? `[${start} earlier lines omitted]` : "";
		if (total + candidate.length + (candidate === "" ? 0 : 1) <= contextChars) {
			marker = candidate;
			break;
		}
		total -= rendered[start]!.length + 1;
		start++;
	}
	if (start > 0 && marker === "") marker = `[${start} earlier lines omitted]`;
	const text = [marker, ...rendered.slice(start)].filter((part) => part !== "").join("\n");
	if (text.length <= contextChars) return text;
	// One kept line may still exceed a tiny budget: keep the marker and the newest tail of the line.
	if (marker !== "") return `${marker}\n${text.slice(marker.length + 1).slice(-(contextChars - marker.length - 1))}`;
	return text.slice(text.length - contextChars);
}
