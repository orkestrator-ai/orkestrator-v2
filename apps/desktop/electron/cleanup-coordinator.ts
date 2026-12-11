import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import type { CommandHandoverDeps } from "./command-handover.js";

/** A directly bound leaf can use only controllers this device can reach with its own credentials. */
export async function findCleanupCoordinator(
  {
    currentConnectionId,
    connectionIdOf,
    invokeOn,
  }: Pick<CommandHandoverDeps, "currentConnectionId" | "connectionIdOf" | "invokeOn">,
  hint: string,
): Promise<{ connectionId: string; projectId: string } | null> {
  const status = await invokeOn<NodeStatus>(currentConnectionId, "get_node_status");
  if (status.mode !== "leaf") return null;
  const controllerIds = new Set([
    ...status.controllers
      .filter((controller) => controller.controllerId === status.mostRecentControllerId)
      .map((controller) => controller.controllerId),
    ...status.controllers.map((controller) => controller.controllerId),
  ]);
  for (const controllerId of controllerIds) {
    const connectionId = connectionIdOf(controllerId);
    if (!connectionId || connectionId === currentConnectionId) continue;
    const projects = await invokeOn<Array<{ id: string; gitUrl?: string }>>(
      connectionId,
      "get_projects",
    ).catch(() => null);
    const match = Array.isArray(projects)
      ? projects.find((project) => repositoryHint(project?.gitUrl) === hint)
      : undefined;
    if (match) return { connectionId, projectId: match.id };
  }
  return null;
}
