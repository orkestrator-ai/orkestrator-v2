import { resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as realBackend from "@/lib/backend";
import type { KanbanTask } from "@/lib/backend";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { appCommandScope } from "@/lib/node-scope-slots";
// The shared sonner replacement lives in tests/setup.ts; a competing local
// mock.module for it would leak through Bun's global module cache.
import { mockToastError, mockToastInfo, mockToastWarning } from "../../../../tests/mocks/sonner";
import { buildPipelineStore } from "./buildPipelineStore";
import { appCommandStore } from "@/test/app-command-store";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";

const realBackendSnapshot = { ...realBackend };
const clearTaskBuildStatusMock = mock(async (taskId: string) => ({
  task: task({ id: taskId, environmentId: undefined, buildPipelineId: undefined }),
  removedPipelineIds: [] as string[],
}));
const getProjectNotesMock = mock(async (_projectId: string) => ({ content: "" }));
const savedNotes = async (_projectId: string, content: string, base: number) => ({
  conflict: false,
  note: { content, revision: base + 1 },
});
const saveProjectNotesMock = mock(savedNotes);
const getKanbanTasksMock = mock(async () => [] as KanbanTask[]);
type BoardRead =
  | { status: "unchanged"; generation: string; revision: string }
  | {
      status: "changed";
      rows: KanbanTask[];
      knowledge: { generation: string; revision: string } | null;
    };
// The store's board read (network-bytes 2002). Unless a test says otherwise
// it answers like a backend that predates the conditional form, with the
// rows `getKanbanTasksMock` gives.
const getKanbanBoardMock = mock(
  async (
    _projectId: string,
    _known: { generation: string; revision: string },
  ): Promise<BoardRead> => ({
    status: "changed",
    rows: await getKanbanTasksMock(),
    knowledge: null,
  }),
);
const getKanbanTaskMock = mock(
  async (_projectId: string, _taskId: string) => null as KanbanTask | null,
);
const addKanbanTaskMock = mock(
  async (_projectId: string, _title: string, _description: string, _requestId?: string) => task(),
);
const updateKanbanTaskMock = mock(async () => task());
const deleteKanbanTaskMock = mock(async () => {});
const addKanbanCommentMock = mock(async () => task());
const deleteKanbanCommentMock = mock(async () => task());
const addKanbanImageMock = mock(async () => task());
const deleteKanbanImageMock = mock(async () => task());

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  clearTaskBuildStatus: clearTaskBuildStatusMock,
  getProjectNotes: getProjectNotesMock,
  saveProjectNotes: saveProjectNotesMock,
  getKanbanTasks: getKanbanTasksMock,
  getKanbanBoard: getKanbanBoardMock,
  getKanbanTask: getKanbanTaskMock,
  addKanbanTask: addKanbanTaskMock,
  updateKanbanTask: updateKanbanTaskMock,
  deleteKanbanTask: deleteKanbanTaskMock,
  addKanbanComment: addKanbanCommentMock,
  deleteKanbanComment: deleteKanbanCommentMock,
  addKanbanImage: addKanbanImageMock,
  deleteKanbanImage: deleteKanbanImageMock,
}));

const {
  findTaskForEnvironment,
  kanbanCommentCount,
  isPendingCommentId,
  isPendingTicketId,
  kanbanCreateResultId,
  kanbanStore,
  MAX_CACHED_KANBAN_BOARDS,
  MAX_KANBAN_BUILD_STARTS,
  TICKET_READ_RETRY_MS,
} = await import("./kanbanStore");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: "task-1",
    projectId: "project-1",
    title: "Task",
    description: "",
    acceptanceCriteria: "",
    kind: "feature",
    sections: {},
    status: "in-progress",
    comments: [],
    images: [],
    createdAt: "",
    order: 0,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("kanbanStore build starts", () => {
  beforeEach(() => {
    appCommandStore(kanbanStore).setState({ buildStarts: new Map() });
  });

  test("records, replaces and forgets a ticket's start", () => {
    const store = appCommandStore(kanbanStore);
    store.getState().setBuildStart("task-1", { status: "starting", startedAt: "a" });
    store
      .getState()
      .setBuildStart("task-1", { status: "failed", error: "No Docker", failedAt: "b" });
    expect(store.getState().buildStarts.get("task-1")).toEqual({
      status: "failed",
      error: "No Docker",
      failedAt: "b",
    });
    store.getState().setBuildStart("task-1", null);
    expect(store.getState().buildStarts.size).toBe(0);
  });

  test("keeps at most the bound, dropping the oldest", () => {
    const store = appCommandStore(kanbanStore);
    for (let index = 0; index <= MAX_KANBAN_BUILD_STARTS; index += 1) {
      store.getState().setBuildStart(`task-${index}`, { status: "starting", startedAt: "a" });
    }
    expect(store.getState().buildStarts.size).toBe(MAX_KANBAN_BUILD_STARTS);
    expect(store.getState().buildStarts.has("task-0")).toBe(false);
  });
});

describe("kanbanStore.clearTaskBuildStatus", () => {
  beforeEach(() => {
    clearTaskBuildStatusMock.mockReset();
    clearTaskBuildStatusMock.mockImplementation(async (taskId: string) => ({
      task: task({ id: taskId, environmentId: undefined, buildPipelineId: undefined }),
      removedPipelineIds: [],
    }));
    mockToastWarning.mockClear();
    mockToastError.mockClear();
    appCommandStore(kanbanStore).setState({
      tasks: [task()],
      buildStarts: new Map(),
      isLoading: false,
      currentProjectId: "project-1",
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
  });

  test("delegates the authoritative cleanup and applies the returned task", async () => {
    appCommandStore(kanbanStore)
      .getState()
      .setBuildStart("task-1", { status: "failed", error: "No Docker", failedAt: "a" });
    await appCommandStore(kanbanStore).getState().clearTaskBuildStatus("task-1");

    // A failed start this window remembers is cleared with the rest.
    expect(appCommandStore(kanbanStore).getState().buildStarts.has("task-1")).toBe(false);

    expect(clearTaskBuildStatusMock).toHaveBeenCalledWith("task-1");
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.buildPipelineId).toBeUndefined();
  });

  test("does not send a clear while a launch is pending for a linked ticket", async () => {
    const store = appCommandStore(kanbanStore);
    const prior = task({ environmentId: "env-1", buildPipelineId: "old-pipeline" });
    const starting = { status: "starting", startedAt: "now" } as const;
    store.setState({ tasks: [prior], buildStarts: new Map([[prior.id, starting]]) });
    await store.getState().clearTaskBuildStatus(prior.id);
    expect(clearTaskBuildStatusMock).not.toHaveBeenCalled();
    expect(store.getState().buildStarts.get(prior.id)).toBe(starting);
  });

  test("a clear response preserves a newer launch reservation", async () => {
    const store = appCommandStore(kanbanStore);
    const response = deferred<Awaited<ReturnType<typeof clearTaskBuildStatusMock>>>();
    clearTaskBuildStatusMock.mockReturnValueOnce(response.promise);
    const clearing = store.getState().clearTaskBuildStatus("task-1");
    const starting = { status: "starting", startedAt: "now" } as const;
    store.getState().setBuildStart("task-1", starting);
    const pending = store.getState().pendingBuildStatusClear("task-1");
    expect(pending).toBeDefined();
    response.resolve({ task: task({ buildPipelineId: undefined }), removedPipelineIds: [] });
    await clearing;
    expect(store.getState().buildStarts.get("task-1")).toBe(starting);
    expect(store.getState().pendingBuildStatusClear("task-1")).toBeUndefined();
  });

  test("removes all cached pipelines for the task after the backend succeeds", async () => {
    const first = buildPipelineFixture({
      id: "pipeline-a",
      taskId: "task-1",
      environmentId: "env-a",
    });
    const second = buildPipelineFixture({
      id: "pipeline-b",
      taskId: "task-1",
      environmentId: "env-b",
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([
        [first.id, first],
        [second.id, second],
      ]),
      buildEnvironmentIds: new Set(["env-a", "env-b"]),
    });

    await appCommandStore(kanbanStore).getState().clearTaskBuildStatus("task-1");

    expect(appCommandStore(buildPipelineStore).getState().pipelines.size).toBe(0);
  });

  test("fails closed when authoritative pipeline cleanup fails", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-fail",
      taskId: "task-1",
    });
    appCommandStore(kanbanStore).setState({
      tasks: [task({ buildPipelineId: pipeline.id, environmentId: "env-1" })],
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([[pipeline.id, pipeline]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });
    clearTaskBuildStatusMock.mockRejectedValueOnce(new Error("cleanup failed"));

    await appCommandStore(kanbanStore).getState().clearTaskBuildStatus("task-1");

    expect(appCommandStore(kanbanStore).getState().tasks[0]?.buildPipelineId).toBe(pipeline.id);
    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-fail")).toBe(
      true,
    );
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  test("clears the task without warning when every delete succeeds", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-ok",
      taskId: "task-1",
    });
    appCommandStore(kanbanStore).setState({
      tasks: [task({ buildPipelineId: pipeline.id, environmentId: "env-1" })],
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([[pipeline.id, pipeline]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    await appCommandStore(kanbanStore).getState().clearTaskBuildStatus("task-1");

    expect(mockToastWarning).not.toHaveBeenCalled();
  });

  // A rejection from the task update itself is a different failure: nothing was
  // unlinked, so the renderer must not pretend it was.
  test("leaves renderer state alone when the task update itself fails", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-update-fail",
      taskId: "task-1",
    });
    appCommandStore(kanbanStore).setState({
      tasks: [task({ buildPipelineId: pipeline.id, environmentId: "env-1" })],
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([[pipeline.id, pipeline]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });
    clearTaskBuildStatusMock.mockRejectedValueOnce(new Error("update failed"));

    await appCommandStore(kanbanStore).getState().clearTaskBuildStatus("task-1");

    expect(appCommandStore(kanbanStore).getState().tasks[0]?.buildPipelineId).toBe(
      "pipeline-update-fail",
    );
    expect(
      appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-update-fail"),
    ).toBe(true);
  });
});

describe("kanbanStore project notes", () => {
  beforeEach(() => {
    getProjectNotesMock.mockReset();
    getProjectNotesMock.mockResolvedValue({ content: "" });
    saveProjectNotesMock.mockReset();
    saveProjectNotesMock.mockImplementation(savedNotes);
    appCommandStore(kanbanStore).setState({
      notes: "",
      notesRevision: 0,
      notesLoading: false,
      notesLoaded: false,
      notesError: null,
      currentNotesProjectId: null,
    });
  });

  test("clears the previous project's notes before it awaits the fetch", () => {
    const pending = deferred<{ content: string }>();
    appCommandStore(kanbanStore).setState({
      notes: "private notes from project 1",
      currentNotesProjectId: "project-1",
      notesError: "stale failure",
    });
    getProjectNotesMock.mockImplementationOnce(() => pending.promise);

    const load = appCommandStore(kanbanStore).getState().loadNotes("project-2");

    // Synchronously, before any await: an editor that rerenders during the load
    // must never see another project's content.
    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "",
      notesLoading: true,
      notesError: null,
      currentNotesProjectId: "project-2",
    });
    pending.resolve({ content: "project 2 notes" });
    return load;
  });

  test("loads notes and publishes the selected project", async () => {
    getProjectNotesMock.mockResolvedValue({ content: "project notes" });

    await appCommandStore(kanbanStore).getState().loadNotes("project-1");

    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "project notes",
      notesLoading: false,
      currentNotesProjectId: "project-1",
    });
  });

  test("follows how many versions wait for a choice, and forgets it with the project", async () => {
    const store = appCommandStore(kanbanStore);
    getProjectNotesMock.mockResolvedValueOnce({ content: "a", undecided: 2 } as never);
    await store.getState().loadNotes("project-1");
    expect(store.getState().notesUndecided).toBe(2);
    await store.getState().loadNotes("project-1");
    expect(store.getState().notesUndecided).toBe(0);
    store.setState({ notesUndecided: 1 });
    void store.getState().loadNotes("project-2");
    expect(store.getState().notesUndecided).toBe(0);
  });

  test("the newest of two answers for one revision wins, in whatever order they arrive", async () => {
    const older = Promise.withResolvers<never>();
    const store = appCommandStore(kanbanStore);
    getProjectNotesMock.mockImplementationOnce(() => older.promise);
    const first = store.getState().loadNotes("project-1");
    getProjectNotesMock.mockResolvedValueOnce({ content: "a", revision: 5 } as never);
    await store.getState().loadNotes("project-1");
    expect(store.getState()).toMatchObject({ notesUndecided: 0, notesLoading: false });
    older.resolve({ content: "a", revision: 5, undecided: 1 } as never);
    await first;
    expect(store.getState()).toMatchObject({ notesRevision: 5, notesUndecided: 0 });
  });

  test("clears the previous project's notes before a failed load becomes editable", async () => {
    appCommandStore(kanbanStore).setState({ notes: "private notes from project 1" });
    getProjectNotesMock.mockRejectedValue(new Error("unavailable"));

    await appCommandStore(kanbanStore).getState().loadNotes("project-2");

    // The lack of a successful snapshot keeps the editor disabled: an empty enabled editor
    // saves its first keystroke over the project's real notes.
    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "",
      notesLoading: false,
      notesError: "unavailable",
      currentNotesProjectId: "project-2",
    });
  });

  test("retains the loaded snapshot during a failed same-project refresh", async () => {
    getProjectNotesMock.mockResolvedValueOnce({ content: "known notes" });
    await appCommandStore(kanbanStore).getState().loadNotes("project-1");
    const refresh = deferred<{ content: string }>();
    getProjectNotesMock.mockImplementationOnce(() => refresh.promise);
    const loading = appCommandStore(kanbanStore).getState().loadNotes("project-1");
    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "known notes",
      notesLoaded: true,
      notesLoading: true,
    });
    refresh.reject(new Error("refresh unavailable"));
    await loading;
    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "known notes",
      notesLoaded: true,
      notesLoading: false,
      notesError: "refresh unavailable",
    });
  });

  test("clears a load error once a retry succeeds", async () => {
    getProjectNotesMock.mockRejectedValueOnce("not an Error");
    await appCommandStore(kanbanStore).getState().loadNotes("project-1");
    expect(appCommandStore(kanbanStore).getState().notesError).toBe("not an Error");

    getProjectNotesMock.mockResolvedValueOnce({ content: "recovered" });
    await appCommandStore(kanbanStore).getState().loadNotes("project-1");

    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "recovered",
      notesError: null,
      notesLoading: false,
    });
  });

  test("does not record a failure against a project the user already left", async () => {
    const older = deferred<{ content: string }>();
    getProjectNotesMock
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce({ content: "new project" });

    const first = appCommandStore(kanbanStore).getState().loadNotes("project-1");
    await appCommandStore(kanbanStore).getState().loadNotes("project-2");
    older.reject(new Error("older failure"));
    await first;

    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "new project",
      notesError: null,
      currentNotesProjectId: "project-2",
    });
  });

  test("ignores an older load after navigation to another project", async () => {
    const older = deferred<{ content: string }>();
    getProjectNotesMock
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce({ content: "new project" });

    const first = appCommandStore(kanbanStore).getState().loadNotes("project-1");
    await appCommandStore(kanbanStore).getState().loadNotes("project-2");
    older.resolve({ content: "old project" });
    await first;

    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      notes: "new project",
      currentNotesProjectId: "project-2",
      notesLoading: false,
    });
  });

  test("saves notes only into the project that is still selected", async () => {
    appCommandStore(kanbanStore).setState({
      currentNotesProjectId: "project-2",
      notes: "project 2",
    });

    await appCommandStore(kanbanStore).getState().saveNotes("project-1", "project 1 update", 0);

    expect(saveProjectNotesMock).toHaveBeenCalledWith("project-1", "project 1 update", 0);
    expect(appCommandStore(kanbanStore).getState().notes).toBe("project 2");
  });

  test("rethrows save failures without changing the current notes", async () => {
    appCommandStore(kanbanStore).setState({
      currentNotesProjectId: "project-1",
      notes: "original",
    });
    saveProjectNotesMock.mockRejectedValue(new Error("disk full"));

    await expect(
      appCommandStore(kanbanStore).getState().saveNotes("project-1", "replacement", 0),
    ).rejects.toThrow("disk full");
    expect(appCommandStore(kanbanStore).getState().notes).toBe("original");
  });
});

describe("kanbanStore task actions", () => {
  beforeEach(() => {
    resetWindowScopeForTests();
    getKanbanTasksMock.mockReset();
    addKanbanTaskMock.mockReset();
    updateKanbanTaskMock.mockReset();
    deleteKanbanTaskMock.mockReset();
    addKanbanCommentMock.mockReset();
    deleteKanbanCommentMock.mockReset();
    addKanbanImageMock.mockReset();
    deleteKanbanImageMock.mockReset();
    getKanbanTasksMock.mockResolvedValue([]);
    addKanbanTaskMock.mockResolvedValue(task());
    updateKanbanTaskMock.mockResolvedValue(task());
    deleteKanbanTaskMock.mockResolvedValue(undefined);
    addKanbanCommentMock.mockResolvedValue(task());
    deleteKanbanCommentMock.mockResolvedValue(task());
    addKanbanImageMock.mockResolvedValue(task());
    deleteKanbanImageMock.mockResolvedValue(task());
    appCommandStore(kanbanStore).setState({ tasks: [], isLoading: false, currentProjectId: null });
  });

  test.each(["project-1", "project-2"])(
    "ignores an older response after loading %s",
    async (projectId) => {
      const stale = deferred<KanbanTask[]>();
      const current = task({ id: "new", projectId });
      getKanbanTasksMock
        .mockImplementationOnce(() => stale.promise)
        .mockResolvedValueOnce([current]);
      const board = appCommandStore(kanbanStore);
      const first = board.getState().loadTasks("project-1");
      await board.getState().loadTasks(projectId);
      stale.resolve([task({ id: "old" })]);
      await first;
      expect(board.getState()).toMatchObject({
        currentProjectId: projectId,
        isLoading: false,
        taskLoadResult: "loaded",
        tasks: [current],
      });
    },
  );

  test("finds environment tasks directly and through kanban-owned pipelines", () => {
    const direct = task({ id: "direct", environmentId: "env-direct" });
    appCommandStore(kanbanStore).setState({ tasks: [direct] });
    expect(findTaskForEnvironment("env-direct", appCommandScope())).toEqual({
      task: direct,
      taskId: "direct",
    });

    const pipeline = buildPipelineFixture({
      id: "pipeline-fallback",
      taskId: "fallback-task",
      environmentId: "env-fallback",
      source: { type: "kanban", taskId: "fallback-task" },
    });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map([[pipeline.id, pipeline]]) });
    expect(findTaskForEnvironment("env-fallback", appCommandScope())).toEqual({
      task: undefined,
      taskId: "fallback-task",
    });
    expect(findTaskForEnvironment("missing", appCommandScope())).toEqual({
      task: undefined,
      taskId: undefined,
    });
  });

  test("adds, updates, and deletes tasks", async () => {
    addKanbanTaskMock.mockResolvedValueOnce(task({ id: "created", title: "Created" }));
    await expect(
      appCommandStore(kanbanStore).getState().addTask("project-1", "Created", "Description"),
    ).resolves.toBe("created");
    updateKanbanTaskMock.mockResolvedValueOnce(task({ id: "created", title: "Updated" }));
    await appCommandStore(kanbanStore).getState().updateTask("created", { title: "Updated" });
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.title).toBe("Updated");
    await appCommandStore(kanbanStore).getState().deleteTask("created");
    expect(appCommandStore(kanbanStore).getState().tasks).toEqual([]);
  });

  test("moves optimistically, adopts success, and rolls back failure", async () => {
    appCommandStore(kanbanStore).setState({ tasks: [task({ status: "backlog" })] });
    updateKanbanTaskMock.mockResolvedValueOnce(task({ status: "done" }));
    await appCommandStore(kanbanStore).getState().moveTask("task-1", "done");
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.status).toBe("done");

    updateKanbanTaskMock.mockRejectedValueOnce(new Error("offline"));
    await appCommandStore(kanbanStore).getState().moveTask("task-1", "in-progress");
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.status).toBe("done");
    const calls = updateKanbanTaskMock.mock.calls.length;
    await appCommandStore(kanbanStore).getState().moveTask("missing", "backlog");
    await appCommandStore(kanbanStore).getState().moveTask("task-1", "done");
    expect(updateKanbanTaskMock).toHaveBeenCalledTimes(calls);
  });

  test("explains a move the backend kept back because the ticket is still being built", async () => {
    appCommandStore(kanbanStore).setState({ tasks: [task({ status: "in-progress" })] });
    mockToastInfo.mockClear();
    updateKanbanTaskMock.mockResolvedValueOnce(task({ status: "in-progress" }));
    await appCommandStore(kanbanStore).getState().moveTask("task-1", "backlog");
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.status).toBe("in-progress");
    expect(mockToastInfo.mock.calls[0]?.[0]).toBe("This ticket is still being built");

    mockToastInfo.mockClear();
    updateKanbanTaskMock.mockResolvedValueOnce(task({ status: "review" }));
    await appCommandStore(kanbanStore).getState().moveTask("task-1", "review");
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "explains a remote correction even if the refresh arrives first: %s",
    async (refreshFirst) => {
      const board = appCommandStore(kanbanStore);
      board.setState({
        currentProjectId: "project-1",
        tasks: [task({ status: "in-progress", sync: { seq: 1, revs: { status: 1 } } })],
      });
      mockToastInfo.mockClear();
      const response = deferred<KanbanTask>();
      updateKanbanTaskMock.mockReturnValueOnce(response.promise);
      const move = board.getState().moveTask("task-1", "backlog");
      const restored = task({
        status: "in-progress",
        sync: { seq: 3, revs: { status: 3 }, rejectedStatusRevision: 2 },
      });
      const refresh = async () => {
        getKanbanTasksMock.mockResolvedValueOnce([restored]);
        await board.getState().loadTasks("project-1");
      };
      if (refreshFirst) await refresh();
      response.resolve(task({ status: "backlog", sync: { seq: 2, revs: { status: 2 } } }));
      await move;
      await refresh();
      expect(board.getState().tasks[0]?.status).toBe("in-progress");
      expect(mockToastInfo).toHaveBeenCalledTimes(1);
      expect(mockToastInfo.mock.calls[0]?.[0]).toBe("This ticket is still being built");
    },
  );

  test("applies comment and image mutations", async () => {
    appCommandStore(kanbanStore).setState({ tasks: [task()] });
    addKanbanCommentMock.mockResolvedValueOnce(task({ title: "comment added" }));
    deleteKanbanCommentMock.mockResolvedValueOnce(task({ title: "comment deleted" }));
    addKanbanImageMock.mockResolvedValueOnce(task({ title: "image added" }));
    deleteKanbanImageMock.mockResolvedValueOnce(task({ title: "image deleted" }));
    await appCommandStore(kanbanStore).getState().addComment("task-1", "hello");
    await appCommandStore(kanbanStore).getState().deleteComment("task-1", "comment-1");
    await appCommandStore(kanbanStore).getState().addImage("task-1", "image.png", "base64");
    await appCommandStore(kanbanStore).getState().deleteImage("task-1", "image-1");
    expect(appCommandStore(kanbanStore).getState().tasks[0]?.title).toBe("image deleted");
  });

  test("contains backend failures without corrupting cached tasks", async () => {
    appCommandStore(kanbanStore).setState({ tasks: [task()] });
    getKanbanTasksMock.mockRejectedValueOnce(new Error("load failed"));
    await appCommandStore(kanbanStore).getState().loadTasks("project-1");
    expect(appCommandStore(kanbanStore).getState()).toMatchObject({
      isLoading: false,
      taskLoadResult: "failed",
    });
    addKanbanTaskMock.mockRejectedValueOnce(new Error("add failed"));
    await expect(
      appCommandStore(kanbanStore).getState().addTask("project-1", "x", "y"),
    ).resolves.toBeUndefined();
    for (const action of [
      () => appCommandStore(kanbanStore).getState().updateTask("task-1", { title: "x" }),
      () => appCommandStore(kanbanStore).getState().deleteTask("task-1"),
      () => appCommandStore(kanbanStore).getState().addComment("task-1", "x"),
      () => appCommandStore(kanbanStore).getState().deleteComment("task-1", "comment"),
      () => appCommandStore(kanbanStore).getState().addImage("task-1", "x", "y"),
      () => appCommandStore(kanbanStore).getState().deleteImage("task-1", "image"),
    ]) {
      updateKanbanTaskMock.mockRejectedValueOnce(new Error("ignored"));
      deleteKanbanTaskMock.mockRejectedValueOnce(new Error("ignored"));
      addKanbanCommentMock.mockRejectedValueOnce(new Error("ignored"));
      deleteKanbanCommentMock.mockRejectedValueOnce(new Error("ignored"));
      addKanbanImageMock.mockRejectedValueOnce(new Error("ignored"));
      deleteKanbanImageMock.mockRejectedValueOnce(new Error("ignored"));
      await action();
    }
    expect(appCommandStore(kanbanStore).getState().tasks).toEqual([task()]);
  });
});

describe("kanbanStore board cache and immediate edits", () => {
  // The store and its board cache live for the whole file, so each test
  // uses its own project ids.
  let run = 0;
  const projectId = (name: string) => `cache-${run}-${name}`;
  const board = () => appCommandStore(kanbanStore);

  beforeEach(() => {
    run += 1;
    getKanbanTasksMock.mockReset();
    addKanbanTaskMock.mockReset();
    updateKanbanTaskMock.mockReset();
    deleteKanbanTaskMock.mockReset();
    addKanbanCommentMock.mockReset();
    deleteKanbanCommentMock.mockReset();
    addKanbanImageMock.mockReset();
    deleteKanbanImageMock.mockReset();
    mockToastError.mockClear();
    board().setState({
      tasks: [],
      isLoading: false,
      currentProjectId: null,
      taskLoadResult: null,
      tasksSource: "none",
    });
  });

  async function open(id: string, tasks: KanbanTask[]) {
    getKanbanTasksMock.mockResolvedValueOnce(tasks);
    await board().getState().loadTasks(id);
  }

  test("returning to a board shows its cached cards before the read answers", async () => {
    const first = projectId("a");
    const second = projectId("b");
    const cards = [task({ id: "a-1", projectId: first })];
    await open(first, cards);
    await open(second, [task({ id: "b-1", projectId: second })]);

    const read = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValueOnce(read.promise);
    const returning = board().getState().loadTasks(first);
    expect(board().getState()).toMatchObject({
      currentProjectId: first,
      isLoading: true,
      tasksSource: "cache",
      tasks: cards,
    });

    const fresh = [task({ id: "a-1", projectId: first, title: "Renamed" })];
    read.resolve(fresh);
    await returning;
    expect(board().getState()).toMatchObject({
      tasksSource: "backend",
      taskLoadResult: "loaded",
      tasks: fresh,
    });
  });

  test("a board keeps only the loaded project's tickets", async () => {
    const id = projectId("own");
    const own = task({ id: "own-1", projectId: id });
    await open(id, [own, task({ id: "other-1", projectId: projectId("other") })]);
    expect(board().getState()).toMatchObject({
      currentProjectId: id,
      taskLoadResult: "loaded",
      tasks: [own],
    });
  });

  test("a board with nothing cached reports no source until the read answers", async () => {
    const id = projectId("new");
    const read = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValueOnce(read.promise);
    const loading = board().getState().loadTasks(id);
    expect(board().getState()).toMatchObject({ tasksSource: "none", taskLoadResult: null });
    read.resolve([]);
    await loading;
    expect(board().getState()).toMatchObject({ tasksSource: "backend", taskLoadResult: "loaded" });
  });

  test("a failed read keeps the cached cards, marked as from the cache", async () => {
    const first = projectId("a");
    const cards = [task({ id: "a-1", projectId: first })];
    await open(first, cards);
    await open(projectId("b"), []);
    getKanbanTasksMock.mockRejectedValueOnce(new Error("offline"));
    await board().getState().loadTasks(first);
    expect(board().getState()).toMatchObject({
      tasksSource: "cache",
      taskLoadResult: "failed",
      tasks: cards,
    });
  });

  test("a late answer for a board the user left does not replace the current board", async () => {
    const left = projectId("left");
    const current = projectId("current");
    const late = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValueOnce(late.promise);
    const leaving = board().getState().loadTasks(left);
    const currentCards = [task({ id: "c-1", projectId: current })];
    await open(current, currentCards);
    late.resolve([task({ id: "l-1", projectId: left })]);
    await leaving;
    expect(board().getState()).toMatchObject({ currentProjectId: current, tasks: currentCards });
  });

  test("keeps a bounded number of boards, dropping the least recently opened", async () => {
    const ids = Array.from({ length: MAX_CACHED_KANBAN_BOARDS + 1 }, (_, index) =>
      projectId(`p${index}`),
    );
    for (const id of ids) await open(id, [task({ id: `${id}-card`, projectId: id })]);
    const read = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValue(read.promise);
    // The fifth board already displaced the first.
    const evicted = board().getState().loadTasks(ids[0]!);
    expect(board().getState().tasksSource).toBe("none");
    const retained = board().getState().loadTasks(ids.at(-1)!);
    expect(board().getState().tasksSource).toBe("cache");
    read.resolve([]);
    await Promise.all([evicted, retained]);
    getKanbanTasksMock.mockReset();
  });

  test("a created ticket is on the board before the backend answers", async () => {
    const id = projectId("create");
    await open(id, [task({ id: "existing", projectId: id, status: "backlog", order: 4 })]);
    const created = deferred<KanbanTask>();
    addKanbanTaskMock.mockReturnValueOnce(created.promise);
    const adding = board().getState().addTask(id, "New ticket", "Why it matters");

    const placeholder = board()
      .getState()
      .pendingTasks.find((t) => t.title === "New ticket");
    expect(placeholder).toBeDefined();
    expect(isPendingTicketId(placeholder!.id)).toBe(true);
    expect(placeholder).toMatchObject({ projectId: id, status: "backlog", order: 5 });
    expect(placeholder!.sections.summary).toBe("Why it matters");

    const saved = task({ id: "saved", projectId: id, title: "New ticket", status: "backlog" });
    created.resolve(saved);
    await expect(adding).resolves.toBe("saved");
    expect(
      board()
        .getState()
        .tasks.map((t) => t.id),
    ).toEqual(["existing", "saved"]);
  });

  test("a failed create removes the ticket and says so", async () => {
    const id = projectId("create-fails");
    await open(id, []);
    const created = deferred<KanbanTask>();
    addKanbanTaskMock.mockReturnValueOnce(created.promise);
    const adding = board().getState().addTask(id, "Doomed", "");
    expect(board().getState().pendingTasks).toHaveLength(1);
    created.reject(new Error("offline"));
    await expect(adding).resolves.toBeUndefined();
    expect(board().getState().tasks).toEqual([]);
    expect(mockToastError.mock.calls[0]?.[0]).toBe("Could not create ticket");
  });

  test("a refresh while creating keeps the new ticket, and its answer does not duplicate it", async () => {
    const id = projectId("create-refresh");
    await open(id, []);
    const created = deferred<KanbanTask>();
    addKanbanTaskMock.mockReturnValueOnce(created.promise);
    const adding = board().getState().addTask(id, "Racing", "");
    const requestId = addKanbanTaskMock.mock.calls[0]![3]!;
    const saved = task({
      id: kanbanCreateResultId(id, requestId),
      projectId: id,
      title: "Racing",
      status: "backlog",
    });

    await open(id, [saved]);
    expect(
      board()
        .getState()
        .tasks.map((t) => t.id),
    ).toEqual([saved.id]);
    expect(board().getState().pendingTasks).toEqual([]);
    created.resolve(saved);
    await adding;
    expect(
      board()
        .getState()
        .tasks.map((t) => t.id),
    ).toEqual([saved.id]);
  });

  test("preserves the pending create on return and the saved card through an older read", async () => {
    const a = projectId("a");
    const b = projectId("b");
    await open(b, []);
    await open(a, []);
    const saved = task({ projectId: a });
    const create = deferred<KanbanTask>();
    addKanbanTaskMock.mockReturnValueOnce(create.promise);
    const adding = board().getState().addTask(a, "Pending on A", "");
    await open(b, []);
    expect(board().getState().pendingTasks).toEqual([]);
    const stale = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValueOnce(stale.promise);
    const returning = board().getState().loadTasks(a);
    expect(board().getState().pendingTasks[0]?.title).toBe("Pending on A");
    create.resolve(saved);
    await adding;
    expect(board().getState().tasks).toEqual([saved]);
    getKanbanTasksMock.mockResolvedValueOnce([saved]);
    stale.resolve([]);
    await returning;
    expect(board().getState().tasks).toEqual([saved]);
    expect(board().getState().pendingTasks).toEqual([]);
  });

  test("uses the latest inactive read and keeps a pending delete hidden until rollback", async () => {
    const a = projectId("a");
    const b = projectId("b");
    const older = task({ projectId: a, title: "Old" });
    const newer = { ...older, title: "New" };
    await open(a, [older]);
    const obsolete = deferred<KanbanTask[]>();
    const latest = deferred<KanbanTask[]>();
    getKanbanTasksMock.mockReturnValueOnce(obsolete.promise).mockReturnValueOnce(latest.promise);
    const obsoleteLoad = board().getState().loadTasks(a);
    const latestLoad = board().getState().loadTasks(a);
    const deletion = deferred<void>();
    deleteKanbanTaskMock.mockReturnValueOnce(deletion.promise);
    const deleting = board().getState().deleteTask(older.id);
    await open(b, []);
    latest.resolve([newer]);
    await latestLoad;
    obsolete.resolve([older]);
    await obsoleteLoad;
    getKanbanTasksMock.mockRejectedValueOnce(new Error("offline"));
    await board().getState().loadTasks(a);
    expect(board().getState().tasks).toEqual([]);
    await open(b, []);
    deletion.reject(new Error("offline"));
    await deleting;
    getKanbanTasksMock.mockRejectedValueOnce(new Error("offline"));
    await board().getState().loadTasks(a);
    expect(board().getState().tasks).toEqual([newer]);
  });

  for (const success of [true, false]) {
    test(`settles a comment while away after an overlapping ticket edit (success: ${success})`, async () => {
      const a = projectId("a");
      const b = projectId("b");
      const card = task({ projectId: a });
      const comment = { id: "saved-comment", text: "Pending on A", createdAt: card.createdAt };
      await open(a, [card]);
      const save = deferred<KanbanTask>();
      addKanbanCommentMock.mockReturnValueOnce(save.promise);
      const adding = board().getState().addComment(card.id, comment.text);
      deleteKanbanCommentMock.mockResolvedValueOnce(card);
      await board().getState().deleteComment(card.id, "previous-comment");
      expect(isPendingCommentId(board().getState().tasks[0]!.comments[0]!.id)).toBe(true);
      await open(b, []);
      if (success) save.resolve({ ...card, comments: [comment] });
      else save.reject(new Error("offline"));
      await adding;
      getKanbanTasksMock.mockRejectedValueOnce(new Error("offline"));
      await board().getState().loadTasks(a);
      expect(board().getState().tasks[0]?.comments).toEqual(success ? [comment] : []);
    });
  }

  test("a temporary ticket id never reaches the backend", async () => {
    const id = projectId("temporary");
    await open(id, []);
    const created = deferred<KanbanTask>();
    addKanbanTaskMock.mockReturnValueOnce(created.promise);
    const adding = board().getState().addTask(id, "Pending", "");
    const temporary = board().getState().pendingTasks[0]!.id;
    const state = board().getState();
    await state.moveTask(temporary, "done");
    await state.updateTask(temporary, { title: "x" });
    await state.updateTaskContent(temporary, { title: "x" });
    await state.deleteTask(temporary);
    await state.addComment(temporary, "x");
    await state.deleteComment(temporary, "comment");
    await state.addImage(temporary, "x.png", "data");
    await state.deleteImage(temporary, "image");
    await state.clearTaskBuildStatus(temporary);
    for (const call of [
      updateKanbanTaskMock,
      deleteKanbanTaskMock,
      addKanbanCommentMock,
      deleteKanbanCommentMock,
      addKanbanImageMock,
      deleteKanbanImageMock,
      clearTaskBuildStatusMock,
    ]) {
      expect(call.mock.calls.some((args) => (args as unknown[]).includes(temporary))).toBe(false);
    }
    created.resolve(task({ id: "real", projectId: id }));
    await adding;
  });

  test("a deleted ticket leaves at once, stays gone through a refresh, and returns on failure", async () => {
    const id = projectId("delete");
    const card = task({ id: "doomed", projectId: id });
    await open(id, [card]);

    const deleting = deferred<void>();
    deleteKanbanTaskMock.mockReturnValueOnce(deleting.promise);
    const first = board().getState().deleteTask("doomed");
    expect(board().getState().tasks).toEqual([]);
    await open(id, [card]);
    expect(board().getState().tasks).toEqual([]);
    deleting.resolve();
    await first;
    expect(board().getState().tasks).toEqual([]);

    await open(id, [card]);
    deleteKanbanTaskMock.mockRejectedValueOnce(new Error("offline"));
    await board().getState().deleteTask("doomed");
    expect(board().getState().tasks).toEqual([card]);
    expect(mockToastError.mock.calls.at(-1)?.[0]).toBe("Could not delete ticket");
  });

  test("a comment shows at once and is removed, with a toast, when saving fails", async () => {
    const id = projectId("comment");
    await open(id, [task({ id: "ticket", projectId: id })]);

    const saving = deferred<KanbanTask>();
    addKanbanCommentMock.mockReturnValueOnce(saving.promise);
    const adding = board().getState().addComment("ticket", "Looks good");
    const shown = board().getState().tasks[0]!.comments;
    expect(shown.map((comment) => comment.text)).toEqual(["Looks good"]);
    expect(isPendingCommentId(shown[0]!.id)).toBe(true);
    // A refresh before the save answers keeps it.
    await open(id, [task({ id: "ticket", projectId: id })]);
    expect(
      board()
        .getState()
        .tasks[0]!.comments.map((comment) => comment.text),
    ).toEqual(["Looks good"]);
    const saved = { id: "comment-1", text: "Looks good", createdAt: "2026-12-07T00:00:00Z" };
    saving.resolve(task({ id: "ticket", projectId: id, comments: [saved] }));
    await expect(adding).resolves.toBe(true);
    expect(board().getState().tasks[0]!.comments).toEqual([saved]);

    addKanbanCommentMock.mockRejectedValueOnce(new Error("offline"));
    await expect(board().getState().addComment("ticket", "Lost")).resolves.toBe(false);
    expect(board().getState().tasks[0]!.comments).toEqual([saved]);
    expect(mockToastError.mock.calls.at(-1)?.[0]).toBe("Could not add comment");
  });
});

describe("kanbanStore.refreshTask (PL-3)", () => {
  let run = 0;
  const projectId = (name: string) => `refresh-${run}-${name}`;
  const board = () => appCommandStore(kanbanStore);
  const synced = (seq: number, overrides: Partial<KanbanTask>) =>
    task({ sync: { seq, revs: {} } as KanbanTask["sync"], ...overrides });

  beforeEach(() => {
    run += 1;
    getKanbanTasksMock.mockReset();
    getKanbanTaskMock.mockReset();
    updateKanbanTaskMock.mockReset();
    board().setState({
      tasks: [],
      isLoading: false,
      currentProjectId: null,
      taskLoadResult: null,
      tasksSource: "none",
    });
  });

  async function open(id: string, tasks: KanbanTask[]) {
    getKanbanTasksMock.mockResolvedValueOnce(tasks);
    await board().getState().loadTasks(id);
    getKanbanTasksMock.mockClear();
  }

  test("updates, adds and removes one card from one ticket read, without a board read", async () => {
    const id = projectId("one");
    const kept = task({ id: "kept", projectId: id, title: "Kept" });
    await open(id, [kept, task({ id: "edited", projectId: id, title: "Old" })]);

    getKanbanTaskMock.mockResolvedValueOnce(task({ id: "edited", projectId: id, title: "New" }));
    await board().getState().refreshTask(id, "edited");
    expect(getKanbanTaskMock).toHaveBeenLastCalledWith(id, "edited");
    expect(
      board()
        .getState()
        .tasks.map((card) => [card.id, card.title]),
    ).toEqual([
      ["kept", "Kept"],
      ["edited", "New"],
    ]);
    // The untouched card keeps its identity.
    expect(board().getState().tasks[0]).toBe(kept);

    getKanbanTaskMock.mockResolvedValueOnce(task({ id: "added", projectId: id }));
    await board().getState().refreshTask(id, "added");
    expect(
      board()
        .getState()
        .tasks.map((card) => card.id),
    ).toEqual(["kept", "edited", "added"]);

    getKanbanTaskMock.mockResolvedValueOnce(null);
    await board().getState().refreshTask(id, "edited");
    expect(
      board()
        .getState()
        .tasks.map((card) => card.id),
    ).toEqual(["kept", "added"]);

    expect(getKanbanTaskMock).toHaveBeenCalledTimes(3);
    expect(getKanbanTasksMock).not.toHaveBeenCalled();
  });

  test("reads the board when the board is not settled or the ticket read fails", async () => {
    const id = projectId("fallback");
    getKanbanTasksMock.mockRejectedValueOnce(new Error("offline"));
    await board().getState().loadTasks(id);
    getKanbanTasksMock.mockClear();

    // A failed board read is not a base for one-ticket updates.
    getKanbanTasksMock.mockResolvedValueOnce([task({ id: "a", projectId: id })]);
    await board().getState().refreshTask(id, "a");
    expect(getKanbanTaskMock).not.toHaveBeenCalled();
    expect(getKanbanTasksMock).toHaveBeenCalledTimes(1);

    getKanbanTaskMock.mockRejectedValueOnce(new Error("timeout"));
    getKanbanTasksMock.mockResolvedValueOnce([task({ id: "a", projectId: id, title: "Board" })]);
    await board().getState().refreshTask(id, "a");
    expect(getKanbanTasksMock).toHaveBeenCalledTimes(2);
    expect(
      board()
        .getState()
        .tasks.map((card) => card.title),
    ).toEqual(["Board"]);
  });

  test("a ticket read older than a mutation answered meanwhile does not replace it", async () => {
    const id = projectId("stale");
    await open(id, [synced(1, { id: "a", projectId: id, title: "First" })]);

    const stale = deferred<KanbanTask | null>();
    getKanbanTaskMock.mockReturnValueOnce(stale.promise);
    const refreshing = board().getState().refreshTask(id, "a");
    updateKanbanTaskMock.mockResolvedValueOnce(
      synced(3, { id: "a", projectId: id, title: "Mine" }),
    );
    await board().getState().updateTask("a", { title: "Mine" });
    // The board moved while the read was out: it is read once more.
    getKanbanTaskMock.mockResolvedValueOnce(synced(3, { id: "a", projectId: id, title: "Mine" }));
    stale.resolve(synced(2, { id: "a", projectId: id, title: "Stale" }));
    await refreshing;
    expect(getKanbanTaskMock).toHaveBeenCalledTimes(2);
    expect(
      board()
        .getState()
        .tasks.map((card) => card.title),
    ).toEqual(["Mine"]);

    // Even without that, a lower sync sequence never replaces the card.
    getKanbanTaskMock.mockResolvedValueOnce(synced(2, { id: "a", projectId: id, title: "Stale" }));
    await board().getState().refreshTask(id, "a");
    expect(
      board()
        .getState()
        .tasks.map((card) => card.title),
    ).toEqual(["Mine"]);
  });

  test("a board read started meanwhile wins over the ticket read", async () => {
    const id = projectId("superseded");
    await open(id, [task({ id: "a", projectId: id, title: "First" })]);
    const late = deferred<KanbanTask | null>();
    getKanbanTaskMock.mockReturnValueOnce(late.promise);
    const refreshing = board().getState().refreshTask(id, "a");
    await open(id, [task({ id: "a", projectId: id, title: "Board" })]);
    late.resolve(task({ id: "a", projectId: id, title: "Late" }));
    await refreshing;
    expect(
      board()
        .getState()
        .tasks.map((card) => card.title),
    ).toEqual(["Board"]);
  });

  test("a late ticket read cannot reopen the board after a write and navigation", async () => {
    const first = projectId("resumed");
    const second = projectId("other");
    await open(first, [synced(1, { id: "a", projectId: first })]);
    const late = deferred<KanbanTask | null>();
    getKanbanTaskMock.mockReturnValueOnce(late.promise);
    const refreshing = board().getState().refreshTask(first, "a");
    updateKanbanTaskMock.mockResolvedValueOnce(
      synced(3, { id: "a", projectId: first, title: "Saved" }),
    );
    await board().getState().updateTask("a", { title: "Saved" });
    await open(second, [task({ id: "b", projectId: second })]);
    getKanbanTasksMock.mockClear();

    late.resolve(synced(2, { id: "a", projectId: first }));
    expect(await refreshing).toBe(false);
    expect(board().getState().currentProjectId).toBe(second);
    expect(
      board()
        .getState()
        .tasks.map((card) => card.id),
    ).toEqual(["b"]);
    expect(getKanbanTasksMock).not.toHaveBeenCalled();
    expect(getKanbanTaskMock).toHaveBeenCalledTimes(1);
  });

  // Last in the file's use of `refreshTask`: the store (one per file) then
  // reads boards only, until the retry interval passes.
  test("a node without the ticket read gets board reads until the retry interval", async () => {
    const id = projectId("old-node");
    await open(id, [task({ id: "a", projectId: id })]);
    getKanbanTaskMock.mockRejectedValueOnce(
      new Error(unknownBackendCommandMessage("get_kanban_task")),
    );
    getKanbanTasksMock.mockResolvedValue([task({ id: "a", projectId: id, title: "Board" })]);
    await board().getState().refreshTask(id, "a");
    await board().getState().refreshTask(id, "a");
    expect(getKanbanTaskMock).toHaveBeenCalledTimes(1);
    expect(getKanbanTasksMock).toHaveBeenCalledTimes(2);

    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + TICKET_READ_RETRY_MS + 1);
    try {
      getKanbanTaskMock.mockResolvedValueOnce(task({ id: "a", projectId: id, title: "One" }));
      await board().getState().refreshTask(id, "a");
      expect(getKanbanTaskMock).toHaveBeenCalledTimes(2);
      expect(getKanbanTasksMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("open ticket request", () => {
  test("is remembered until the board clears it, and a later request replaces it", () => {
    const state = () => appCommandStore(kanbanStore).getState();
    state().requestOpenTicket("project-1", "ticket-a");
    expect(state().openTicketRequest).toEqual({ projectId: "project-1", ticketId: "ticket-a" });
    state().requestOpenTicket("project-2", "ticket-b");
    expect(state().openTicketRequest).toEqual({ projectId: "project-2", ticketId: "ticket-b" });
    state().clearOpenTicketRequest();
    expect(state().openTicketRequest).toBeNull();
  });
});

describe("kanbanStore conditional, body-free board reads (network-bytes 2002)", () => {
  const PROJECT = "project-bodies";
  const board = () => appCommandStore(kanbanStore);
  const known = { generation: "a".repeat(32), revision: "b".repeat(32) };
  const row = (overrides: Partial<KanbanTask> = {}) =>
    task({
      id: "t1",
      projectId: PROJECT,
      updatedAt: "2026-12-12T00:00:00.000Z",
      bodyOmitted: true,
      commentCount: 2,
      ...overrides,
    });

  beforeEach(() => {
    resetWindowScopeForTests();
    getKanbanBoardMock.mockReset();
    getKanbanTaskMock.mockReset();
    board().setState({ tasks: [], isLoading: false, currentProjectId: null });
  });

  test("the first read names no revision; the next names the one it learned and keeps its rows on unchanged", async () => {
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    expect(getKanbanBoardMock.mock.calls[0]?.[1]).toEqual({
      generation: "0".repeat(32),
      revision: "0".repeat(32),
    });
    const held = board().getState().tasks;

    getKanbanBoardMock.mockResolvedValueOnce({ status: "unchanged", ...known });
    await board().getState().loadTasks(PROJECT);
    expect(getKanbanBoardMock.mock.calls[1]?.[1]).toEqual(known);
    expect(board().getState().tasks).toEqual(held);
    expect(board().getState().taskLoadResult).toBe("loaded");
  });

  test("a read after a missed event installs the changed board and its new revision", async () => {
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    const next = { generation: known.generation, revision: "c".repeat(32) };
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row({ title: "Renamed", updatedAt: "2026-12-12T00:01:00.000Z" })],
      knowledge: next,
    });
    await board().getState().loadTasks(PROJECT);
    expect(
      board()
        .getState()
        .tasks.map((ticket) => ticket.title),
    ).toEqual(["Renamed"]);
    getKanbanBoardMock.mockResolvedValueOnce({ status: "unchanged", ...next });
    await board().getState().loadTasks(PROJECT);
    expect(getKanbanBoardMock.mock.calls[2]?.[1]).toEqual(next);
  });

  test("a local write forgets the revision, so the next read cannot answer unchanged over it", async () => {
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    getKanbanTaskMock.mockResolvedValueOnce(row({ bodyOmitted: undefined, title: "Whole" }));
    await board().getState().refreshTask(PROJECT, "t1");
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    expect(getKanbanBoardMock.mock.calls[1]?.[1]).toEqual({
      generation: "0".repeat(32),
      revision: "0".repeat(32),
    });
  });

  test("an opened ticket's whole record survives a board read until the ticket changes", async () => {
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    // Opening the ticket reads it whole.
    const whole = row({
      bodyOmitted: undefined,
      commentCount: undefined,
      description: "the body",
      comments: [
        { id: "c1", text: "one", createdAt: "" },
        { id: "c2", text: "two", createdAt: "" },
      ] as KanbanTask["comments"],
    });
    getKanbanTaskMock.mockResolvedValueOnce(whole);
    await board().getState().refreshTask(PROJECT, "t1");
    expect(board().getState().tasks[0]?.description).toBe("the body");

    // An unrelated change: the same ticket comes back body-free and unchanged.
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [row()],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    expect(board().getState().tasks[0]).toEqual(whole);

    // The ticket itself changed: the body-free row replaces it.
    const changed = row({ updatedAt: "2026-12-12T00:05:00.000Z" });
    getKanbanBoardMock.mockResolvedValueOnce({
      status: "changed",
      rows: [changed],
      knowledge: known,
    });
    await board().getState().loadTasks(PROJECT);
    expect(board().getState().tasks[0]).toEqual(changed);
  });

  test("a body-free card counts the comments the row reports", () => {
    expect(kanbanCommentCount(row())).toBe(2);
    expect(
      kanbanCommentCount(
        row({ comments: [{ id: "p", text: "pending", createdAt: "" }] as KanbanTask["comments"] }),
      ),
    ).toBe(3);
    expect(
      kanbanCommentCount(
        task({ comments: [{ id: "c", text: "x", createdAt: "" }] as KanbanTask["comments"] }),
      ),
    ).toBe(1);
  });
});
