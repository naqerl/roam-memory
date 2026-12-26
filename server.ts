// The memory plugin on the server: the tools kind's switches, the plugin's own Chord tables behind the local
// `MemoryDb` object, the session-worker `MemoryStore` remote (admitted only for a worker, scoped to its session), and
// cleanup of a session's rows when the sessions plugin removes it for good.

import { allow, constant, defineFacet, deny, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { MEMORY_SWITCHES, MemoryToolsKind } from "./contract.ts";
import { MemoryDb } from "./own.server.ts";
import { MemoryStore } from "./own.ts";
import { memoryPlugin } from "./plugin.ts";
import { serveMemoryDb } from "./store.ts";

/** The memory tools' switches, a value per thing (`switchesValue`). */
const MemorySwitches = memoryPlugin.thingValue(MemoryToolsKind, "switches", switchesValue(MEMORY_SWITCHES));

export default defineFacet((host, self) => {
	serveToolSwitches(host, MemoryToolsKind, MEMORY_SWITCHES, MemorySwitches);
	serveMemoryDb(host);
	self.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(MemoryDb, {})).forget({ session }, ctx);
	});
	host.serve(
		MemoryStore,
		(_params, _principal, { session }, workerSelf) => {
			const db = workerSelf.get(MemoryDb, {});
			return {
				status: (args, ctx) => db.status({ ...args, session }, ctx),
				capture: (args, ctx) => db.capture({ ...args, session }, ctx),
				view: (args, ctx) => db.view({ ...args, session }, ctx),
				zoom: (args, ctx) => db.zoom({ ...args, session }, ctx),
				date: (args, ctx) => db.date({ ...args, session }, ctx),
				nextNode: (args, ctx) => db.nextNode({ ...args, session }, ctx),
				putNode: (args, ctx) => db.putNode({ ...args, session }, ctx),
				setError: (args, ctx) => db.setError({ ...args, session }, ctx),
			};
		},
		{ admit: workerOnly },
	);
});

/** Admits a session's worker with its session; anyone else is denied: memory belongs to the session's agents. */
function workerOnly(_params: object, principal: PiRoamPrincipal) {
	return constant(
		principal.kind === "worker" ? allow({ session: principal.session }) : deny("memory: a session's worker only"),
	);
}
