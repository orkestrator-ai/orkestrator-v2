import { displayedEnvironmentActivity } from "@orkestrator/protocol/environment-activity-order";
import {
  useDockerAvailability,
  useDockerAvailabilityReady,
} from "@/contexts/DockerAvailabilityContext";
import { resolveEnvironmentAgentActivity } from "@/lib/environment-agent-activity";
import { useAgentActivityStore } from "@/stores/agentActivityStore";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import type { Environment } from "@/types";

/**
 * Whether Docker may be running. Until its first answer the recorded status
 * stands: the window no longer hides behind an overlay while it is checked
 * (UI-performance item 2002), and a running container must not flash as
 * stopped. Actions still wait for the answer.
 */
export function useDockerNotKnownDown(): boolean {
  const dockerAvailable = useDockerAvailability();
  const dockerReady = useDockerAvailabilityReady();
  return dockerAvailable || !dockerReady;
}

/** The running gate of one of this window's environments. */
export function isEnvironmentRunning(
  environment: Pick<Environment, "environmentType" | "status"> | undefined,
  dockerNotKnownDown: boolean,
): boolean {
  return (
    environment?.environmentType === "local" ||
    (dockerNotKnownDown && environment?.status === "running")
  );
}

/** The activity and running gate shared by sidebar rows, titles, and search. */
export function useEnvironmentDisplayActivity(environment: Environment | undefined) {
  const dockerNotKnownDown = useDockerNotKnownDown();
  const activity = useAgentActivityStore((state) =>
    environment
      ? resolveEnvironmentAgentActivity(
          environment,
          state.containerStates,
          state.containerStateUpdatedAt,
        )
      : "idle",
  );
  const activeBuild = useBuildPipelineStore((state) =>
    environment ? state.activeBuildEnvironmentIds.has(environment.id) : false,
  );
  // Pipeline sessions need not project agent activity onto their environment.
  // The sidebar's activity sort applies the same derivation to every row.
  return {
    displayedActivityState: displayedEnvironmentActivity(activity, activeBuild),
    isRunning: isEnvironmentRunning(environment, dockerNotKnownDown),
  };
}
