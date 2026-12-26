import type { NodeActionRequestView } from "./portal-store";

/**
 * What the approval dialog needs before its watcher and row parsers
 * (`action-requests.ts`) have loaded.
 */
export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";

/** One request across every owner: the owner's identity and its request ID. */
export function actionKey(request: Pick<NodeActionRequestView, "owner" | "requestId">): string {
  return JSON.stringify([request.owner, request.requestId]);
}
