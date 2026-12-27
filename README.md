# Memory

Persistent, recursive summary memory for each Pi Roam conversation: an ordered tree of summaries over the whole
conversation, injected into the prompt before every request, with tools to read, open, date and refresh it.

It gives Roam the equivalent of pi-optchat's memory tree without touching Roam's compaction: once the memory holds
messages, every request sends the rendered view and only the current turn instead of the whole growing raw
transcript, and this plugin keeps a durable, zoomable record of everything that fell out. Roam's own compaction still
works alongside.

## What it does

- **Captures** committed transcript entries after every answered run (`afterRun` hook -> `naqerl.memory.task`):
  people's and subagents' inputs, assistant replies and tool calls, tool results, and handoffs as notes. Roam's
  `pi.compaction` and `pi.system` entries are skipped so summaries are not duplicated.
- **Summarizes** the oldest eligible blocks with the conversation's own model: every 8 adjacent messages become one
  summary line (at most 512 bytes), and every 8 adjacent summaries become one line at the next level. Only complete
  blocks wholly before the newest 8 raw messages are summarized. A summary request reuses the prompt adapted from
  pi-optchat's `COMPACT` system prompt and retry loop (up to 5 tries, too-long/length/tool-call/empty retries, and a
  cut-to-512-bytes fallback).
- **Injects** a `memory` prompt section before every request: the ordered view `id+n|text` (existing summaries as
  large lines, unsummarized gaps as markers or clipped raw lines, the newest 8 messages raw), up to 14,000
  characters. A compaction or restart never removes the thread from the model's view.
- **Trims the request** in a `beforeRequest` hook of the generation task (that request only; stored entries are never
  changed): when the conversation's memory holds messages, the model is sent the system prompt as the latest request
  rendered it (every `pi.system` entry replayed in order, so the current prompt sections - the rendered `<memory>`
  view among them - and the current tools lead as one system message), the previous completed exchange only if it
  fits 16,000 UTF-8 bytes (`PREVIOUS_EXCHANGE_BYTES` in `request.ts`; 0 turns keeping it off), and everything from the
  last `user` message to the end (the current turn's assistant and tool results stay paired and in order). With an
  empty memory, and whenever the kept messages would orphan a tool result, the request is left unchanged. The rules
  are the pure `memoryRequestMessages` in `request.ts`; Durable's compaction summary request is a different task with
  its own hooks and is not touched.
- **Serves tools** in code mode under `naqerl__memory__tools`:
  - `view({ maxChars? })` — the ordered view with lines and state;
  - `zoom({ id, span?, offset?, limit? })` — `span: 1` opens an original message (paged); a summary span
    (`8`, `64`, ...) opens its 8 child parts;
  - `date({ id })` — when a message was said (timestamp, ISO date, entry id, kind);
  - `refresh({ maxNodes? })` — capture new entries and build up to 16 summaries now; clears an earlier summarizer
    error when it succeeds.
- **Stores** per `(session, conversation)` in the plugin's own server Chord tables (`states`, `messages`, `nodes`).
  Only that session's worker is admitted to its `MemoryStore`; rows are purged when the session is removed.
  Memory survives worker restarts and server restarts.

## Settings

- Enable **Code mode** and the **Memory** tool switches (Settings -> Memory, or the session's Memory tools thing).
  The switches are `view`, `zoom`, `date`, `refresh`; all are seeded on in Pi unless a place hides them or a nearer
  setting overrides them.
- Keep the built-in **Context** plugin's `search` and `read` tools on: memory gives the ordered compressed view and
  targeted zooms, while `context`'s history tools search and page the exact original transcript. `handoff` is
  optional. The request only carries the current turn, so a model that needs an older detail reads it through `view`
  and `zoom` (or `context`'s `search` and `read`), never from the prompt.
- Roam compaction works alongside this plugin. A sensible default is to leave compaction on and set
  `keepRecentTokens` large enough for the working set (for example 32k-64k); per conversation you can override with
  the sessions `pi__sessions__session__configure` tool (`compaction` settings on the agent thing). This plugin does
  not depend on compaction settings because it captures raw entries before compaction can drop them from the
  request.

## Limits and notes

- The prompt section shows at most 14,000 characters of the view; older lines are omitted with a marker, and the
  agent can call `view` with up to 60,000 characters or `zoom` into a line.
- Leaves summarize up to 8 messages at a time; the tree supports 8 levels (`8^8 = 16,777,216` messages). At most 4
  summaries are built per run; `refresh` can build up to 16.
- Stored message text is capped at 100,000 characters; longer messages are truncated with a notice. `zoom(span: 1)`
  reads that stored copy; Roam's `context` `read` tool can read the original transcript entry in full.
- Summaries are generated by the conversation's current model with a single user prompt; reasoning options are not
  forced, so the provider's default applies. Summarizer errors are recorded in the view's `lastError` and retried on
  the next after-run task or `refresh`.
- The local server object (`MemoryDb`) is internal and never exposed to people or workers; workers only reach their
  own session through `MemoryStore`.
- The request rewrite changes only the messages of that one request; the stored transcript is untouched, so Roam's
  entries, the `context` history tools and compaction still see the whole raw history.
- Compaction thresholds are estimated on the raw stored context, not on the rewritten request: Roam still compacts
  the transcript at the model's context window even though each request is small. A compaction does not lose the
  thread - the view lives in the plugin's store and the next baseline restates the `<memory>` section.
- A mid-run steer (a `user` message placed inside a run) starts a new current turn, so the messages of the same run
  before it are the "previous exchange" and are kept only while they fit the cap; the memory view still lists them
  (clipped) and `zoom` reads them in full.
- All providers now get one leading system message (the same replay providers without mid-conversation system
  messages already did); prompt cache warming re-checks that the conversation still starts with the request it warmed
  and declines once requests are rewritten, so no warming refresh is sent for such conversations.

## Development

```sh
cd ~/src/roam-memory
npm run check   # tsc, biome, pi-roam plugin check
npm test        # pure + harness tests; no live model is called
```

`node_modules` points at `~/src/roam-schedule-prompt/node_modules` on this tight disk; `npm install` would fetch the
same Pi Roam toolchain.
