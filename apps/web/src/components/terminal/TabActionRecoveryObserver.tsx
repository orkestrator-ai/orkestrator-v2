import { useTabActionRecovery } from "@/hooks/useTabActionRecovery";
import type { NodeScope } from "@/lib/node-scope/node-scope";

/** Mounts the tab-action recovery observer for a terminal container. */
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
