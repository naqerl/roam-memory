// The memory tools kind (`naqerl.memory.tools`): whether the session's agents get the memory tools
// (`naqerl__memory__tools__view`, `__zoom`, `__date`, `__refresh`), one switch each. The plugin seeds one in Pi, so
// every session has them unless a place hides it or a nearer one overrides it. Data only: every facet imports it.

import type { IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { memoryPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations.
export { messages } from "./messages.ts";

/** The memory tools' switches, in the order Settings shows them. */
export const MEMORY_SWITCHES = ["view", "zoom", "date", "refresh"] as const;

/** The memory tools: one switch per tool; Use gives the agents those switched on. */
export const MemoryToolsKind = memoryPlugin.thing("tools", toolSwitches(MEMORY_SWITCHES, "Memory"));

/** A memory tools thing's id. */
export type MemoryToolsId = IdOf<typeof MemoryToolsKind>;
