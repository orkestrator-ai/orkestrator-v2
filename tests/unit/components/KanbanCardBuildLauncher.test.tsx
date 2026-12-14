import { useState } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { KanbanTask } from "@/stores/kanbanStore";
import { mockToastError as toastErrorMock } from "../../mocks/sonner";

// Snapshot-and-restore the narrow app modules stubbed here so the global Bun
// module cache does not leak these fakes into sibling suites.
import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { kanbanTask } from "../../../apps/web/src/test/kanban-task";
import { appCommandScope } from "@/lib/node-scope-slots";
import { stopWatchingSetups } from "@/components/kanban/kanban-build-start";
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };

type StartBuild = ReturnType<typeof realUseBuildPipeline.useBuildPipeline>["startBuild"];
const startBuildMock = mock(
  async (..._args: Parameters<StartBuild>): Promise<string | undefined> => "pipeline-1",
);
const getCachedOpenCodeModelCatalogMock = mock(
  async (_projectId: string) =>
    null as Awaited<ReturnType<typeof realBackend.getCachedOpenCodeModelCatalog>>,
);

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({ startBuild: startBuildMock, navigateToBuild: mock(() => {}) }),
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getCachedOpenCodeModelCatalog: getCachedOpenCodeModelCatalogMock,
}));

const { KanbanCardBuildLauncher } = await import("@/components/kanban/KanbanBoardTicketActions");
const { kanbanStore } = await import("@/stores/kanbanStore");
const { buildPipelineStore } = await import("@/stores/buildPipelineStore");
const { projectStore } = await import("@/stores/projectStore");
const { buildPipelineFixture } = await import("@/test/build-pipeline-fixture");
const initialKanbanState = appCommandStore(kanbanStore).getState();

const BODY_READ_FAILED = "Could not load this ticket's details. Try Build again.";

function wholeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Existing task",
    description: "The whole description",
    acceptanceCriteria: "- It builds from the whole ticket",
    status: "backlog",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    comments: [
      { id: "comment-1", text: "A comment the build needs", createdAt: "2026-01-01T00:00:00.000Z" },
    ],
    images: [],
    prUrl: null,
    ...overrides,
  } as KanbanTask);
}

/** The board's body-free row for a ticket (`omitBodies`). */
function boardRow(task: KanbanTask): KanbanTask {
  return {
    ...task,
    description: "",
    acceptanceCriteria: "",
    comments: [],
    commentCount: task.comments.length,
    bodyOmitted: true,
    sections: { ...task.sections, acceptanceCriteria: [] },
  } as KanbanTask;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function setRefresh(implementation: (projectId: string, taskId: string) => Promise<boolean>) {
  const refreshTask = mock(implementation);
  appCommandStore(kanbanStore).setState({ refreshTask });
  return refreshTask;
}

function BoardLauncher({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState<string | null>(taskId);
  return (
    <KanbanCardBuildLauncher projectId="project-1" taskId={open} onClose={() => setOpen(null)} />
  );
}

function confirmLauncher() {
  const where = screen.getByRole("radiogroup", { name: "Where it runs" });
  fireEvent.click(within(where).getByRole("radio", { name: /^Container/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start build" }));
}

describe("KanbanCardBuildLauncher", () => {
  let logs: LogCapture;

  beforeEach(() => {
    logs = captureLogs();
    cleanup();
    toastErrorMock.mockClear();
    startBuildMock.mockClear();
    startBuildMock.mockResolvedValue("pipeline-1");
    getCachedOpenCodeModelCatalogMock.mockReset();
    getCachedOpenCodeModelCatalogMock.mockResolvedValue(null);
    appCommandStore(kanbanStore).setState({
      ...initialKanbanState,
      tasks: [],
      currentProjectId: "project-1",
      buildStarts: new Map(),
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project One",
          gitUrl: "https://example.test/project-one.git",
          localPath: "/work/project-one",
          addedAt: "2026-08-11T00:00:00.000Z",
          order: 0,
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    stopWatchingSetups(appCommandScope());
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [] });
    logs.restore();
  });

  afterAll(() => {
    mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.restore();
  });

  test("a body-free board row is read whole before the build starts", async () => {
    const whole = wholeTask();
    appCommandStore(kanbanStore).setState({ tasks: [boardRow(whole)] });
    const read = deferred<void>();
    const refreshTask = setRefresh(async () => {
      await read.promise;
      appCommandStore(kanbanStore).setState({ tasks: [whole] });
      return true;
    });

    renderInAppCommandScope(<BoardLauncher taskId={whole.id} />);
    // The launcher starts reading the ticket as soon as it opens.
    expect(refreshTask).toHaveBeenCalledWith("project-1", whole.id);
    confirmLauncher();
    expect(startBuildMock).not.toHaveBeenCalled();

    await act(async () => read.resolve());
    await waitFor(() => expect(startBuildMock).toHaveBeenCalledTimes(1));
    const built = startBuildMock.mock.calls[0]![0] as KanbanTask;
    expect(built.bodyOmitted).toBeUndefined();
    expect(built.description).toBe("The whole description");
    expect(built.acceptanceCriteria).toBe("- It builds from the whole ticket");
    expect(built.comments.map((comment) => comment.text)).toEqual(["A comment the build needs"]);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("a failed body read starts nothing and says to try again", async () => {
    const whole = wholeTask();
    appCommandStore(kanbanStore).setState({ tasks: [boardRow(whole)] });
    setRefresh(async () => false);

    renderInAppCommandScope(<BoardLauncher taskId={whole.id} />);
    confirmLauncher();

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(BODY_READ_FAILED));
    expect(startBuildMock).not.toHaveBeenCalled();
    expect(appCommandStore(kanbanStore).getState().buildStarts.has(whole.id)).toBe(false);
  });

  test("a ticket deleted during the read starts nothing", async () => {
    const whole = wholeTask();
    appCommandStore(kanbanStore).setState({ tasks: [boardRow(whole)] });
    const read = deferred<void>();
    setRefresh(async () => {
      await read.promise;
      appCommandStore(kanbanStore).setState({ tasks: [] });
      return true;
    });

    renderInAppCommandScope(<BoardLauncher taskId={whole.id} />);
    confirmLauncher();
    await act(async () => read.resolve());

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("This ticket was removed from the board"),
    );
    expect(startBuildMock).not.toHaveBeenCalled();
  });

  test("a build that started elsewhere during the read is not started again", async () => {
    const whole = wholeTask({ buildPipelineId: "pipeline-running" });
    appCommandStore(kanbanStore).setState({ tasks: [boardRow(whole)] });
    const read = deferred<void>();
    setRefresh(async () => {
      await read.promise;
      appCommandStore(kanbanStore).setState({ tasks: [whole] });
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([
          [
            "pipeline-running",
            buildPipelineFixture({ id: "pipeline-running", taskId: whole.id, phase: "building" }),
          ],
        ]),
      });
      return true;
    });

    renderInAppCommandScope(<BoardLauncher taskId={whole.id} />);
    confirmLauncher();
    await act(async () => read.resolve());

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("This ticket's build is already running"),
    );
    expect(startBuildMock).not.toHaveBeenCalled();
  });

  test("a whole ticket starts at once without another read", () => {
    const whole = wholeTask();
    appCommandStore(kanbanStore).setState({ tasks: [whole] });
    const refreshTask = setRefresh(async () => true);

    renderInAppCommandScope(<BoardLauncher taskId={whole.id} />);
    confirmLauncher();

    expect(refreshTask).not.toHaveBeenCalled();
    expect(startBuildMock).toHaveBeenCalledTimes(1);
    expect(startBuildMock.mock.calls[0]![0]).toBe(whole);
  });
});
