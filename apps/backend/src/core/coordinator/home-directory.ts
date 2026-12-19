import {
  toNodeProjectSummary,
  type NodeSummariesResult,
} from "@orkestrator/protocol/node-summaries";
import {
  buildRepositoryTree,
  orderMachines,
  repositoryLabel,
  repositoryOpenTarget,
  repositoryProjectList,
  shownMachineIds,
  type PortalLayout,
} from "@orkestrator/protocol/portal-layout";

/** Discovery and delivery use the same visibility and main selection rules. */
export function homeDirectory(
  layout: PortalLayout,
  { selfId, nodes }: NodeSummariesResult,
  local: readonly Record<string, unknown>[],
  profile: { displayName: string },
  filter: readonly string[],
) {
  const machines = orderMachines(
    [
      {
        backendId: selfId,
        connectionId: selfId,
        name: profile.displayName,
        projects: local.flatMap((row, index) => toNodeProjectSummary(selfId, row, index) ?? []),
        loaded: true,
      },
      ...nodes.map((node) => ({
        backendId: node.nodeId,
        connectionId: node.nodeId,
        name: node.view.displayName,
        projects: node.projects,
        // Only a summary from the node's latest read. One kept after a failed
        // refresh ("stale") or awaiting its reconnect read ("catching-up")
        // can still list a project the node, and a window's live scope of
        // it, already removed. Such a copy answers unavailable (no contact)
        // rather than being resolved; "degraded" missed only environments.
        loaded:
          node.available &&
          node.loadedAt !== null &&
          (node.freshness === "current" || node.freshness === "degraded"),
      })),
    ],
    layout,
    selfId,
  );
  const shown = shownMachineIds(machines, filter);
  for (const machine of machines) if (!machine.loaded) shown.delete(machine.connectionId);
  const list = repositoryProjectList(machines, shown, layout, selfId);
  return buildRepositoryTree(list.shown).map((entry) => {
    const members = entry.kind === "folder" ? entry.projects : [entry.project];
    const target = repositoryOpenTarget(members, selfId)!;
    return {
      key: entry.kind === "folder" ? entry.name : entry.project.id,
      label: entry.kind === "folder" ? repositoryLabel(entry.name) : entry.project.name,
      coordinator: {
        nodeId: target.machine.backendId,
        machine: target.machine.name,
        projectId: target.project.ref.projectId,
        role: "main" as const,
      },
    };
  });
}
