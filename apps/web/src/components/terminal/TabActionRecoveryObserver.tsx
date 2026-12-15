import { useTabActionRecovery } from "@/hooks/useTabActionRecovery";
import type { NodeScope } from "@/lib/node-scope/node-scope";

/**
 * Mounts the tab-action recovery observer for a terminal container. Loaded
 * on demand by `TerminalContainer.view`, so the observer and its tab-action
 * client stay off the renderer's startup graph.
 */
export function TabActionRecoveryObserver({
  scope,
  environmentId,
  active,
}: {
  scope: NodeScope;
  environmentId: string;
  active: boolean;
}) {
  useTabActionRecovery(scope, environmentId, active);
  return null;
}
