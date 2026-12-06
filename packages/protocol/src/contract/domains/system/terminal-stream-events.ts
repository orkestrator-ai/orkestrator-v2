/**
 * `set_terminal_stream_events` replaces the event names one terminal-only
 * event stream carries, on the open connection (efficiency finding G-2). It
 * mirrors `push_set_subscriptions`: the gateway that holds the stream answers
 * it, and only a call made with the credential that opened the stream may
 * change it. A caller with no stream (an in-process or IPC caller) is
 * answered `refused`.
 *
 * The stream's id arrives as its first frame, `gateway.terminal-stream`
 * (`GATEWAY_TERMINAL_STREAM_EVENT`). A backend that predates the command
 * sends no id and answers the command `unknown-command`; the client then
 * replaces the stream to change its filter, as before
 * (docs/architecture/version-compatibility.md, Register).
 *
 * `revision` orders the calls for one stream: the gateway applies a call only
 * when its revision is above the last one it applied, and answers `stale`
 * otherwise, so a reordered request can never undo a newer filter.
 *
 * The name, bounds and result type live in `gateway-event-stream.ts`, so the
 * renderer's transport can use them without loading Effect Schema.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { SET_TERMINAL_STREAM_EVENTS_COMMAND } from "../../../gateway-event-stream.js";
import { defineCommand } from "../../command.js";
import { systemDomain } from "./domain.js";

export const SetTerminalStreamEventsResultSchema = Schema.Struct({
  status: Schema.Literals(["applied", "stale", "refused"]),
  reason: Schema.optionalKey(Schema.Literals(["unknown-stream", "invalid", "unavailable"])),
}).annotate({ identifier: "SetTerminalStreamEventsResult" });

export const setTerminalStreamEventsCommand = defineCommand({
  domain: systemDomain,
  name: SET_TERMINAL_STREAM_EVENTS_COMMAND,
  since: 2,
  // A window reaches a leaf's terminals through a grant, like the stream.
  access: "workspace",
  read: false,
  args: Schema.Struct({
    streamId: Schema.String,
    revision: Schema.Finite,
    // Exact `terminal-output-<sessionId>` names; never empty.
    events: Schema.Array(Schema.String),
  }),
  result: SetTerminalStreamEventsResultSchema,
  critical: [],
});
