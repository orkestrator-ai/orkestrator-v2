import {
  repositoryHint,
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
  /** Whether `local` rows carry coordinator activity (`get_projects` with it). */
  activityKnown = false,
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
      copies: members.map(({ machine, project }) => ({
        machine: machine.name,
        local: machine.backendId === selfId,
        activityKnown: machine.backendId === selfId && activityKnown,
        project,
      })),
      project: {
        key: entry.kind === "folder" ? entry.name : entry.project.id,
        label: entry.kind === "folder" ? repositoryLabel(entry.name) : entry.project.name,
        coordinator: {
          nodeId: target.machine.backendId,
          machine: target.machine.name,
          projectId: target.project.ref.projectId,
          role: "main" as const,
        },
      },
    };
  });
}

/**
 * Whether the project an owning backend holds now is still the one a
 * directory key named. The command node resolves keys from cached summaries,
 * so a project whose repository changed in place under the same id must not
 * receive work meant for the old repository: a repository key must match the
 * project's current repository, and a project key (no repository) must name
 * this project and the project must still have no repository.
 */
export function projectMatchesDirectoryKey(
  project: { id: string; gitUrl?: unknown },
  key: string,
): boolean {
  const hint = repositoryHint(project.gitUrl);
  if (hint) return hint === key;
  try {
    const parsed: unknown = JSON.parse(key);
    return (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[1] === "project" &&
      parsed[2] === project.id
    );
  } catch {
    return false;
  }
}
