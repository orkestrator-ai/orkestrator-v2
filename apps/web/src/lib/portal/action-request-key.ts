import type { NodeActionRequestView } from "./portal-store";

/**
 * What the approval dialog needs at startup. The watcher and its row parsers
 * (`action-requests.ts`) load after first paint.
 */
export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";

/** One request across every owner: the owner's identity and its request ID. */
export function actionKey(request: Pick<NodeActionRequestView, "owner" | "requestId">): string {
  return JSON.stringify([request.owner, request.requestId]);
}
