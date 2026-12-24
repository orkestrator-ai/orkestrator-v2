import { useCallback } from "react";
import { shownMachineIds, type MachineView } from "@/lib/federation/aggregate";
import { repositoryGroupKey } from "@/lib/federation/environment-list";
import { sidebarFolderKey, useMachineViewStore } from "@/stores/machineViewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { useMachineViews } from "./useMachineViews";

/** Where the repository list keeps a repository's collapsed state. */
export function repositoryCollapseKey(groupKey: string): string {
  return sidebarFolderKey("repository", groupKey);
}

/** Expands a repository and clears a filter that hides the project’s machine. */
export function expandMachineProject(
  machines: readonly MachineView[],
  machine: MachineView,
  projectId: string,
): void {
  const project = machine.projects.find((entry) => entry.ref.projectId === projectId);
  if (!project) return;
  const views = useMachineViewStore.getState();
  if (!shownMachineIds(machines, views.machineFilter).has(machine.connectionId)) {
    views.setMachineFilter([]);
  }
  views.setFolderKeyCollapsed(repositoryCollapseKey(repositoryGroupKey(project)), false);
}

export function useExpandMachineProject(): (machine: MachineView, projectId: string) => void {
  const machines = useMachineViews();
  return useCallback(
    (machine: MachineView, projectId: string) => expandMachineProject(machines, machine, projectId),
    [machines],
  );
}

/**
 * Selects another machine's project in the sidebar, as choosing one of this
 * machine's projects in the search does: it is recorded as recently used, its
 * repository is expanded, a machine filter that hides it is cleared, and its
 * repository heading is highlighted and scrolled into view (the list hides a
 * machine that is not connected, so its projects have no heading to
 * highlight until it reconnects). Nothing is opened, and nothing is written
 * to the machine or to this window's workspace stores.
 *
 * Sorted by activity, or in compact, the sidebar shows the repository list,
 * where the heading is, for as long as the project stays highlighted. The
 * user's own choice, which every client shares, is left as it is.
 */
export function revealMachineProject(
  machines: readonly MachineView[],
  machine: MachineView,
  projectId: string,
): void {
  const project = machine.projects.find((entry) => entry.ref.projectId === projectId);
  if (!project) return;
  expandMachineProject(machines, machine, projectId);
  const views = useMachineViewStore.getState();
  views.recordRecent([project.key]);
  const byActivity = useUIChromeStore.getState().environmentSortMode === "activity";
  views.revealProject(project.key, {
    ...(byActivity ? { sortMode: "project" } : {}),
    ...(views.grouping === "compact" ? { grouping: "repository" } : {}),
  });
}

export function useRevealMachineProject(): (machine: MachineView, projectId: string) => void {
  const machines = useMachineViews();
  return useCallback(
    (machine: MachineView, projectId: string) => revealMachineProject(machines, machine, projectId),
    [machines],
  );
}
