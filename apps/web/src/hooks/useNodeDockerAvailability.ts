import { useEffect, useState } from "react";
import type { DockerAvailability } from "@orkestrator/protocol/docker-availability";
import { createLogger, formatLogError } from "@/lib/logger";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createDockerSkillsApi } from "@/lib/backend/docker-skills";
import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import type { NodeScope } from "@/lib/node-scope/node-scope";

const log = createLogger("web.node-scope");

/** How often a shown node's Docker daemon is probed, as the window probes its own. */
export const IN_TREE_DOCKER_POLL_INTERVAL_MS = 60_000;

interface NodeDockerStatus {
  available: boolean | null;
  checkFailed: boolean;
}
const INITIAL_DOCKER_STATUS: NodeDockerStatus = { available: null, checkFailed: false };

interface NodeDockerAnswer extends NodeDockerStatus {
  scope: NodeScope;
  activation?: object | null;
}

/**
 * The node's Docker daemon, probed on its own scope: `true`/`false`, or
 * `null` until the first answer (and after a failed read, which says nothing
 * about Docker). The window's own probe is the command node's.
 *
 * The repeat probe is the node's read coordinator's (`startCoordinatedPoll`):
 * none while the window is hidden, one on its return once the interval has
 * passed. An unchanged answer keeps the state, so it re-renders nothing.
 */
export function useNodeDockerAvailability(
  scope: NodeScope,
  active = true,
  activation?: object | null,
): boolean | null {
  return useNodeDockerStatus(scope, active, activation).available;
}

export function useNodeDockerStatus(
  scope: NodeScope,
  active = true,
  activation?: object | null,
): NodeDockerStatus {
  // Kept with its scope, so one node's answer never shows for another.
  const [answer, setAnswer] = useState<NodeDockerAnswer | null>(null);
  useEffect(() => {
    if (!active || scope.disposed) return;
    let current = true;
    // This run's last answer: an equal one is not set again.
    let last: boolean | null | undefined;
    const publish = (available: boolean | null) => {
      if (!current || available === last) return;
      last = available;
      setAnswer({ scope, activation, available, checkFailed: available === null });
    };
    const probe = () =>
      backendApiForScope(scope, createDockerSkillsApi, backend)
        .checkDocker()
        .then(
          (result: DockerAvailability | null) => {
            // A malformed or failed refresh cannot overturn a known daemon state.
            if (typeof result?.available === "boolean") publish(result.available);
            else if (last === undefined) publish(null);
          },
          (error: unknown) => {
            if (!current) return;
            log.warn("service.failed", { service: "docker-probe", error: formatLogError(error) });
            if (last === undefined) publish(null);
          },
        );
    void probe();
    const stopPoll = startCoordinatedPoll({
      resource: "node-docker-availability",
      target: scope.nodeId,
      intervalMs: IN_TREE_DOCKER_POLL_INTERVAL_MS,
      read: probe,
      scope,
    });
    return () => {
      current = false;
      stopPoll();
    };
  }, [activation, active, scope]);
  return active && answer?.scope === scope && answer.activation === activation
    ? answer
    : INITIAL_DOCKER_STATUS;
}
