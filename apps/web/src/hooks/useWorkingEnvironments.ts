import { useCallback, useMemo } from "react";
import { environmentHasDeletionTombstone } from "@orkestrator/protocol/node-summaries";
import {
  isNodeEnvironmentWorking,
  localEnvironmentMarkerFacts,
} from "@/components/environments/environment-row-facts";
import { isEnvironmentRowWorking } from "@/components/environments/environment-row-model";
import { displayedActivityResolver } from "@/lib/environment-activity-sort";
import type { EnvironmentWorking } from "@/lib/federation/aggregate";
import { useAgentActivityStore } from "@/stores/agentActivityStore";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useSidebarActionStore } from "@/stores/sidebarActionStore";
import type { Environment } from "@/types";
import { isEnvironmentRunning, useDockerNotKnownDown } from "./useEnvironmentDisplayActivity";

/**
 * Which of this window's `environments` are working: the ones whose row
 * (`EnvironmentItem`) shows the turning ring, from the same stores and by the
 * same rule: an action in flight from this client (`sidebarActionStore`) shows
 * a spinner instead of the ring. The set keeps its identity while its members
 * are the same, so an activity report that starts or stops nothing changes no
 * count.
 */
export function useWorkingEnvironmentIds(
  environments: readonly Environment[],
): ReadonlySet<string> {
  const runtimeStates = useAgentActivityStore((state) => state.containerStates);
  const runtimeUpdatedAt = useAgentActivityStore((state) => state.containerStateUpdatedAt);
  const activeBuilds = useBuildPipelineStore((state) => state.activeBuildEnvironmentIds);
  const deletingEnvironments = useEnvironmentStore((state) => state.deletingEnvironments);
  const deletingStartedAt = useEnvironmentStore((state) => state.deletingStartedAt);
  const pending = useSidebarActionStore((state) => state.pending);
  const dockerNotKnownDown = useDockerNotKnownDown();
  const members = useMemo(() => {
    const activityOf = displayedActivityResolver(runtimeStates, runtimeUpdatedAt, activeBuilds);
    return environments
      .filter((environment) =>
        isEnvironmentRowWorking(
          localEnvironmentMarkerFacts(environment, {
            deleting:
              deletingEnvironments.has(environment.id) ||
              environmentHasDeletionTombstone(environment),
            deletingStartedAt: deletingStartedAt.get(environment.id),
            busy: pending.has(environment.id),
            activity: activityOf(environment),
            running: isEnvironmentRunning(environment, dockerNotKnownDown),
          }),
        ),
      )
      .map((environment) => environment.id)
      .sort()
      .join("\n");
  }, [
    environments,
    runtimeStates,
    runtimeUpdatedAt,
    activeBuilds,
    deletingEnvironments,
    deletingStartedAt,
    pending,
    dockerNotKnownDown,
  ]);
  return useMemo(() => new Set(members ? members.split("\n") : []), [members]);
}

/**
 * Whether a row of any machine shows the turning ring. This window's own rows
 * are decided by `boundWorkingIds`, since they can know more than their
 * summary; without it, and for other machines, by the summary their row draws.
 */
export function useEnvironmentWorking(boundWorkingIds?: ReadonlySet<string>): EnvironmentWorking {
  const pending = useSidebarActionStore((state) => state.pending);
  return useCallback<EnvironmentWorking>(
    (machine, environment) =>
      machine.bound && boundWorkingIds
        ? boundWorkingIds.has(environment.ref.environmentId)
        : isNodeEnvironmentWorking(machine, environment, pending.has(environment.key)),
    [boundWorkingIds, pending],
  );
}
