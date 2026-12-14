import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { KanbanBoard, canClearTaskBuildStatus } from "@/components/kanban/KanbanBoard";
import { projectStore } from "@/stores/projectStore";
import { kanbanStore, type KanbanState } from "@/stores/kanbanStore";
import { githubIssuesStore, type GitHubIssuesState } from "@/stores/githubIssuesStore";
import { uiStore } from "@/stores/uiStore";
import { environmentStore } from "@/stores/environmentStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { configStore } from "@/stores/configStore";
import type { KanbanTask } from "@/stores/kanbanStore";
import type { BuildPhase, BuildPipeline } from "@/stores/buildPipelineStore";
import type { Environment } from "@/types";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import * as backend from "@/lib/backend";
import { mockToastError } from "../../mocks/sonner";

const loadTasksMock = mock(async () => undefined);
const loadGitHubIssuesMock = mock(async () => undefined);
const initialConfig = appCommandStore(configStore).getState().config;
const realDeleteTask = appCommandStore(kanbanStore).getState().deleteTask;

beforeEach(() => {
  cleanup();
  loadTasksMock.mockClear();
  loadGitHubIssuesMock.mockClear();
  mockToastError.mockClear();
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "project-1",
        name: "Project",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: null,
        addedAt: "2026-01-01T00:00:00.000Z",
        order: 0,
      },
    ],
    isLoading: false,
    error: null,
  });
  appCommandStore(kanbanStore).setState({
    tasks: [],
    pendingTasks: [],
    buildStarts: new Map(),
    currentProjectId: "project-1",
    tasksSource: "backend",
    taskLoadResult: "loaded",
    loadTasks: loadTasksMock as unknown as KanbanState["loadTasks"],
    deleteTask: realDeleteTask,
  });
  appCommandStore(uiStore).setState({ projectBoardTab: "kanban" });
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(configStore).setState({ config: initialConfig });
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });
  appCommandStore(githubIssuesStore).setState({
    snapshots: new Map([
      [
        "project-1",
        {
          repository: {
            owner: "acme",
            name: "repo",
            fullName: "acme/repo",
            htmlUrl: "https://github.com/acme/repo",
          },
          viewer: { login: "reviewer" },
          issues: [],
        },
      ],
    ]),
    loadingProjects: new Set(),
    projectErrors: new Map(),
    loadIssues: loadGitHubIssuesMock as unknown as GitHubIssuesState["loadIssues"],
  });
});

afterEach(() => {
  cleanup();
  mock.restore();
});

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: "task-1",
    projectId: "project-1",
    title: "Task",
    description: "",
    acceptanceCriteria: "",
    kind: "feature",
    sections: {},
    status: "backlog",
    comments: [],
    images: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    order: 0,
    ...overrides,
  };
}

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "attach-images-to",
    branch: "main",
    containerId: "container-1",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "containerized",
    ...overrides,
  };
}

function makePipeline(overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    source: { type: "kanban", taskId: "task-1" },
    backendRevision: 1,
    controller: "backend",
    ...overrides,
  };
}

describe("canClearTaskBuildStatus", () => {
  test("is false for a plain task with no links or build phase", () => {
    expect(canClearTaskBuildStatus(makeTask(), undefined)).toBe(false);
  });

  test("is true when this window's build start failed before any pipeline existed", () => {
    expect(canClearTaskBuildStatus(makeTask(), undefined, true)).toBe(true);
  });

  test("is true when the task has a leftover environment link and no build phase", () => {
    expect(canClearTaskBuildStatus(makeTask({ environmentId: "env-1" }), undefined)).toBe(true);
  });

  test("is true when the task has a leftover pipeline link and no build phase", () => {
    expect(canClearTaskBuildStatus(makeTask({ buildPipelineId: "pipeline-1" }), undefined)).toBe(
      true,
    );
  });

  test.each<BuildPhase>(["complete", "failed", "paused"])(
    "is true for the terminal/paused phase %s",
    (phase) => {
      expect(canClearTaskBuildStatus(makeTask({ environmentId: "env-1" }), phase)).toBe(true);
    },
  );

  test.each<BuildPhase>([
    "creating-environment",
    "starting-environment",
    "waiting-for-setup",
    "building",
    "reviewing",
    "addressing-findings",
    "verifying",
    "reworking",
    "preparing-package",
    "creating-pr",
    "resolving-conflicts",
  ])("is false while actively building (phase %s) even with links", (phase) => {
    expect(
      canClearTaskBuildStatus(makeTask({ environmentId: "env-1", buildPipelineId: "p-1" }), phase),
    ).toBe(false);
  });
});

describe("KanbanBoard ticket sources", () => {
  test("renders the kanban board content for a project board", async () => {
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.getByText("Backlog")).toBeTruthy();
    expect(screen.getByText("In progress")).toBeTruthy();
    await waitFor(() => {
      expect(loadTasksMock).toHaveBeenCalledWith("project-1");
    });
  });

  test("mounts the GitHub issues view for the GitHub project-board tab", async () => {
    appCommandStore(uiStore).setState({ projectBoardTab: "github" });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.getByText("acme/repo")).toBeTruthy();
    expect(screen.getByText("No open issues")).toBeTruthy();
    await waitFor(() => {
      expect(loadGitHubIssuesMock).toHaveBeenCalledWith("project-1");
    });
  });
});

describe("KanbanBoard environment labels", () => {
  test("labels a card with the name of the environment its task links to", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ environmentId: "env-1" })] });
    appCommandStore(environmentStore).setState({ environments: [makeEnvironment()] });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.getByText("attach-images-to")).toBeTruthy();
  });

  test("falls back to the pipeline's environment before the task link is written", () => {
    // A build creates its environment before the task row records the link, so
    // the pipeline is the only place the id lives during that window.
    appCommandStore(kanbanStore).setState({ tasks: [makeTask()] });
    appCommandStore(environmentStore).setState({
      environments: [makeEnvironment({ id: "env-2", name: "fix-provider-icons" })],
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", makePipeline({ environmentId: "env-2" })]]),
      buildEnvironmentIds: new Set(["env-2"]),
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.getByText("fix-provider-icons")).toBeTruthy();
  });

  test("prefers the task's environment when its pipeline points somewhere else", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ environmentId: "env-1" })] });
    appCommandStore(environmentStore).setState({
      environments: [
        makeEnvironment(),
        makeEnvironment({ id: "env-2", name: "pipeline-environment" }),
      ],
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", makePipeline({ environmentId: "env-2" })]]),
      buildEnvironmentIds: new Set(["env-2"]),
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.getByText("attach-images-to")).toBeTruthy();
    expect(screen.queryByText("pipeline-environment") === null).toBe(true);
  });

  test("ignores pipeline environment links from another project", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask()] });
    appCommandStore(environmentStore).setState({ environments: [makeEnvironment()] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([
        ["pipeline-1", makePipeline({ projectId: "project-2", environmentId: "env-1" })],
      ]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.queryByText("attach-images-to") === null).toBe(true);
  });

  test("shows no environment label when the linked environment is gone", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ environmentId: "env-deleted" })] });
    appCommandStore(environmentStore).setState({ environments: [makeEnvironment()] });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(screen.queryByText("attach-images-to") === null).toBe(true);
  });

  test("marks running environments while setup is held for approval and clears after setup", () => {
    const linked = makeEnvironment({
      status: "running",
      setupPhase: "failed",
      setupApprovalRequired: true,
    });
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ environmentId: linked.id })] });
    const environments = appCommandStore(environmentStore);
    environments.setState({ environments: [linked] });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByTestId("kanban-card-environment").getAttribute("title")).toContain(
      "Environment setup needs approval",
    );
    expect(screen.getByTestId("kanban-card-environment").className).toContain("text-failure");
    act(() => {
      environments.setState({
        environments: [{ ...linked, setupPhase: "ready", setupApprovalRequired: false }],
      });
    });
    expect(screen.getByTestId("kanban-card-environment").className).not.toContain("text-failure");
  });
});

describe("KanbanBoard experimental graphs", () => {
  const openCardMenu = () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    return menu!;
  };

  test("a card offers no Run graph… while graphs are off", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask()] });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(within(openCardMenu()).queryByRole("menuitem", { name: "Run graph…" }) === null).toBe(
      true,
    );
  });

  test("a card offers Run graph… once graphs are on", () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask()] });
    appCommandStore(configStore).setState({
      config: { ...initialConfig, global: { ...initialConfig.global, experimentalGraphs: true } },
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    expect(within(openCardMenu()).getByRole("menuitem", { name: "Run graph…" })).toBeTruthy();
  });
});

describe("KanbanBoard card right-click menu", () => {
  const openContextMenu = async (title: string) => {
    fireEvent.contextMenu(screen.getByText(title));
    return await waitFor(() => {
      const menu = document.querySelector<HTMLElement>('[data-testid="ticket-context-menu"]');
      expect(menu).toBeTruthy();
      return menu!;
    });
  };

  test("Delete… asks first, then deletes the ticket", async () => {
    const deleteTaskMock = mock(async () => undefined);
    appCommandStore(kanbanStore).setState({
      tasks: [makeTask({ title: "Doomed ticket" })],
      deleteTask: deleteTaskMock as unknown as KanbanState["deleteTask"],
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    const menu = await openContextMenu("Doomed ticket");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open", "Build…", "Delete…"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete…" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete this ticket?")).toBeTruthy();
    expect(deleteTaskMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete ticket" }));

    expect(deleteTaskMock).toHaveBeenCalledWith("task-1");
  });

  test("a rejected delete through the store shows an error and keeps the ticket", async () => {
    const remove = spyOn(backend, "deleteKanbanTask").mockRejectedValue(new Error("Unavailable"));
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ title: "Kept ticket" })] });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    const menu = await openContextMenu("Kept ticket");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete…" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete ticket" }));
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Could not delete ticket", {
        description: "The ticket is still on the board.",
      }),
    );
    expect(remove).toHaveBeenCalledWith("task-1");
    expect(screen.getByText("Kept ticket")).toBeTruthy();
  });

  test("cancelling Delete… keeps the ticket", async () => {
    const deleteTaskMock = mock(async () => undefined);
    appCommandStore(kanbanStore).setState({
      tasks: [makeTask({ title: "Kept ticket" })],
      deleteTask: deleteTaskMock as unknown as KanbanState["deleteTask"],
    });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    const menu = await openContextMenu("Kept ticket");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete…" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(deleteTaskMock).not.toHaveBeenCalled();
  });

  test("Build… opens the build launcher without opening the ticket", async () => {
    appCommandStore(kanbanStore).setState({ tasks: [makeTask({ title: "Build me" })] });

    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);

    const menu = await openContextMenu("Build me");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Build…" }));

    const launcher = await screen.findByRole("dialog");
    expect(within(launcher).getByRole("button", { name: /Start build/ })).toBeTruthy();
    // The ticket view did not open.
    expect(screen.queryByRole("tab", { name: "Ticket" }) === null).toBe(true);
  });

  const openBuild = async (title: string) => {
    const menu = await openContextMenu(title);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Build…" }));
    return screen.findByRole("dialog");
  };

  test("starts a build with the current ticket and the selected launch options", async () => {
    const launch = spyOn(backend, "launchBuildPipeline").mockResolvedValue(makePipeline());
    const task = makeTask({ title: "Build me", description: "Initial description" });
    appCommandStore(kanbanStore).setState({ tasks: [task] });
    appCommandStore(projectStore).setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, localPath: "/checkout" })),
    }));
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    const launcher = await openBuild(task.title);
    act(() =>
      appCommandStore(kanbanStore).setState({
        tasks: [
          { ...task, description: "Updated description", updatedAt: "2026-01-02T00:00:00.000Z" },
        ],
      }),
    );
    fireEvent.change(within(launcher).getByLabelText("When verified"), {
      target: { value: "push-no-pr" },
    });
    fireEvent.click(within(launcher).getByRole("button", { name: /Start build/ }));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(launch.mock.calls[0]?.[0]).toMatchObject({
      taskId: task.id,
      projectId: task.projectId,
      environmentType: "local",
      deliveryPolicy: "push-no-pr",
      steps: { build: { agent: expect.any(String) } },
      source: { type: "kanban", taskId: task.id },
      // The owner reads the content; the launch names the revision now shown.
      revision: "2026-01-02T00:00:00.000Z",
    });
    expect(launch.mock.calls[0]?.[0]).not.toHaveProperty("taskSnapshot");
  });

  test("rechecks the environment at submit, supports cancel, and creates an additional environment after confirmation", async () => {
    const launch = spyOn(backend, "launchBuildPipeline").mockResolvedValue(makePipeline());
    const task = makeTask({ title: "Build me", description: "Initial description" });
    const store = appCommandStore(kanbanStore);
    store.setState({ tasks: [task] });
    appCommandStore(projectStore).setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, localPath: "/checkout" })),
    }));
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    const launcher = await openBuild(task.title);
    const linked = { ...task, environmentId: "existing-env" };
    act(() => store.setState({ tasks: [linked] }));
    fireEvent.click(within(launcher).getByRole("button", { name: /Start build/ }));
    const first = await screen.findByRole("alertdialog", { name: "Environment already exists" });
    expect(launch).not.toHaveBeenCalled();
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(launch).not.toHaveBeenCalled();

    const retry = await openBuild(task.title);
    fireEvent.click(within(retry).getByRole("button", { name: /Start build/ }));
    const confirm = await screen.findByRole("alertdialog", { name: "Environment already exists" });
    act(() =>
      store.setState({
        tasks: [{ ...linked, description: "Updated again", updatedAt: "2026-01-03T00:00:00.000Z" }],
      }),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Start build" }));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(launch.mock.calls[0]?.[0]).toMatchObject({
      existingEnvironmentId: undefined,
      revision: "2026-01-03T00:00:00.000Z",
    });
  });

  test("reports a removed ticket while the card launcher is open", async () => {
    const launch = spyOn(backend, "launchBuildPipeline");
    const store = appCommandStore(kanbanStore);
    store.setState({ tasks: [makeTask({ title: "Build me" })] });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    await openBuild("Build me");
    act(() => store.setState({ tasks: [] }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(mockToastError).toHaveBeenCalledWith("This ticket was removed from the board");
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("KanbanBoard first load", () => {
  const realLoadTasks = appCommandStore(kanbanStore).getState().loadTasks;

  test("a board with nothing cached shows placeholders, not empty columns, while loading", () => {
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      tasksSource: "none",
      taskLoadResult: null,
    });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByRole("status", { name: "Loading tickets" })).toBeTruthy();
    expect(screen.queryByText("Drop tasks here") === null).toBe(true);
  });

  test("shows the empty columns once a read has answered with nothing", () => {
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.queryByRole("status", { name: "Loading tickets" }) === null).toBe(true);
    expect(screen.getAllByText("Drop tasks here")).toHaveLength(4);
  });

  test("a failed first read ends the placeholders and says so", () => {
    appCommandStore(kanbanStore).setState({ tasksSource: "none", taskLoadResult: "failed" });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.queryByRole("status", { name: "Loading tickets" }) === null).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Could not load Kanban tickets.");
    expect(screen.queryByText("Drop tasks here") === null).toBe(true);
  });

  test("says when the cards shown are from the last visit after a failed read", () => {
    appCommandStore(kanbanStore).setState({
      tasks: [makeTask({ title: "Remembered" })],
      tasksSource: "cache",
      taskLoadResult: "failed",
    });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByText("Remembered")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("from your last visit");
  });

  // The store's board read (network-bytes 2002), answered as a backend that
  // returns the rows without a revision.
  const boardAnswer = (rows: KanbanTask[]) => ({
    status: "changed" as const,
    rows,
    knowledge: null,
  });

  test("returning to a board shows its cached cards before the read answers", async () => {
    const read = spyOn(backend, "getKanbanBoard");
    appCommandStore(kanbanStore).setState({
      loadTasks: realLoadTasks,
      currentProjectId: null,
      tasksSource: "none",
      taskLoadResult: null,
    });
    const board = appCommandStore(kanbanStore).getState();
    read.mockResolvedValueOnce(boardAnswer([makeTask({ title: "Cached card" })]));
    await board.loadTasks("project-1");
    read.mockResolvedValueOnce(boardAnswer([]));
    await board.loadTasks("project-2");

    let answer!: (tasks: KanbanTask[]) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => (answer = (tasks: KanbanTask[]) => resolve(boardAnswer(tasks)))),
    );
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByText("Cached card")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading tickets" }) === null).toBe(true);

    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await act(async () => answer([makeTask({ title: "Fresh card" })]));
    expect(screen.getByText("Fresh card")).toBeTruthy();
    expect(screen.queryByText("Cached card") === null).toBe(true);
  });

  test("shows a background answer on remount before revalidation replies", async () => {
    const read = spyOn(backend, "getKanbanBoard");
    let finish!: (tasks: KanbanTask[]) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => (finish = (tasks: KanbanTask[]) => resolve(boardAnswer(tasks)))),
    );
    appCommandStore(kanbanStore).setState({ loadTasks: realLoadTasks });
    const view = renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    view.unmount();
    await act(async () => finish([makeTask({ title: "Arrived while away" })]));
    read.mockResolvedValueOnce(boardAnswer([makeTask({ title: "Refreshed on return" })]));
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByText("Arrived while away")).toBeTruthy();
    expect(await screen.findByText("Refreshed on return")).toBeTruthy();
  });

  test("a ticket still being created is shown but cannot be opened or dragged", () => {
    appCommandStore(kanbanStore).setState({
      pendingTasks: [makeTask({ id: "pending-ticket:1", title: "Just created" })],
      tasksSource: "none",
    });
    renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
    expect(screen.getByRole("status", { name: "Loading tickets" })).toBeTruthy();
    expect(screen.queryByText("Drop tasks here") === null).toBe(true);
    const card = screen.getByTestId("kanban-card-pending");
    expect(within(card).getByText("Just created")).toBeTruthy();
    expect(within(card).getByText("Saving…")).toBeTruthy();
    expect(screen.queryByTestId("kanban-card") === null).toBe(true);
    expect(within(card).queryByRole("button") === null).toBe(true);
    fireEvent.click(card);
    expect(screen.queryByRole("dialog") === null).toBe(true);
  });
});
