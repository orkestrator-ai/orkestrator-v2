/** `node-mail` events. Browser-safe. */
import * as Schema from "effect/Schema";
import { defineEvent } from "../../event.js";
import { nodeMailDomain } from "./domain.js";

/** Mail is waiting in this node's outbox for `controllerId`. */
export const nodeOutboxReadyEvent = defineEvent({
  domain: nodeMailDomain,
  name: "node-outbox-ready",
  payload: Schema.Struct({ controllerId: Schema.String }),
});

/**
 * An agent's turn on this node ended, or started again beside its background
 * work. The environment may read `working` throughout (that work, or another
 * tab), so no resource change says it. A command node whose coordinator waits
 * on the agent looks at it now; one that predates the event does on its sweep.
 *
 * `completedTabId` is proof rather than a hint: that tab's turn ended with every
 * coordinator request delivered to it, and no goal follows it up. By the time
 * the command node reads the tab it may be working again.
 */
export const nodeWorkerTurnChangedEvent = defineEvent({
  domain: nodeMailDomain,
  name: "node-worker-turn-changed",
  payload: Schema.Struct({
    environmentId: Schema.String,
    completedTabId: Schema.optionalKey(Schema.String),
  }),
});

/** The node action requests changed; `pending` counts the open ones. */
export const nodeActionRequestsChangedEvent = defineEvent({
  domain: nodeMailDomain,
  name: "node-action-requests-changed",
  payload: Schema.Struct({ pending: Schema.Finite }),
});

export const NODE_MAIL_EVENTS = [
  nodeOutboxReadyEvent,
  nodeWorkerTurnChangedEvent,
  nodeActionRequestsChangedEvent,
] as const;
