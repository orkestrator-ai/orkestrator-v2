import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { inKnownTileOrder } from "./machine-order";

/** Mirrors `nodes/node-setup-approvals.ts` on the backend. */
export type SetupApprovalNodeStatus =
  "approved" | "no-project" | "not-connected" | "outcome-unknown" | "needs-update" | "failed";

export interface SetupApprovalNodeResult {
  nodeId: string;
  nodeName: string;
  status: SetupApprovalNodeStatus;
  projectIds: string[];
  error?: string;
}

/**
 * Approve a project's setup commands on every machine the command node
 * controls that has the project. `nodeId` and `projectId` name the copy the
 * user is looking at; the command node finds the others by repository.
 */
export async function approveSetupCommandsOnNodes(
  nodeId: string,
  projectId: string,
  hash: string,
): Promise<{ nodes: SetupApprovalNodeResult[] }> {
  // The web's own status union; the definition reads `status` as a string a newer node may extend.
  const answer = (await portalNodesApi().approve_setup_commands_on_nodes({
    nodeId,
    projectId,
    hash,
  })) as { nodes: SetupApprovalNodeResult[] };
  if (!Array.isArray(answer?.nodes)) return answer;
  // Answered in registry order; the results are listed where the machine tiles are.
  return { ...answer, nodes: inKnownTileOrder(answer.nodes, (node) => node.nodeId) };
}
