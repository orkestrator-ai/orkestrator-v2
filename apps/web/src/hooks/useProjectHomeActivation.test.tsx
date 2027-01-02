import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope, renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realBackend from "@/lib/backend";
import { environmentStore, projectStore, uiStore, useEnvironmentStore, useUIStore } from "@/stores";
import { MobileAppShellLayout } from "@/components/layout/MobileAppShellLayout";
import { ProjectWorkspace } from "@/components/projects/ProjectWorkspace";
import { activateProjectForEnvironmentCleanup } from "@/lib/environment-cleanup-selection";
import { appCommandScope } from "@/lib/node-scope-slots";
import { mockToastError } from "../../../../tests/mocks/sonner";
import type { Environment, Project } from "@/types";
import { appCommandStore } from "@/test/app-command-store";

const originalBackend = { ...realBackend };
const home = {
  id: "home-1",
  projectId: "project-1",
  projectHome: true,
  worktreePath: "/checkout",
  environmentType: "local",
  status: "running",
  prUrl: "https://github.com/org/repo/pull/7",
  prState: "open",
  hasMergeConflicts: true,
} as Environment;
const ensureHome = mock(async (_projectId: string) => home);
const setUnread = mock(async (_id: string, _unread: boolean, _observed: string | null) => ({
  ...home,
  hasUnreadWork: false,
}));
mock.module("@/lib/backend", () => ({
  ...originalBackend,
  ensureProjectHomeEnvironment: ensureHome,
  setEnvironmentUnread: setUnread,
}));
const { useProjectHomeActivation } = await import("./useProjectHomeActivation");

beforeEach(() => {
  setUnread.mockClear();
  ensureHome.mockReset();
  ensureHome.mockResolvedValue(home);
  mockToastError.mockClear();
  appCommandStore(projectStore).setState({
    deletingProjects: new Set(),
    projects: [
      { id: "project-1", localPath: "/checkout" } as Project,
      { id: "project-2", localPath: "/second" } as Project,
      { id: "project-remote", localPath: null } as unknown as Project,
    ],
  });
  appCommandStore(uiStore).setState({
    selectedEnvironmentId: null,
    selectedProjectId: null,
    projectBoardTab: "coordinator",
  });
  appCommandStore(environmentStore).setState({ environments: [], deletingEnvironments: new Set() });
});
afterEach(cleanup);
afterAll(() => mock.module("@/lib/backend", () => originalBackend));

test("selecting a project creates and activates its home", async () => {
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  await waitFor(() =>
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home-1"),
  );
  expect(ensureHome).toHaveBeenCalledTimes(1);
  expect(
    appCommandStore(environmentStore)
      .getState()
      .environments.map((entry) => entry.id),
  ).toEqual(["home-1"]);
});

test("known homes activate immediately and retain PR metadata through reconciliation failure", async () => {
  appCommandStore(environmentStore).setState({ environments: [home] });
  let reject!: (error: Error) => void;
  ensureHome.mockImplementationOnce(
    () =>
      new Promise<Environment>((_, fail) => {
        reject = fail;
      }),
  );
  const { result } = renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home-1");
  expect(appCommandStore(environmentStore).getState().environments[0]).toMatchObject({
    prUrl: home.prUrl,
    prState: "open",
    hasMergeConflicts: true,
  });
  await act(async () => reject(new Error("offline")));
  await waitFor(() => expect(result.current.error).toBe("offline"));
  expect(mockToastError).toHaveBeenCalled();
  expect(appCommandStore(environmentStore).getState().environments[0]?.prUrl).toBe(home.prUrl);
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.error).toBeNull());
  expect(ensureHome).toHaveBeenCalledTimes(2);
  expect(appCommandStore(environmentStore).getState().environments[0]?.prUrl).toBe(home.prUrl);
});

test("a failure shows the backend's reason without Electron's invoke prefix", async () => {
  ensureHome.mockRejectedValueOnce(
    new Error("Error invoking remote method 'orkestrator:invoke': Error: checkout does not exist"),
  );
  const { result } = renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  await waitFor(() => expect(result.current.error).toBe("checkout does not exist"));
  expect(mockToastError).toHaveBeenCalledWith(
    "Could not open the project home",
    expect.objectContaining({ description: "checkout does not exist" }),
  );
});

test("failed Home creation replaces the spinner with a retryable error", async () => {
  ensureHome.mockRejectedValueOnce(new Error("checkout unavailable"));
  function Workspace() {
    const activation = useProjectHomeActivation();
    return (
      <ProjectWorkspace
        projectId="project-1"
        homeError={activation.error}
        onRetryHome={activation.retry}
      />
    );
  }
  appCommandStore(uiStore).setState({ selectedProjectId: "project-1", projectBoardTab: "home" });
  renderInAppCommandScope(<Workspace />);
  await screen.findByRole("alert");
  expect(screen.queryByText("Opening project home…") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry opening Home" }));
  await waitFor(() =>
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home-1"),
  );
  expect(ensureHome).toHaveBeenCalledTimes(2);
});

test("checkout changes reconcile the selected home, and removal leaves Home", async () => {
  appCommandStore(environmentStore).setState({ environments: [home] });
  appCommandStore(uiStore).setState({
    selectedProjectId: "project-1",
    selectedEnvironmentId: home.id,
    projectBoardTab: "home",
  });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  await waitFor(() => expect(ensureHome).toHaveBeenCalledTimes(1));
  await act(async () => {
    await Promise.resolve();
  });
  ensureHome.mockResolvedValueOnce({
    ...home,
    worktreePath: "/second",
    branch: "next",
    prUrl: null,
  });
  act(() =>
    appCommandStore(projectStore).getState().updateProject("project-1", { localPath: "/second" }),
  );
  await waitFor(() =>
    expect(appCommandStore(environmentStore).getState().environments[0]?.worktreePath).toBe(
      "/second",
    ),
  );
  expect(appCommandStore(environmentStore).getState().environments[0]?.branch).toBe("next");
  act(() =>
    appCommandStore(projectStore).getState().updateProject("project-1", { localPath: null }),
  );
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
  expect(ensureHome).toHaveBeenCalledTimes(2);
});

test("a regular environment selection is left alone", () => {
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() =>
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "worker-1"),
  );
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("worker-1");
  expect(ensureHome).not.toHaveBeenCalled();
});

test("a project without a checkout leaves the Home tab", () => {
  appCommandStore(uiStore).setState({
    selectedProjectId: "project-remote",
    projectBoardTab: "home",
  });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
  expect(ensureHome).not.toHaveBeenCalled();
});

for (const deleting of ["local", "lifecycle", "requested", "project"]) {
  test(`selecting a project during ${deleting} deletion neither selects nor ensures Home`, () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          ...home,
          ...(deleting === "lifecycle" ? { lifecycleOperation: "deleting" } : {}),
          ...(deleting === "requested" ? { deletionRequestedAt: "2026-10-11" } : {}),
        },
      ],
      deletingEnvironments: new Set(deleting === "local" ? [home.id] : []),
    });
    if (deleting === "project")
      appCommandStore(projectStore).getState().setDeleting("project-1", true);
    renderHookInAppCommandScope(() => useProjectHomeActivation());
    act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(ensureHome).not.toHaveBeenCalled();
  });
}

test("cleanup leaves the selected Home without recreating it when its record disappears", () => {
  appCommandStore(environmentStore).setState({
    environments: [home],
    deletingEnvironments: new Set([home.id]),
  });
  appCommandStore(uiStore).setState({
    selectedProjectId: "project-1",
    selectedEnvironmentId: home.id,
  });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => {
    activateProjectForEnvironmentCleanup(home.id, appCommandScope());
    appCommandStore(environmentStore).getState().removeEnvironment(home.id);
  });
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  expect(ensureHome).not.toHaveBeenCalled();
});

test("late activation cannot steal selection after switching projects or choosing a worker", async () => {
  let resolve!: (home: Environment) => void;
  ensureHome.mockImplementationOnce(
    () =>
      new Promise<Environment>((done) => {
        resolve = done;
      }),
  );
  appCommandStore(uiStore).setState({ selectedProjectId: "project-1" });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() =>
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-2", "worker-2"),
  );
  await act(async () => resolve(home));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("worker-2");
  expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-2");
});

test("a late checkout response does not replace the new checkout record", async () => {
  let resolve!: (home: Environment) => void;
  ensureHome.mockImplementationOnce(
    () =>
      new Promise<Environment>((done) => {
        resolve = done;
      }),
  );
  appCommandStore(uiStore).setState({ selectedProjectId: "project-1" });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  ensureHome.mockResolvedValueOnce({ ...home, worktreePath: "/second" });
  act(() =>
    appCommandStore(projectStore).getState().updateProject("project-1", { localPath: "/second" }),
  );
  await waitFor(() =>
    expect(appCommandStore(environmentStore).getState().environments[0]?.worktreePath).toBe(
      "/second",
    ),
  );
  await act(async () => resolve(home));
  expect(appCommandStore(environmentStore).getState().environments[0]?.worktreePath).toBe(
    "/second",
  );
});

test("a project selected during cleanup does not recreate Home when the tombstone disappears", async () => {
  appCommandStore(environmentStore).setState({
    environments: [{ ...home, lifecycleOperation: "deleting" }],
  });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  act(() => appCommandStore(environmentStore).getState().removeEnvironment(home.id));
  expect(ensureHome).not.toHaveBeenCalled();
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  await waitFor(() =>
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(home.id),
  );
  expect(ensureHome).toHaveBeenCalledTimes(1);
});

test("automatic Home targeting leaves board unread work untouched until Home is shown", async () => {
  const { useUnreadEnvironmentSync } = await import("./useUnreadEnvironmentSync");
  ensureHome.mockResolvedValueOnce({ ...home, hasUnreadWork: true });
  renderHookInAppCommandScope(() => {
    useProjectHomeActivation();
    useUnreadEnvironmentSync();
  });
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  await waitFor(() =>
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(home.id),
  );
  expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
  expect(appCommandStore(environmentStore).getState().environments[0]?.hasUnreadWork).toBe(true);
  expect(setUnread).not.toHaveBeenCalled();
  act(() => appCommandStore(uiStore).getState().setProjectBoardTab("home"));
  await waitFor(() => expect(setUnread).toHaveBeenCalledWith(home.id, false, null));
});

test("a late rejection after switching projects does not surface a stale Home error", async () => {
  let reject!: (error: Error) => void;
  ensureHome.mockImplementationOnce(
    () =>
      new Promise<Environment>((_, fail) => {
        reject = fail;
      }),
  );
  appCommandStore(uiStore).setState({ selectedProjectId: "project-1" });
  const { result } = renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() =>
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-2", "worker-2"),
  );
  await act(async () => reject(new Error("old checkout failed")));
  expect(result.current.error).toBeNull();
  expect(mockToastError).not.toHaveBeenCalled();
});

test("a PR opened before home creation stays visible after activation", async () => {
  const { filesPanelStore, projectRootFilesTargetId } = await import("@/stores/filesPanelStore");
  const { openPullRequestInApp, currentFilesPanelTargetId } =
    await import("@/lib/pull-request-opener");
  const ref = { owner: "acme", repo: "widget", number: 42 };
  let resolve!: (value: Environment) => void;
  ensureHome.mockImplementationOnce(
    () =>
      new Promise<Environment>((done) => {
        resolve = done;
      }),
  );
  appCommandStore(filesPanelStore).setState({ pullRequestTabs: {} });
  renderHookInAppCommandScope(() => useProjectHomeActivation());
  act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
  act(() => {
    expect(openPullRequestInApp(ref)).toBe(true);
  });
  expect(currentFilesPanelTargetId()).toBe(projectRootFilesTargetId("project-1"));
  await act(async () => resolve(home));
  expect(currentFilesPanelTargetId()).toBe(home.id);
  expect(appCommandStore(filesPanelStore).getState().pullRequestTabs[home.id]?.[0]?.ref).toEqual(
    ref,
  );
  expect(appCommandStore(filesPanelStore).getState().activeTab).toBe("pull-request:acme/widget#42");
  act(() => {
    expect(openPullRequestInApp({ ...ref, number: 43 })).toBe(true);
  });
  expect(appCommandStore(filesPanelStore).getState().pullRequestTabs[home.id]).toHaveLength(2);
});

/** The phone layout over the real selection, with a project list in its drawer. */
function PhoneShell() {
  useProjectHomeActivation();
  const projectId = useUIStore((state) => state.selectedProjectId);
  const environmentId = useUIStore((state) => state.selectedEnvironmentId);
  const selectProject = useUIStore((state) => state.selectProject);
  const isHome = useEnvironmentStore((state) =>
    state.environments.some((entry) => entry.id === environmentId && entry.projectHome === true),
  );
  return (
    <MobileAppShellLayout
      selectedProjectId={projectId}
      selectedEnvironmentId={environmentId}
      selectedEnvironmentIsHome={isHome}
      title="Orkestrator"
      filesPanelOpen={false}
      centralPanelStyle={{}}
      actionBar={null}
      agentInfoButton={null}
      filesPanel={null}
      onTitleBarMouseDown={() => {}}
      sidebar={["project-1", "project-2"].map((id) => (
        <button key={id} type="button" onClick={() => selectProject(id)}>
          {id}
        </button>
      ))}
    />
  );
}

const drawerOpen = () =>
  screen.queryByRole("dialog", { name: "Projects and environments" }) !== null;
const reopenDrawer = () =>
  fireEvent.click(screen.getByRole("button", { name: "Open projects and environments" }));
const choose = (projectId: string) =>
  fireEvent.click(screen.getByRole("button", { name: projectId }));
const selected = () => {
  const { selectedProjectId, selectedEnvironmentId } = appCommandStore(uiStore).getState();
  return [selectedProjectId, selectedEnvironmentId];
};

/** Each project's Home answers when the test says so. */
function heldHomes() {
  const answer: Record<string, () => void> = {};
  ensureHome.mockImplementation(
    (projectId) =>
      new Promise<Environment>((resolve) => {
        answer[projectId] = () => resolve({ ...home, id: `${projectId}-home`, projectId });
      }),
  );
  return (projectId: string) => act(async () => answer[projectId]!());
}

test("a phone's drawer reopened while the project loads stays open when its Home arrives", async () => {
  const answer = heldHomes();
  renderInAppCommandScope(<PhoneShell />);
  choose("project-1");
  expect(drawerOpen()).toBe(false);
  reopenDrawer();
  await answer("project-1");
  expect(selected()).toEqual(["project-1", "project-1-home"]);
  expect(drawerOpen()).toBe(true);

  // Choosing it again, with its Home known, still closes the drawer.
  choose("project-1");
  await answer("project-1");
  expect(drawerOpen()).toBe(false);
  expect(selected()).toEqual(["project-1", "project-1-home"]);
});

test("a phone's drawer left closed stays closed when the Home arrives", async () => {
  const answer = heldHomes();
  renderInAppCommandScope(<PhoneShell />);
  choose("project-1");
  await answer("project-1");
  expect(selected()).toEqual(["project-1", "project-1-home"]);
  expect(drawerOpen()).toBe(false);
});

for (const order of [
  ["project-1", "project-2"],
  ["project-2", "project-1"],
]) {
  test(`a second project chosen on a phone before the first loads is shown (answers: ${order.join(", ")})`, async () => {
    const answer = heldHomes();
    renderInAppCommandScope(<PhoneShell />);
    choose("project-1");
    reopenDrawer();
    choose("project-2");
    expect(drawerOpen()).toBe(false);
    reopenDrawer();
    for (const projectId of order) await answer(projectId);
    expect(selected()).toEqual(["project-2", "project-2-home"]);
    expect(drawerOpen()).toBe(true);
  });
}
