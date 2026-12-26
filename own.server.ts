// The server-local memory database contract: session-scoped methods the remote store delegates to, plus `forget`
// called when a session is removed for good. Server code only; never served to a person or a worker.

import { method, nul, obj, SessionId, union } from "@earendil-works/pi-roam/v1";
import {
	CaptureFields,
	CaptureResult,
	DateAnswer,
	DateFields,
	MemoryState,
	NodeJobSchema,
	PutNodeFields,
	PutNodeResult,
	SetErrorFields,
	StateFields,
	ViewAnswer,
	ViewFields,
	ZoomAnswer,
	ZoomFields,
} from "./own.ts";
import { memoryPlugin } from "./plugin.ts";

/** The memory database object, served on the server's Chord host. */
export const MemoryDb = memoryPlugin.local("db", {
	version: 1,
	params: {},
	members: {
		status: method(obj({ session: SessionId, ...StateFields }), MemoryState),
		capture: method(obj({ session: SessionId, ...CaptureFields }), CaptureResult),
		view: method(obj({ session: SessionId, ...ViewFields }), ViewAnswer),
		zoom: method(obj({ session: SessionId, ...ZoomFields }), ZoomAnswer),
		date: method(obj({ session: SessionId, ...DateFields }), DateAnswer),
		nextNode: method(obj({ session: SessionId, ...StateFields }), union([NodeJobSchema, nul()])),
		putNode: method(obj({ session: SessionId, ...PutNodeFields }), PutNodeResult),
		setError: method(obj({ session: SessionId, ...SetErrorFields }), MemoryState),
		/** Removes every message, node and state of a session removed for good. Safe to repeat. */
		forget: method(obj({ session: SessionId }), nul()),
	},
});
