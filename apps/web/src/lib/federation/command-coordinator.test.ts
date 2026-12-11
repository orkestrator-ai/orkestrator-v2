/**
 * Cleanup leaving another node's environment goes to its project's
 * coordinator: the command node's copy of the repository where the window
 * links repositories across machines, not the leaf's own coordinator.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { activateProjectForEnvironmentCleanup } from "@/lib/environment-cleanup-selection";
import { environmentStore } from "@/stores/environmentStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";
import { commandNodeCoordinatorFor, openCommandNodeCoordinator } from "./command-coordinator";

const GIT_URL = "git@github.com:acme/app.git";

const initialPortal = portalStore.getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialUI = appCommandStore(uiStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();
const initialViews = useMachineViewStore.getState();
const initialChrome = useUIChromeStore.getState();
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
  appCommandStore(projectStore).setState({ projects: [project("command-project")] });
  useMachineViewStore.setState({ grouping: "repository" });
  useUIChromeStore.setState({ environmentSortMode: "project" });
});

afterEach(() => {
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
    expect(commandNodeCoordinatorFor(openLeaf(), "leaf-project")?.projectId).toBe(
      "command-project",
    );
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

  test("an environment that vanishes from the leaf's store does the same", () => {
    const leaf = openLeaf();
    selectLeafEnvironment(leaf);
    const env = environment();
    leaf.store(environmentStore).setState({ environments: [] });

    expect(activateProjectForEnvironmentCleanup("leaf-env", leaf, env)).toBe(true);
    expect(getWindowScope().selection.get()?.projectId).toBe("command-project");
    expect(getWindowScope().commandScope().store(uiStore).getState().projectBoardTab).toBe(
      "coordinator",
    );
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
    expect(getWindowScope().selection.get()?.projectId ?? null).not.toBe("command-project");
  });
});

test("openCommandNodeCoordinator does nothing where coordination stays on the node", () => {
  appCommandStore(projectStore).setState({ projects: [] });
  const leaf = openLeaf();
  selectLeafEnvironment(leaf);
  expect(openCommandNodeCoordinator(leaf, "leaf-project")).toBe(false);
  expect(getWindowScope().selection.get()?.nodeId).toBe(leaf.nodeId);
});
