/**
 * Start, stop, restart and fork on another node, under the rules of
 * `federated-actions.ts`. They go through the owner's durable work commands,
 * which recover a lost answer by reading the same request; an owner that
 * predates them is answered with its legacy command (`environment-work.ts`).
 * Loaded when the user first chooses one.
 */

import { launchOnOwner, runSingle } from "@/lib/portal/environment-work";
import { dockerClient } from "@orkestrator/protocol/contract/domains/docker";
import type { EnvironmentRef } from "@orkestrator/protocol/federation";
import type { PortalStore } from "@/lib/portal/portal-store";
import { routedBackendClient } from "@/lib/portal/routed-backend-client";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
import { nodeEnvironments } from "./federated-actions";

/** A restart stops, then starts again, as a container's Restart does on its own machine. */
export async function powerFederatedEnvironment(
  portal: PortalStore,
  ref: EnvironmentRef,
  action: "start" | "stop" | "restart",
): Promise<void> {
  const owner = nodeEnvironments(portal, ref.backendId);
  await runSingle(owner, action, ref.environmentId, action === "start");
}

/**
 * The owner accepts fork and startup together.
 */
export async function forkFederatedEnvironment(
  portal: PortalStore,
  ref: EnvironmentRef,
  environmentType: "local" | "containerized",
): Promise<{ environmentId: string; projectId: string; name: string }> {
  if (environmentType === "containerized") {
    const docker = await domainApi(
      routedBackendClient(portal, ref.backendId),
      dockerClient,
    ).checkDocker();
    if (!docker.available) throw new Error("Docker is unavailable on the owning machine");
  }
  const fork = await launchOnOwner(nodeEnvironments(portal, ref.backendId), environmentType, {
    kind: "fork",
    environmentId: ref.environmentId,
  });
  return { environmentId: fork.id, projectId: fork.projectId, name: fork.name };
}
