/**
 * Cleanup leaving another node's environment goes to its project's
 * coordinator: the command node's copy of the repository where the window
 * links repositories across machines, not the leaf's own coordinator.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { portalStore } from "@/lib/portal/portal-store";
import {
  activateProjectForEnvironmentCleanup,
  startEnvironmentCleanupSelectionSync,
} from "@/lib/environment-cleanup-selection";
import { environmentStore } from "@/stores/environmentStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import {
  bindWindowSelectionPersistence,
  readStoredWindowSelection,
} from "@/stores/windowSelectionStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";
import { commandNodeCoordinatorFor, openInitialCleanupCoordinator } from "./command-coordinator";

const GIT_URL = "git@github.com:acme/app.git";

const initialPortal = portalStore.getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialUI = appCommandStore(uiStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();
const initialViews = useMachineViewStore.getState();
const initialChrome = useUIChromeStore.getState();
const initialIdentity = window.orkestratorDesktopIdentity;
const initialOrkestrator = window.orkestrator;
const initialUrl = window.location.href;
const cleanups: Array<() => void> = [];
const openedScopes: NodeScope[] = [];

function project(id: string, gitUrl = GIT_URL): Project {
  return {
    id,
    name: id,
    order: 0,
    addedAt: "2026-12-01T00:00:00Z",
    gitUrl,
    localPath: `/work/${id}`,
  };
}

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "leaf-env",
    projectId: "leaf-project",
    name: "feature",
    branch: "feature",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-12-01T00:00:00Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    ...overrides,
  } as Environment;
}

function openLeaf(projects: Project[] = [project("leaf-project")]): NodeScope {
  const scope = getWindowScope().open({
    role: "leaf",
    client: new FakeNodeClient({ nodeId: "bk_leaf" as BackendId }),
  });
  openedScopes.push(scope);
  scope.store(projectStore).getState().setProjects(projects);
  return scope;
}

/** The leaf's environment is the window's selection, as from the sidebar. */
function selectLeafEnvironment(leaf: NodeScope, env = environment()): void {
  leaf.store(environmentStore).setState({ environments: [env] });
  useRemoteWorkspaceStore.getState().hold(leaf.nodeId);
  leaf.store(uiStore).getState().selectProjectAndEnvironment(env.projectId, env.id);
}

beforeEach(() => {
  const commandId = getWindowScope().commandScope().nodeId;
  portalStore.store.setState({ selfId: commandId });
  appCommandStore(projectStore)
    .getState()
    .setProjects([project("command-project")]);
  useMachineViewStore.setState({ grouping: "repository" });
  useUIChromeStore.setState({ environmentSortMode: "project" });
});

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  window.orkestrator = initialOrkestrator;
  window.orkestratorDesktopIdentity = initialIdentity;
  window.history.replaceState(null, "", initialUrl);
  for (const scope of openedScopes.splice(0)) scope.dispose();
  getWindowScope().select(null);
  portalStore.store.setState(initialPortal, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(uiStore).setState(initialUI, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
  useMachineViewStore.setState(initialViews, true);
  useUIChromeStore.setState(initialChrome, true);
});

describe("commandNodeCoordinatorFor", () => {
  test("names the command node's copy of a leaf project's repository", () => {
    const leaf = openLeaf();
    expect(commandNodeCoordinatorFor(leaf, "leaf-project")).toMatchObject({
      commandScope: getWindowScope().commandScope(),
      projectId: "command-project",
    });
  });

  test("compact links repositories as the repository list does", () => {
    useMachineViewStore.setState({ grouping: "compact" });
    expect(commandNodeCoordinatorFor(openLeaf(), "leaf-project")).toMatchObject({
      projectId: "command-project",
    });
  });

  test("is null sorted by activity, where machines are not linked", () => {
    useUIChromeStore.setState({ environmentSortMode: "activity" });
    expect(commandNodeCoordinatorFor(openLeaf(), "leaf-project")).toBeNull();
  });

  test("is null when the command node has no copy of the repository", () => {
    appCommandStore(projectStore).setState({
      projects: [project("other", "git@github.com:acme/other.git")],
    });
    expect(commandNodeCoordinatorFor(openLeaf(), "leaf-project")).toBeNull();
  });

  test("is null for the command node's own projects", () => {
    expect(
      commandNodeCoordinatorFor(getWindowScope().commandScope(), "command-project"),
    ).toBeNull();
  });

  test("is null for a leaf project with no known repository", () => {
    const leaf = openLeaf([{ ...project("leaf-project"), gitUrl: "" }]);
    expect(commandNodeCoordinatorFor(leaf, "leaf-project")).toBeNull();
  });
});

describe("leaving a leaf environment for cleanup", () => {
  test("opens the command node's coordinator, not the leaf's", () => {
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);
    expect(getWindowScope().selection.get()?.nodeId).toBe(leaf.nodeId);

    expect(activateProjectForEnvironmentCleanup("leaf-env", leaf)).toBe(true);

    const command = getWindowScope().commandScope();
    expect(getWindowScope().selection.get()).toMatchObject({
      nodeId: command.nodeId,
      projectId: "command-project",
      environmentId: null,
    });
    const commandUI = command.store(uiStore).getState();
    expect(commandUI.selectedProjectId).toBe("command-project");
    expect(commandUI.projectBoardTab).toBe("coordinator");
    // The leaf no longer shows the deleted environment, nor its project.
    expect(leaf.store(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(leaf.store(uiStore).getState().selectedProjectId).toBeNull();
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
  });

  test("routes a disappearing environment through the store subscriber", () => {
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);
    cleanups.push(startEnvironmentCleanupSelectionSync(leaf));
    leaf.store(environmentStore).getState().removeEnvironment("leaf-env");

    expect(getWindowScope().selection.get()).toEqual({
      nodeId: getWindowScope().commandScope().nodeId,
      projectId: "command-project",
      environmentId: null,
    });
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
  });

  test.each([
    "matching project",
    "confirmed absence",
    "manual navigation",
    "tab change",
    "load failure",
  ] as const)("handles a cleanup tombstone while command projects load: %s", (outcome) => {
    const commandProjects = appCommandStore(projectStore);
    commandProjects.setState({ projects: [], hasLoaded: false, isLoading: true });
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);
    cleanups.push(startEnvironmentCleanupSelectionSync(leaf));

    leaf.store(environmentStore).getState().updateEnvironment("leaf-env", {
      lifecycleOperation: "deleting",
      deletionRequestedAt: "2026-12-01T00:00:00Z",
    });
    expect(getWindowScope().selection.get()).toEqual({
      nodeId: leaf.nodeId,
      projectId: "leaf-project",
      environmentId: null,
    });

    if (outcome === "manual navigation") {
      leaf.store(uiStore).getState().selectProjectAndEnvironment("leaf-project", "another-env");
    } else if (outcome === "tab change") {
      leaf.store(uiStore).getState().setProjectBoardTab("kanban");
    } else if (outcome === "load failure") {
      commandProjects.setState({ isLoading: false, error: "projects unavailable" });
    }
    commandProjects
      .getState()
      .setProjects(outcome === "confirmed absence" ? [] : [project("command-project")]);

    if (outcome === "matching project") {
      expect(getWindowScope().selection.get()).toEqual({
        nodeId: getWindowScope().commandScope().nodeId,
        projectId: "command-project",
        environmentId: null,
      });
      expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    } else {
      expect(getWindowScope().selection.get()).toEqual({
        nodeId: leaf.nodeId,
        projectId: "leaf-project",
        environmentId: outcome === "manual navigation" ? "another-env" : null,
      });
    }
  });

  test("stays on the leaf's project when the command node has no copy", () => {
    appCommandStore(projectStore).setState({
      projects: [project("other", "git@github.com:acme/other.git")],
    });
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);

    expect(activateProjectForEnvironmentCleanup("leaf-env", leaf)).toBe(true);
    expect(getWindowScope().selection.get()).toMatchObject({
      nodeId: leaf.nodeId,
      projectId: "leaf-project",
      environmentId: null,
    });
  });

  test("stays on the leaf's project sorted by activity", () => {
    useUIChromeStore.setState({ environmentSortMode: "activity" });
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);

    expect(activateProjectForEnvironmentCleanup("leaf-env", leaf)).toBe(true);
    expect(getWindowScope().selection.get()).toMatchObject({
      nodeId: leaf.nodeId,
      projectId: "leaf-project",
    });
  });

  test("a leaf project home leaves its project as before", () => {
    const leaf = openLeaf();
    selectLeafEnvironment(leaf, environment({ projectHome: true }));

    expect(activateProjectForEnvironmentCleanup("leaf-env", leaf)).toBe(true);
    expect(getWindowScope().selection.get()).toEqual({
      nodeId: leaf.nodeId,
      projectId: null,
      environmentId: null,
    });
  });
});

describe("cleanup in a window bound directly to a leaf", () => {
  const controllerId = "bk_controller" as BackendId;
  const controllerProjectId = "controller-project";
  const controllerConnectionId = "saved-controller";
  const destination = { connectionId: controllerConnectionId, projectId: controllerProjectId };
  const hint = "github.com/acme/app";
  const setConnections = (
    connections: Pick<
      NonNullable<NonNullable<Window["orkestrator"]>["connections"]>,
      "findCleanupCoordinator" | "openWindow"
    >,
  ) => {
    window.orkestrator = { ...initialOrkestrator, connections } as Window["orkestrator"];
  };

  beforeEach(() => {
    const scope = getWindowScope().commandScope();
    portalStore.store.setState({
      loaded: true,
      status: {
        nodeId: scope.nodeId,
        mode: "leaf",
        registrationEnabled: false,
        controllers: [
          { controllerId, displayName: "Controller", attachedAt: "", lastContactAt: "" },
        ],
        detachedControllers: [],
        suspendedSubordinateCount: 0,
      },
    });
    selectLeafEnvironment(scope, environment({ projectId: "command-project" }));
  });

  test("opens the reachable controller's matching project in its own window", async () => {
    const findCleanupCoordinator = mock(async () => destination);
    const openWindow = mock(async () => {});
    setConnections({ findCleanupCoordinator, openWindow });
    expect(activateProjectForEnvironmentCleanup("leaf-env", getWindowScope().commandScope())).toBe(
      true,
    );
    await Promise.resolve();

    expect(findCleanupCoordinator).toHaveBeenCalledWith(hint);
    expect(openWindow).toHaveBeenCalledWith(controllerConnectionId, controllerProjectId);
  });

  test("respects a selection made before the controller answers", async () => {
    const lookup = Promise.withResolvers<typeof destination>();
    const findCleanupCoordinator = mock(() => lookup.promise);
    const openWindow = mock(async () => {});
    setConnections({ findCleanupCoordinator, openWindow });
    expect(activateProjectForEnvironmentCleanup("leaf-env", getWindowScope().commandScope())).toBe(
      true,
    );
    appCommandStore(uiStore).getState().selectProject("other-project");
    lookup.resolve(destination);
    await lookup.promise;

    expect(openWindow).not.toHaveBeenCalled();
    expect(getWindowScope().selection.get()?.projectId).toBe("other-project");
  });

  test("stays on the leaf project without a saved controller connection", async () => {
    const findCleanupCoordinator = mock(async () => null);
    const openWindow = mock(async () => {});
    setConnections({ findCleanupCoordinator, openWindow });
    const scope = getWindowScope().commandScope();
    expect(activateProjectForEnvironmentCleanup("leaf-env", scope)).toBe(true);
    await Promise.resolve();

    expect(openWindow).not.toHaveBeenCalled();
    expect(getWindowScope().selection.get()).toEqual({
      nodeId: scope.nodeId,
      projectId: "command-project",
      environmentId: null,
    });
  });

  test("consumes the desktop launch destination and persists it for reload", () => {
    const windowScope = getWindowScope();
    windowScope.select(null);
    window.orkestratorDesktopIdentity = {
      connectionId: controllerConnectionId,
      backendId: controllerId,
      legacyOrigin: null,
      localInstallationId: null,
    };
    const url = new URL(window.location.href);
    url.hash = new URLSearchParams({ coordinatorProject: controllerProjectId }).toString();
    window.history.replaceState(null, "", url);

    openInitialCleanupCoordinator();

    expect(window.location.hash).toBe("");
    expect(windowScope.selection.get()?.projectId).toBe(controllerProjectId);
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    const storage = sessionStorage;
    const previous = Array.from({ length: storage.length }, (_, index) => storage.key(index)!).map(
      (key) => [key, storage.getItem(key)!] as const,
    );
    cleanups.push(() => {
      storage.clear();
      for (const [key, value] of previous) storage.setItem(key, value);
    });
    cleanups.push(bindWindowSelectionPersistence(windowScope));
    expect(readStoredWindowSelection()?.projectId).toBe(controllerProjectId);
  });
});
