/** `pipelines` events. Browser-safe. */
import * as Schema from "effect/Schema";
import { defineEvent } from "../../event.js";
import { pipelinesDomain } from "./domain.js";

/**
 * A leaf has a board launch waiting for `controllerId` to admit it
 * (`collect_ticket_launch_requests`). The name starts with `node-` so the
 * command node's event stream from the leaf carries it
 * (`NODE_SUMMARY_EVENT_PREFIXES`). Ids only: the command node collects the
 * launch itself.
 */
export const TICKET_LAUNCH_REQUESTED_EVENT = "node-ticket-launch-requested";

export const ticketLaunchRequestedEvent = defineEvent({
  domain: pipelinesDomain,
  name: TICKET_LAUNCH_REQUESTED_EVENT,
  payload: Schema.Struct({ controllerId: Schema.String }),
});

export const PIPELINES_EVENTS = [ticketLaunchRequestedEvent] as const;
