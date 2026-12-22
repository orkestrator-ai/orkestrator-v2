/** Pure repository ordering and selection shared by the sidebar and Orkestrator. */
import type { PortalLayout } from "./portal-layout.js";
import {
  MAX_SUMMARY_PROJECTS,
  toNodeProjectSummary,
  type NodeSummariesResult,
  type NodeProjectSummary,
} from "./node-summaries.js";
import {
  buildProjectTree,
  flattenProjectTree,
  type ProjectTreeEntry,
} from "./project-arrangement.js";
import { normalizeProjectFolderName } from "./project-folders.js";

interface RepositoryMachine {
  connectionId: string;
  backendId: string;
  projects: readonly NodeProjectSummary[];
}

/**
 * The machines a filter shows: `filter` names the selected machines; an empty
 * filter, or one naming no known machine, shows them all.
 */
export function shownMachineIds(
  machines: readonly Pick<RepositoryMachine, "connectionId">[],
  filter: readonly string[],
): Set<string> {
  const known = machines.map((machine) => machine.connectionId);
  const selected = known.filter((id) => filter.includes(id));
  return new Set(selected.length > 0 ? selected : known);
}

/**
 * `stored` with every entry of `defaults` it lacks, each placed right after
 * the entry that precedes it in `defaults` (or first, when nothing does).
 * Stored entries keep their order, including ones `defaults` no longer has.
 */
export function mergeOrder(stored: readonly string[], defaults: readonly string[]): string[] {
  const result = [...stored];
  const present = new Set(stored);
  let anchor = -1;
  for (const id of defaults) {
    if (present.has(id)) {
      anchor = result.indexOf(id);
      continue;
    }
    anchor += 1;
    result.splice(anchor, 0, id);
    present.add(id);
  }
  return result;
}

/** The command node first, then every other machine in the order given. */
export function defaultMachineOrder(
  machines: readonly Pick<RepositoryMachine, "connectionId">[],
  commandNodeId: string | null,
): string[] {
  const ids = machines.map((machine) => machine.connectionId);
  if (!commandNodeId || !ids.includes(commandNodeId)) return ids;
  return [commandNodeId, ...ids.filter((id) => id !== commandNodeId)];
}

/** Every machine's entry in the stored machine order, plus any not stored yet. */
export function machineOrder(
  machines: readonly Pick<RepositoryMachine, "connectionId">[],
  layout: Pick<PortalLayout, "machineOrder">,
  commandNodeId: string | null,
): string[] {
  return mergeOrder(layout.machineOrder, defaultMachineOrder(machines, commandNodeId));
}

/** `machines` in the stored machine order. */
export function orderMachines<M extends RepositoryMachine>(
  machines: readonly M[],
  layout: Pick<PortalLayout, "machineOrder">,
  commandNodeId: string | null,
): M[] {
  const position = new Map(
    machineOrder(machines, layout, commandNodeId).map((id, index) => [id, index]),
  );
  return [...machines].sort(
    (left, right) =>
      (position.get(left.connectionId) ?? Number.MAX_SAFE_INTEGER) -
      (position.get(right.connectionId) ?? Number.MAX_SAFE_INTEGER),
  );
}

/** One project in a merged list, with the folder or group it sits under there. */
export interface MergedProject<M extends RepositoryMachine> {
  /** The node-qualified project key; also its drag id. */
  id: string;
  name: string;
  folder: string | null;
  machine: M;
  project: NodeProjectSummary;
}

/** A machine's projects in its own sidebar order, folders kept together. */
function machineProjectsInOrder<M extends RepositoryMachine>(machine: M): NodeProjectSummary[] {
  return flattenProjectTree(
    buildProjectTree([...machine.projects].sort((left, right) => left.order - right.order)),
  );
}

function projectsByKey<M extends RepositoryMachine>(
  machines: readonly M[],
): Map<string, MergedProject<M>> {
  const byKey = new Map<string, MergedProject<M>>();
  for (const machine of machines) {
    for (const project of machine.projects) {
      byKey.set(project.key, {
        id: project.key,
        name: project.name,
        folder: normalizeProjectFolderName(project.folder),
        machine,
        project,
      });
    }
  }
  return byKey;
}

export interface MergedList<M extends RepositoryMachine> {
  /** The whole stored order this list was built from, hidden entries included. */
  full: string[];
  /** The shown projects, in order. */
  shown: MergedProject<M>[];
}

/**
 * Every machine's projects in one list (`projectOrder`, last arranged by the
 * retired "by project" list), which the repository order defaults to.
 * `machines` are all known machines in machine order; `shownIds` are those
 * whose projects are shown (connected and not filtered out). Until the user
 * arranges the list, the command node's projects come first and the others
 * follow in machine order.
 */
export function mergedProjectList<M extends RepositoryMachine>(
  machines: readonly M[],
  shownIds: ReadonlySet<string>,
  layout: Pick<PortalLayout, "projectOrder" | "projectFolders">,
  commandNodeId: string | null,
): MergedList<M> {
  const first = machines.filter((machine) => machine.backendId === commandNodeId);
  const defaults = [
    ...first,
    ...machines.filter((machine) => machine.backendId !== commandNodeId),
  ].flatMap((machine) => machineProjectsInOrder(machine).map((project) => project.key));
  const full = mergeOrder(layout.projectOrder, defaults);
  const byKey = projectsByKey(machines);
  const shown: MergedProject<M>[] = [];
  for (const id of full) {
    const entry = byKey.get(id);
    if (!entry || !shownIds.has(entry.machine.connectionId)) continue;
    shown.push(
      Object.hasOwn(layout.projectFolders, id)
        ? { ...entry, folder: normalizeProjectFolderName(layout.projectFolders[id]) }
        : entry,
    );
  }
  return { full, shown };
}

/**
 * The repository list: the same projects, grouped by the repository their own
 * machine reports, in the default project order until the user arranges them.
 */
export function repositoryProjectList<M extends RepositoryMachine>(
  machines: readonly M[],
  shownIds: ReadonlySet<string>,
  layout: Pick<PortalLayout, "projectOrder" | "projectFolders" | "repositoryOrder">,
  commandNodeId: string | null,
): MergedList<M> {
  const everything = mergedProjectList(
    machines,
    new Set(machines.map((machine) => machine.connectionId)),
    layout,
    commandNodeId,
  );
  // The default project order: a folder's members sit together.
  const defaults = flattenProjectTree(buildProjectTree(everything.shown)).map(
    (project) => project.id,
  );
  const full = mergeOrder(layout.repositoryOrder, defaults);
  const byKey = projectsByKey(machines);
  const shown: MergedProject<M>[] = [];
  for (const id of full) {
    const entry = byKey.get(id);
    if (!entry || !shownIds.has(entry.machine.connectionId)) continue;
    shown.push({ ...entry, folder: entry.project.repositoryHint ?? null });
  }
  return { full, shown };
}

/** Shorten a repository hint by dropping only its host, preserving every namespace. */
export function repositoryLabel(hint: string): string {
  const parts = hint.split("/");
  return parts.length > 2 ? parts.slice(1).join("/") : hint;
}

/** Repository hints are identities, not user-entered folder names. */
export function buildRepositoryTree<M extends RepositoryMachine>(
  projects: readonly MergedProject<M>[],
): ProjectTreeEntry<MergedProject<M>>[] {
  const entries: ProjectTreeEntry<MergedProject<M>>[] = [];
  const groups = new Map<string, Extract<ProjectTreeEntry<MergedProject<M>>, { kind: "folder" }>>();
  for (const project of projects) {
    const name = project.folder;
    if (!name) {
      entries.push({ kind: "project", project });
      continue;
    }
    const existing = groups.get(name);
    if (existing) existing.projects.push(project);
    else {
      const entry = { kind: "folder" as const, name, key: name, projects: [project] };
      groups.set(name, entry);
      entries.push(entry);
    }
  }
  return entries;
}

/** What a repository group's heading opens: the command node's project, else the first shown. */
export function repositoryOpenTarget<M extends RepositoryMachine>(
  group: readonly MergedProject<M>[],
  commandNodeId: string | null,
): MergedProject<M> | null {
  return group.find((member) => member.machine.backendId === commandNodeId) ?? group[0] ?? null;
}

function homeMachines(
  layout: PortalLayout,
  { selfId, nodes }: NodeSummariesResult,
  local: readonly Record<string, unknown>[],
  profile: { displayName: string },
) {
  return orderMachines(
    [
      {
        backendId: selfId,
        connectionId: selfId,
        name: profile.displayName,
        projects: local.flatMap((row, index) => toNodeProjectSummary(selfId, row, index) ?? []),
        loaded: true,
        truncated: false,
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
        truncated: node.projects.length >= MAX_SUMMARY_PROJECTS,
      })),
    ],
    layout,
    selfId,
  );
}

type HomeMachine = ReturnType<typeof homeMachines>[number];

function homeProjects(
  machines: readonly HomeMachine[],
  shown: ReadonlySet<string>,
  layout: PortalLayout,
  selfId: NodeSummariesResult["selfId"],
  activityKnown: boolean,
) {
  const list = repositoryProjectList(machines, shown, layout, selfId);
  return buildRepositoryTree(list.shown).map((entry) => {
    const members = entry.kind === "folder" ? entry.projects : [entry.project];
    // A copy on a machine that cannot be reached is chosen only when no other is left.
    const reachable = members.filter((member) => member.machine.loaded);
    const target = repositoryOpenTarget(reachable.length ? reachable : members, selfId)!;
    return {
      /** Whether the chosen coordinator's machine answered its latest read. */
      reachable: reachable.length > 0,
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

/** Mention suggestions, discovery and delivery use the same visibility and main selection rules. */
export function homeDirectory(
  layout: PortalLayout,
  summaries: NodeSummariesResult,
  local: readonly Record<string, unknown>[],
  profile: { displayName: string },
  filter: readonly string[],
  /** Whether `local` rows carry coordinator activity (`get_projects` with it). */
  activityKnown = false,
) {
  const machines = homeMachines(layout, summaries, local, profile);
  const shown = shownMachineIds(machines, filter);
  for (const machine of machines) if (!machine.loaded) shown.delete(machine.connectionId);
  return homeProjects(machines, shown, layout, summaries.selfId, activityKnown).map(
    ({ copies, project }) => ({ copies, project }),
  );
}

/**
 * `homeDirectory` without leaving anything out: machines that are offline or
 * whose latest read failed stay listed, with the projects last known on
 * them. For answers that must say what they could not reach. Never a
 * delivery target by itself: check `reachable` first.
 */
export function homeFleet(
  layout: PortalLayout,
  summaries: NodeSummariesResult,
  local: readonly Record<string, unknown>[],
  profile: { displayName: string },
  filter: readonly string[],
) {
  const machines = homeMachines(layout, summaries, local, profile);
  const shown = shownMachineIds(machines, filter);
  return {
    machines: machines
      .filter((machine) => shown.has(machine.connectionId))
      .map(({ backendId, name, loaded, truncated, projects }) => ({
        nodeId: backendId,
        machine: name,
        local: backendId === summaries.selfId,
        reachable: loaded,
        /** It has more projects than its summary lists. */
        truncated,
        projects,
      })),
    projects: homeProjects(machines, shown, layout, summaries.selfId, false),
  };
}
