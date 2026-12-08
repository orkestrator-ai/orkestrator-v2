import { useEffect } from "react";
import { parseEnvironmentKey } from "@orkestrator/protocol/federation";
import { prefersReducedDataUse, whenIdle } from "@/lib/idle-preload";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { prefetchPaneLayout } from "@/lib/pane-layout-prefetch";
import { environmentStore } from "@/stores/environmentStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { uiStore } from "@/stores/uiStore";
import type { Environment } from "@/types";

/** How many environments' layouts are read ahead once the window is idle after boot. */
export const IDLE_PANE_LAYOUT_PREFETCH_COUNT = 3;

/** Whether the workspace would hydrate the environment's panes if it were opened now. */
function canHydratePanes(environment: Environment): boolean {
  if (environment.environmentType === "local") return Boolean(environment.worktreePath);
  return Boolean(environment.containerId) && environment.status === "running";
}

function activityTime(environment: Environment): number {
  const time = Date.parse(environment.lastActivityAt ?? environment.createdAt ?? "");
  return Number.isFinite(time) ? time : 0;
}

/**
 * The environments whose layouts to read ahead: the most recently used ones
 * on this node (the window's node-qualified recents, newest first), then the
 * most recently active, skipping the selected one (its own hydration is
 * already reading) and any whose panes would not hydrate yet.
 */
export function recentPaneLayoutPrefetchCandidates(
  environments: readonly Environment[],
  recentKeys: readonly string[],
  nodeId: string,
  selectedEnvironmentId: string | null,
  limit = IDLE_PANE_LAYOUT_PREFETCH_COUNT,
): string[] {
  const eligible = new Map(
    environments
      .filter(
        (environment) => environment.id !== selectedEnvironmentId && canHydratePanes(environment),
      )
      .map((environment) => [environment.id, environment]),
  );
  const chosen: string[] = [];
  for (const key of recentKeys) {
    if (chosen.length >= limit) return chosen;
    const ref = parseEnvironmentKey(key);
    if (!ref || ref.backendId !== nodeId || !eligible.has(ref.environmentId)) continue;
    if (!chosen.includes(ref.environmentId)) chosen.push(ref.environmentId);
  }
  const byActivity = Array.from(eligible.values()).sort(
    (a, b) => activityTime(b) - activityTime(a),
  );
  for (const environment of byActivity) {
    if (chosen.length >= limit) break;
    if (!chosen.includes(environment.id)) chosen.push(environment.id);
  }
  return chosen;
}

/**
 * Once per node scope, after the environments have loaded and the window is
 * idle, reads ahead the pane layouts of a few recently used environments
 * (ui-performance plan item 2004, NV-3), so keyboard and palette navigation
 * gets the prefetch that pointer intent gets on a sidebar row. A bounded
 * number of backend store reads; nothing visible changes.
 */
const prefetchedScopes = new WeakSet<NodeScope>();

export function useRecentPaneLayoutPrefetch(scope: NodeScope): void {
  useEffect(() => {
    if (prefersReducedDataUse() || prefetchedScopes.has(scope)) return;
    const environments = scope.store(environmentStore);
    let cancelIdle: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    const schedule = () => {
      if (cancelIdle || environments.getState().environments.length === 0) return;
      unsubscribe?.();
      unsubscribe = null;
      cancelIdle = whenIdle(() => {
        if (scope.disposed || prefetchedScopes.has(scope) || prefersReducedDataUse()) return;
        prefetchedScopes.add(scope);
        const candidates = recentPaneLayoutPrefetchCandidates(
          environments.getState().environments,
          useMachineViewStore.getState().recentKeys,
          scope.nodeId,
          scope.store(uiStore).getState().selectedEnvironmentId,
        );
        for (const environmentId of candidates) prefetchPaneLayout(environmentId, scope);
      });
    };
    unsubscribe = environments.subscribe(schedule);
    schedule();
    return () => {
      unsubscribe?.();
      cancelIdle?.();
    };
  }, [scope]);
}
