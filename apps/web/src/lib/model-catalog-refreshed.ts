import { hydrateAgentModelCatalogCache } from "@/lib/agent-model-catalog-cache";
import type { NodeScope } from "@/lib/node-scope/node-scope";

/**
 * A node's saved model lists changed: the user refreshed one in Settings, or
 * the node's backend downloaded one again. The detail is the node, or null for
 * the window's command node. Open pickers read their lists again.
 */
export const MODEL_CATALOG_REFRESHED_EVENT = "orkestrator:model-catalog-refreshed";

export function announceModelCatalogRefreshed(
  nodeId: string | null,
  dispatch: (event: Event) => unknown = (event) => window.dispatchEvent(event),
): void {
  dispatch(new CustomEvent(MODEL_CATALOG_REFRESHED_EVENT, { detail: nodeId }));
}

/** A null target means the window's command node. */
export function modelCatalogRefreshTargetsScope(event: Event, scope: NodeScope): boolean {
  const nodeId = (event as CustomEvent<string | null>).detail ?? null;
  return nodeId === null ? scope.role === "command" : scope.nodeId === nodeId;
}

/** Read `scope`'s changed lists into its store, then let its open pickers follow. */
export async function adoptChangedModelCatalog(scope: NodeScope): Promise<void> {
  // The backend has just refreshed: read the lists without asking it to check.
  await hydrateAgentModelCatalogCache({ scope, seed: false });
  if (scope.disposed) return;
  announceModelCatalogRefreshed(scope.role === "command" ? null : scope.nodeId);
}
