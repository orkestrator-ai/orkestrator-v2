/**
 * Where a project's coordination happens when the project is on another node
 * shown in the window's tree (a leaf): the command node's copy of the same
 * repository, when the window links repositories across machines and the
 * command node has one. This is the coordinator the leaf's coordinator gate
 * (`LeafModeCoordinatorGate`) leads to; navigation that is not a click on a
 * project of its own (cleanup leaving a deleted environment) goes there
 * directly rather than through the leaf.
 */

import type { NodeScope } from "@/lib/node-scope/node-scope";
import { windowScopeOf } from "@/lib/node-scope/window-scope";
import { repositoryHint } from "@/lib/federation/summaries";
import { coordinatorDefersToCommandNode, windowGroupingFor } from "./window-grouping";
import { openMachineWorkspace } from "./open-workspace";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { portalStore } from "@/lib/portal/portal-store";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";

/** The window's sidebar grouping, read outside React (`useWindowGrouping`). */
function currentWindowGrouping() {
  const phoneLayout =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
      : false;
  return windowGroupingFor(
    useUIChromeStore.getState().environmentSortMode,
    useMachineViewStore.getState().grouping,
    phoneLayout,
  );
}

export interface CommandNodeCoordinator {
  /** The command node's scope. */
  readonly commandScope: NodeScope;
  /** The command node's project for the same repository. */
  readonly projectId: string;
  readonly name: string;
}

/**
 * The command node's project that coordinates `projectId` of `scope`'s node,
 * or null when `scope` is not a leaf in the window's tree, the window's
 * grouping does not link repositories across machines, or the command node
 * has no copy of the repository.
 */
export function commandNodeCoordinatorFor(
  scope: NodeScope,
  projectId: string,
): CommandNodeCoordinator | null {
  if (scope.role !== "leaf") return null;
  if (!coordinatorDefersToCommandNode(currentWindowGrouping())) return null;
  const windowScope = windowScopeOf(scope);
  if (!windowScope) return null;
  let commandScope: NodeScope;
  try {
    commandScope = windowScope.commandScope();
  } catch {
    return null;
  }
  if (commandScope === scope || commandScope.disposed) return null;
  const project = scope
    .store(projectStore)
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  const hint = repositoryHint(project?.gitUrl);
  if (!hint) return null;
  const commandProject = commandScope
    .store(projectStore)
    .getState()
    .projects.find((candidate) => repositoryHint(candidate.gitUrl) === hint);
  if (!commandProject) return null;
  return { commandScope, projectId: commandProject.id, name: commandProject.name };
}

/**
 * Opens the command node's coordinator for `projectId` of `scope`'s node, as
 * the leaf gate's "Open the Coordinator on …" button does. Returns false,
 * doing nothing, when the project's coordination is not on the command node
 * (see `commandNodeCoordinatorFor`).
 */
export function openCommandNodeCoordinator(scope: NodeScope, projectId: string): boolean {
  const target = commandNodeCoordinatorFor(scope, projectId);
  if (!target) return false;
  target.commandScope.store(uiStore).getState().setProjectCollapsed(target.projectId, false);
  openMachineWorkspace({
    // Opening the command node's own project needs no portal id: the window
    // shows its own node for its command scope's id too.
    connectionId: portalStore.getState().selfId ?? target.commandScope.nodeId,
    projectId: target.projectId,
    boardTab: "coordinator",
    title: target.name,
  });
  return true;
}
