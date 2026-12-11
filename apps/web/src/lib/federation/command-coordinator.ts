/**
 * Finds the matching repository's Coordinator when a leaf environment
 * is cleaned up. The router uses the window's command scope or, from a
 * directly connected desktop leaf, the device's saved controller connection.
 */

import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { cleanupCoordinatorNavigation } from "@/lib/node-scope/desktop-connections";
import { defineScopedService } from "@/lib/node-scope/scoped-service";
import { windowScopeOf } from "@/lib/node-scope/window-scope";
import { coordinatorDefersToCommandNode, windowGroupingFor } from "./window-grouping";
import { openMachineWorkspace } from "./open-workspace";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { environmentDeletionFailure, repositoryHint } from "@orkestrator/protocol/node-summaries";
import { environmentStore } from "@/stores/environmentStore";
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

/** Find an in-tree leaf's repository on the window's own node. */
export function commandNodeCoordinatorFor(
  scope: NodeScope,
  projectId: string,
): CommandNodeCoordinator | { loading: NodeScope } | null {
  if (scope.disposed || scope.role !== "leaf") return null;
  if (!coordinatorDefersToCommandNode(currentWindowGrouping())) return null;
  const commandScope = windowScopeOf(scope)
    ?.nodeScopes.get()
    .find((node) => node.role === "command");
  if (!commandScope || commandScope.disposed) return null;
  const hint = repositoryHint(
    scope.store(projectStore).getState().getProjectById(projectId)?.gitUrl,
  );
  if (!hint) return null;

  const projects = commandScope.store(projectStore).getState();
  const match = projects.projects.find((candidate) => repositoryHint(candidate.gitUrl) === hint);
  if (match) return { commandScope, projectId: match.id, name: match.name };
  if (!projects.hasLoaded && (projects.isLoading || !projects.error))
    return { loading: commandScope };
  return null;
}

function openCommandNodeCoordinator(target: CommandNodeCoordinator): void {
  target.commandScope.store(uiStore).getState().setProjectCollapsed(target.projectId, false);
  openMachineWorkspace({
    connectionId: portalStore.getState().selfId ?? target.commandScope.nodeId,
    projectId: target.projectId,
    boardTab: "coordinator",
    title: target.name,
  });
}

const cleanupHandoff = defineScopedService("cleanup-coordinator-handoff", () => {
  let pending: { environmentId: string; stop: () => void } | undefined;
  return {
    set(environmentId: string, stop: () => void) {
      pending?.stop();
      pending = { environmentId, stop };
    },
    cancel(environmentId: string) {
      if (pending?.environmentId !== environmentId) return;
      pending.stop();
      pending = undefined;
    },
    stop() {
      pending?.stop();
      pending = undefined;
    },
  };
});

export function cancelCleanupCoordinatorHandoff(scope: NodeScope, environmentId: string): void {
  if (!scope.disposed) scope.service(cleanupHandoff).instance?.cancel(environmentId);
}

/**
 * Move cleanup to the matching Coordinator. A pending lookup first leaves
 * the teardown view for its own project so the window stays usable. Its
 * continuation is tied to that exact selection, including the selected tab.
 */
export function handOffEnvironmentCleanup(
  scope: NodeScope,
  environmentId: string,
  projectId: string,
  projectHome: boolean | undefined,
  leaveForProject: () => void,
): boolean {
  if (projectHome || scope.disposed || !coordinatorDefersToCommandNode(currentWindowGrouping())) {
    return false;
  }
  const windowScope = windowScopeOf(scope);
  const ui = scope.store(uiStore);
  if (!windowScope || ui.getState().selectedEnvironmentId !== environmentId) return false;

  const target = commandNodeCoordinatorFor(scope, projectId);
  // A directly bound leaf cannot reach its controller through the portal
  // workspace API. Electron can use a verified connection saved on this device.
  const portal = portalStore.getState();
  const desktop =
    scope.role === "command" && (!portal.loaded || portal.status?.mode === "leaf")
      ? cleanupCoordinatorNavigation()
      : null;
  const hint = desktop
    ? repositoryHint(scope.store(projectStore).getState().getProjectById(projectId)?.gitUrl)
    : undefined;
  if (!target && !hint) return false;
  if (target && !("loading" in target)) {
    openCommandNodeCoordinator(target);
    return true;
  }

  leaveForProject();
  const selection = windowScope.selection.get();
  const { projectSelectionRevision, projectBoardTab } = ui.getState();
  const handoff = scope.service(cleanupHandoff).instance;
  if (!handoff) return true;
  let active = true;
  const cancel = () => {
    if (active) handoff.cancel(environmentId);
  };
  const stopSelection = windowScope.selection.subscribe(cancel);
  const stopUi = ui.subscribe((state) => {
    if (
      state.projectSelectionRevision !== projectSelectionRevision ||
      state.projectBoardTab !== projectBoardTab
    ) {
      cancel();
    }
  });
  const stopEnvironment = scope.store(environmentStore).subscribe((state, previous) => {
    if (state.environments === previous.environments) return;
    const failure = (environments: typeof state.environments) => {
      const environment = environments.find((candidate) => candidate.id === environmentId);
      return environment ? environmentDeletionFailure(environment) : null;
    };
    const error = failure(state.environments);
    if (error && error !== failure(previous.environments)) cancel();
  });
  const finish = () => {
    if (!active) return;
    const next = commandNodeCoordinatorFor(scope, projectId);
    if (next && "loading" in next) return;
    cancel();
    if (next && windowScope.selection.get() === selection) openCommandNodeCoordinator(next);
  };
  const stopProjects = target?.loading.store(projectStore).subscribe(finish);
  handoff.set(environmentId, () => {
    active = false;
    stopSelection();
    stopUi();
    stopEnvironment();
    stopProjects?.();
  });
  if (target) {
    finish();
  } else if (hint && desktop) {
    void desktop
      .find(hint)
      .then(async (destination) => {
        if (!active) return;
        cancel();
        if (
          destination &&
          windowScope.selection.get() === selection &&
          coordinatorDefersToCommandNode(currentWindowGrouping())
        ) {
          await desktop.open(destination.connectionId, destination.projectId);
        }
      })
      .catch(cancel);
  }
  return true;
}

/** Consume the destination in a fresh desktop window once. Reload uses its persisted selection. */
export function openInitialCleanupCoordinator(): void {
  if (!window.orkestratorDesktopIdentity) return;
  const url = new URL(window.location.href);
  const projectId = new URLSearchParams(url.hash.slice(1)).get("coordinatorProject");
  if (!projectId || projectId.length > 256) return;
  url.hash = "";
  window.history.replaceState(window.history.state, "", url);
  const scope = getWindowScope().commandScope();
  const ui = scope.store(uiStore).getState();
  ui.setProjectCollapsed(projectId, false);
  ui.selectProject(projectId);
  ui.setProjectBoardTab("coordinator");
}
