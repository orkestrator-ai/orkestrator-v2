/**
 * The calls that list, read and answer a node's action requests. Only the
 * approval dialogs make them, so they stay out of `portal-store.ts`, which the
 * shell loads at startup: with them comes the `node-mail` contract.
 */
import type { AgentsMdChange } from "@orkestrator/protocol/agents-md-orkestrator";
import type { AgentInteractionQuestionAnswer } from "@orkestrator/protocol/agent-interactions";
import { nodeMailClient } from "@orkestrator/protocol/contract/domains/node-mail";
import type { BackendId } from "@orkestrator/protocol/federation";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
import { backendClientOver } from "@/lib/node-scope/domains/invoke-over";
import { actionInvoke, type NodeActionRequestView } from "./portal-store";

function actionApi(owner?: BackendId) {
  return domainApi(backendClientOver(actionInvoke(owner)), nodeMailClient);
}

/**
 * A node's pending requests as sent: open records, unchecked. The window's
 * watcher checks each row on its own (`action-request-rows.ts`).
 */
export async function listNodeActionRequests(owner?: BackendId): Promise<unknown[]> {
  const value: unknown = await actionApi(owner).actionRequests({ pendingOnly: true });
  if (!Array.isArray(value)) throw new Error("Invalid pending approvals list.");
  return value;
}

/** One request as it stands, answered or not: what a lost answer has to be read from. */
export async function readNodeActionRequest(
  requestId: string,
  owner?: BackendId,
): Promise<(NodeActionRequestView & { approval?: { merge?: boolean } }) | null> {
  const requests: readonly unknown[] = await actionApi(owner).actionRequests({ requestId });
  return (
    (requests as NodeActionRequestView[]).find((entry) => entry.requestId === requestId) ?? null
  );
}

export async function resolveNodeActionRequest(
  requestId: string,
  decision: "approve" | "reject",
  /**
   * A copy request's final location and files, an AGENTS.md request's
   * entries, or a worker question's answers, as the user settled them.
   */
  approval?: {
    location?: string;
    paths?: string[];
    rememberFiles?: boolean;
    changes?: AgentsMdChange[];
    /** An AGENTS.md request: merge the pull request too, not only open it. */
    merge?: boolean;
    answers?: AgentInteractionQuestionAnswer[];
  },
  owner?: BackendId,
  /** The caller reads the end of a deletion that takes longer. */
  detach = false,
): Promise<NodeActionRequestView> {
  // The request is an open record (every key kept); `NodeActionRequestView` is its shape.
  return actionApi(owner).resolveActionRequest({
    requestId,
    decision,
    ...(approval ? { approval } : {}),
    ...(detach ? { detach } : {}),
  }) as Promise<unknown> as Promise<NodeActionRequestView>;
}
