/**
 * Explicit-owner actions on another node's resources, sent through the
 * command node (`invoke_on_node`), which routes them to the owner.
 *
 * Every action takes the concrete reference it was started with, so its
 * destination is captured when the user starts it — a later change of
 * focus, filter or selection cannot retarget it. The command names are the
 * node's ordinary ones. A lost answer is recorded by the command node as
 * outcome-unknown and surfaces as `OutcomeUnknownError`; it is never resent.
 * Start, stop, restart and fork load when first chosen (`federated-lifecycle.ts`).
 */

import { arrangeOnOwner } from "@/lib/portal/environment-work";
import { environmentsClient } from "@orkestrator/protocol/contract/domains/environments";
import type { BackendId, ProjectRef } from "@orkestrator/protocol/federation";
import type { PortalStore } from "@/lib/portal/portal-store";
import { routedBackendClient } from "@/lib/portal/routed-backend-client";
import { domainApi } from "@/lib/node-scope/domains/domain-api";

/** The `environments` domain on `backendId`, through the command node (plan item 7003). */
export function nodeEnvironments(portal: PortalStore, backendId: BackendId) {
  return domainApi(routedBackendClient(portal, backendId), environmentsClient);
}

/**
 * Persists a drag within one project of its node, in that node's own order.
 * `environmentIds` is the displayed order, sent only to an owner that
 * predates relative moves.
 */
export async function reorderFederatedEnvironments(
  portal: PortalStore,
  ref: ProjectRef,
  move: { activeId: string; overId: string; side: "before" | "after" },
  environmentIds: readonly string[] = [],
): Promise<void> {
  await arrangeOnOwner(
    nodeEnvironments(portal, ref.backendId),
    ref.projectId,
    move,
    environmentIds,
  );
}
