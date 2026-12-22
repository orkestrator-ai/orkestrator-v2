/**
 * The portal sidebar's cross-machine order.
 *
 * The command node stores where machines and their projects sit
 * (`@orkestrator/protocol/portal-layout`); this module turns that stored
 * order and the machines' own orders into what the sidebar shows (the
 * machine tiles, the repository list, compact), and a drag back into the next
 * stored order. The repository list's environment order is in
 * `environment-list.ts`. Everything here is pure.
 *
 * - Anything the stored order does not name yet (a new machine, a new
 *   project) goes after whatever precedes it in the default order, so the
 *   command node comes first and every other machine's projects follow below
 *   it, each in its own machine's order with its folders intact.
 * - A machine that is not connected, or filtered out, keeps its entries: a
 *   drag only rearranges the entries that are shown, in the slots they
 *   occupy, so hidden projects return to where they were.
 */

import { MAX_PORTAL_LAYOUT_ENTRIES, type PortalLayout } from "@orkestrator/protocol/portal-layout";
import type { CoordinatorActivityState } from "@orkestrator/protocol/coordinator-activity";
import { parseProjectKey } from "@orkestrator/protocol/federation";
import {
  buildProjectTree,
  type ProjectTreeEntry,
  type ProjectArrangement,
} from "@/lib/project-folders";
import type { MachineView } from "./aggregate";
import {
  buildRepositoryTree,
  machineOrder,
  mergeOrder,
  mergedProjectList,
  repositoryProjectList,
  type MergedProject as Member,
  type MergedList as List,
} from "@orkestrator/protocol/portal-layout";
export { buildRepositoryTree, machineOrder, mergeOrder, mergedProjectList, repositoryProjectList };
export {
  defaultMachineOrder,
  orderMachines,
  repositoryLabel,
  repositoryOpenTarget,
} from "@orkestrator/protocol/portal-layout";
export type MergedProject = Member<MachineView>;
export type MergedList = List<MachineView>;

/**
 * `full` with the entries of `shownNext` rearranged, in that order, into the
 * slots the shown entries occupy. Every other entry keeps its slot. Entries of
 * `shownNext` that `full` lacks go at the end.
 */
export function placeShown(full: readonly string[], shownNext: readonly string[]): string[] {
  const shown = new Set(shownNext);
  const queue = [...shownNext];
  const result: string[] = [];
  for (const id of full) result.push(shown.has(id) ? queue.shift()! : id);
  return Array.from(new Set([...result, ...queue]));
}

/** Moves `activeId` to where `overId` is, or null for a no-op drop. */
export function moveEntry(
  ids: readonly string[],
  activeId: string,
  overId: string,
): string[] | null {
  if (activeId === overId) return null;
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from === -1 || to === -1) return null;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, activeId);
  return next;
}

/** Projects of a machine that is not connected are hidden from the merged lists. */
export function isMachineShown(machine: MachineView): boolean {
  return machine.bound || machine.transport === "connected";
}

/** Its summaries are complete, so a missing project really is gone. */
function isMachineComplete(machine: MachineView): boolean {
  return isMachineShown(machine) && !machine.truncated && machine.loadedAt !== null;
}

/** Machines in the command node's registry order, so which one is this window's never moves it. */
export function registryOrder<M extends MachineView>(
  machines: readonly M[],
  registry: readonly string[],
): M[] {
  const position = new Map(registry.map((id, index) => [id, index]));
  return [...machines].sort(
    (left, right) =>
      (position.get(left.connectionId) ?? Number.MAX_SAFE_INTEGER) -
      (position.get(right.connectionId) ?? Number.MAX_SAFE_INTEGER),
  );
}

/**
 * `items` as the Settings machine lists show them: the command node always
 * first, then the stored machine order. Every other list of machines uses
 * `inTileOrder`. Anything the stored order does
 * not name yet goes after whatever precedes it in `items`.
 */
export function inMachineOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  stored: readonly string[],
  commandNodeId: string | null,
): T[] {
  const position = new Map(mergeOrder(stored, items.map(idOf)).map((id, index) => [id, index]));
  const rank = (item: T) => {
    const id = idOf(item);
    return id === commandNodeId ? -1 : (position.get(id) ?? Number.MAX_SAFE_INTEGER);
  };
  return [...items].sort((left, right) => rank(left) - rank(right));
}

/**
 * `items` in the order the machine tiles show their machines, for every menu
 * and picker that lists machines: the stored machine order, the command node
 * wherever the user put it. A machine the stored order does not name yet goes
 * where its tile does, after whatever precedes it in the registry
 * (`registryIds`, which the command node leads). Items of one machine keep
 * their order, and items of a machine the registry does not know go last.
 */
export function inTileOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string | null | undefined,
  stored: readonly string[],
  commandNodeId: string | null,
  registryIds: readonly string[],
): T[] {
  const registry = registryIds.filter((id) => id !== commandNodeId);
  const position = new Map(
    mergeOrder(stored, commandNodeId ? [commandNodeId, ...registry] : registry).map((id, index) => [
      id,
      index,
    ]),
  );
  const rank = (item: T) => position.get(idOf(item) ?? "") ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort((left, right) => rank(left) - rank(right));
}

/** The next stored machine order after dragging one shown machine (a tile, or a Settings row) onto another. */
export function arrangeMachines(
  machines: readonly Pick<MachineView, "connectionId">[],
  shown: readonly Pick<MachineView, "connectionId">[],
  layout: Pick<PortalLayout, "machineOrder">,
  commandNodeId: string | null,
  activeId: string,
  overId: string,
): string[] | null {
  const next = moveEntry(
    shown.map((machine) => machine.connectionId),
    activeId,
    overId,
  );
  if (!next) return null;
  const known = new Set(machines.map((machine) => machine.connectionId));
  // A forgotten machine's entry goes with it.
  return bounded(
    placeShown(machineOrder(machines, layout, commandNodeId), next).filter((id) => known.has(id)),
  );
}

/** Drops entries of forgotten machines and of projects their (complete) machine no longer has. */
function prune(ids: readonly string[], machines: readonly MachineView[]): string[] {
  const byId = new Map<string, MachineView>(
    machines.map((machine) => [machine.backendId, machine]),
  );
  const existing = new Set(machines.flatMap((machine) => machine.projects.map((p) => p.key)));
  return ids.filter((id) => {
    const ref = parseProjectKey(id);
    const machine = ref ? byId.get(ref.backendId) : undefined;
    if (!machine) return false;
    return existing.has(id) || !isMachineComplete(machine);
  });
}

function bounded(ids: string[]): string[] {
  return ids.length > MAX_PORTAL_LAYOUT_ENTRIES ? ids.slice(0, MAX_PORTAL_LAYOUT_ENTRIES) : ids;
}

/**
 * The next stored repository order after a drag, or null for a no-op.
 * A project's group is its repository, so a drop that would move it into
 * another group is a no-op.
 */
export function repositoryArrangementUpdate(
  list: MergedList,
  machines: readonly MachineView[],
  arrangement: ProjectArrangement | null,
): Pick<PortalLayout, "repositoryOrder"> | null {
  if (!arrangement || Object.keys(arrangement.folders).length > 0) return null;
  return {
    repositoryOrder: bounded(prune(placeShown(list.full, arrangement.projectIds), machines)),
  };
}

/**
 * The default project list or the repository list, with the tree of folders
 * (or repository groups) it is drawn as; compact draws the repository tree.
 */
export function mergedProjectView(
  machines: readonly MachineView[],
  shownIds: ReadonlySet<string>,
  mode: "project" | "repository",
  layout: Pick<PortalLayout, "projectOrder" | "projectFolders" | "repositoryOrder">,
  commandNodeId: string | null,
): { list: MergedList; tree: ProjectTreeEntry<MergedProject>[] } {
  const list =
    mode === "project"
      ? mergedProjectList(machines, shownIds, layout, commandNodeId)
      : repositoryProjectList(machines, shownIds, layout, commandNodeId);
  return {
    list,
    tree: mode === "repository" ? buildRepositoryTree(list.shown) : buildProjectTree(list.shown),
  };
}

/** Follow the click target. Project ids alone are only unique within a node. */
export function repositoryCoordinatorActivity(
  opens: MergedProject,
  bound: ReadonlyMap<string, CoordinatorActivityState>,
): CoordinatorActivityState | null {
  const { machine, project } = opens;
  if (machine.bound) return bound.get(project.ref.projectId) ?? null;
  if (
    machine.transport !== "connected" ||
    machine.freshness === "stale" ||
    machine.freshness === "catching-up"
  ) {
    return null;
  }
  return project.coordinatorActivity ?? null;
}

/**
 * The colour of a repository's home tile: the command node's while it has a
 * copy of the repository, shown or not, else that of the machine the heading
 * opens the coordinator on.
 */
export function repositoryTileColor(
  commandNode: MachineView | undefined,
  repository: string,
  opens: MergedProject | null,
): string | undefined {
  const onCommandNode = commandNode?.projects.some(
    (project) => project.repositoryHint === repository,
  );
  return (onCommandNode ? commandNode : opens?.machine)?.colorToken;
}

/**
 * The icon on a repository's home tile: the command node's for its copy of the
 * repository, shown or not. A repository the command node has no copy of takes
 * the first icon in machine order, so it does not lose its icon to the house.
 */
export function repositoryIcon(
  machines: readonly MachineView[],
  commandNode: MachineView | undefined,
  repository: string,
): string | undefined {
  const copies = (machine: MachineView) =>
    machine.projects.filter((project) => project.repositoryHint === repository);
  if (commandNode && copies(commandNode).length > 0) {
    return copies(commandNode).find((project) => project.icon)?.icon ?? undefined;
  }
  for (const machine of machines) {
    const icon = copies(machine).find((project) => project.icon)?.icon;
    if (icon) return icon;
  }
  return undefined;
}
