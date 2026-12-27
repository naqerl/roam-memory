## [0.1.0]

### Added

- First version: persistent recursive summary memory per conversation, an ordered memory view in every request's prompt, and the `view`, `zoom`, `date` and `refresh` tools.

## [Unreleased]

### Changed

- Once the memory holds messages, every request sends the memory view and only the current turn (plus the previous completed exchange while it fits 16,000 bytes) instead of the whole growing raw transcript: a `beforeRequest` hook of the generation task replays every `pi.system` entry into one leading system message and drops the old raw history for that request only. Stored entries, compaction and its summary request are untouched; with an empty memory the request is unchanged.
