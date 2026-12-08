import { useState } from "react";
import { uiStore } from "@/stores/uiStore";
import { worktreeSnapshotStore } from "@/stores/worktreeSnapshotStore";
import { filesPanelStore } from "@/stores/filesPanelStore";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { KanbanTask } from "@/stores/kanbanStore";
import type { ClipboardImage } from "@/lib/native/clipboard";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../mocks/sonner";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";

type KanbanTaskUpdates = Partial<
  Pick<
    KanbanTask,
    | "title"
    | "description"
    | "acceptanceCriteria"
    | "status"
    | "environmentId"
    | "buildPipelineId"
    | "prUrl"
    | "prState"
    | "prMergeCommented"
  >
>;

type StartBuild = ReturnType<typeof realUseBuildPipeline.useBuildPipeline>["startBuild"];

const startBuildMock = mock(
  async (..._args: Parameters<StartBuild>): Promise<string | undefined> => "pipeline-1",
);
const navigateToBuildMock = mock(() => {});
const getKanbanImageDataMock = mock(async () => "");
const detectPrMock = mock(
  async () =>
    null as {
      url: string;
      state: "open" | "merged" | "closed";
      hasMergeConflicts: boolean;
    } | null,
);
const detectPrLocalMock = mock(
  async () =>
    null as {
      url: string;
      state: "open" | "merged" | "closed";
      hasMergeConflicts: boolean;
    } | null,
);
const openInBrowserMock = mock(async () => {});
const getEnvironmentHeadMock = mock(async (_environmentId: string) => null as string | null);
const getCachedOpenCodeModelCatalogMock = mock(
  async (_projectId: string) =>
    null as Awaited<ReturnType<typeof realBackend.getCachedOpenCodeModelCatalog>>,
);
const getComposeDraftMock = mock(
  async (_draftKey: string) => null as Awaited<ReturnType<typeof realBackend.getComposeDraft>>,
);
const saveComposeDraftMock = mock(
  async (
    draftKey: string,
    ownerType: "environment" | "project",
    ownerId: string,
    value: unknown,
  ) => ({
    draftKey,
    ownerType,
    ownerId,
    value,
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
  }),
);
const deleteComposeDraftMock = mock(async (_draftKey: string) => {});
const readImageMock = mock(async (_pastedBlob?: Blob | null): Promise<ClipboardImage> => {
  throw new Error("no image");
});

const addTaskMock = mock(
  async (_projectId: string, _title: string, _description: string): Promise<string | undefined> =>
    "task-created",
);
const updateTaskMock = mock(async (_taskId: string, _updates: KanbanTaskUpdates) => {});
const updateTaskContentMock = mock(
  async (
    _taskId: string,
    _content: { title?: string; kind?: string; markdown?: string },
  ): Promise<boolean> => true,
);
const deleteTaskMock = mock(async (_taskId: string) => {});
const moveTaskMock = mock(async (_taskId: string, _status: KanbanTask["status"]) => {});
const addCommentMock = mock(async (_taskId: string, _text: string) => true);
const deleteCommentMock = mock(async (_taskId: string, _commentId: string) => {});
const addImageMock = mock(async (_taskId: string, _filename: string, _data: string) => {});
const deleteImageMock = mock(async (_taskId: string, _imageId: string) => {});

// Snapshot-and-restore the narrow app modules we stub so the global Bun module
// cache doesn't leak these fakes into sibling suites that need the real ones.
import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";
import * as realClipboard from "@/lib/native/clipboard";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { kanbanTask } from "../../../apps/web/src/test/kanban-task";
import { appCommandScope } from "@/lib/node-scope-slots";
import { stopWatchingSetups } from "@/components/kanban/kanban-build-start";
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };
const realClipboardSnapshot = { ...realClipboard };

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({
    startBuild: startBuildMock,
    navigateToBuild: navigateToBuildMock,
  }),
}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getKanbanImageData: getKanbanImageDataMock,
  detectPr: detectPrMock,
  detectPrLocal: detectPrLocalMock,
  openInBrowser: openInBrowserMock,
  getEnvironmentHead: getEnvironmentHeadMock,
  getCachedOpenCodeModelCatalog: getCachedOpenCodeModelCatalogMock,
  getComposeDraft: getComposeDraftMock,
  saveComposeDraft: saveComposeDraftMock,
  deleteComposeDraft: deleteComposeDraftMock,
}));

mock.module("@/lib/native/clipboard", () => ({
  ...realClipboardSnapshot,
  readImage: readImageMock,
}));

const { KanbanTaskDialog } = await import("@/components/kanban/KanbanTaskDialog");
const { KanbanCardBuildLauncher } = await import("@/components/kanban/KanbanBoardTicketActions");
const { kanbanStore } = await import("@/stores/kanbanStore");
const { environmentStore } = await import("@/stores/environmentStore");
const { buildPipelineStore } = await import("@/stores/buildPipelineStore");
const { configStore } = await import("@/stores/configStore");
const { projectStore } = await import("@/stores/projectStore");
const { buildPipelineFixture } = await import("@/test/build-pipeline-fixture");
const initialKanbanState = appCommandStore(kanbanStore).getState();
const initialEnvironmentState = appCommandStore(environmentStore).getState();
const initialConfig = appCommandStore(configStore).getState().config;
const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
const originalReadAsDataURL = FileReader.prototype.readAsDataURL;
const putImageDataMock = mock(() => {});

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as Record<string, unknown>).ImageData = class ImageData {
    constructor(
      public data: Uint8ClampedArray,
      public width: number,
      public height: number,
    ) {}
  };
}

/**
 * Drives the build launcher: open it, pick an environment, submit.
 *
 * Every build entry point now goes through the modal, so the per-step defaults
 * it submits are what the assertions below compare against.
 */
function launchBuild(
  environment: "Container" | "Local",
  stepAgents: Partial<
    Record<"Build" | "Review" | "Verify" | "PR" | "Conflicts", "Claude" | "Codex" | "OpenCode">
  > = {},
) {
  fireEvent.click(screen.getByRole("button", { name: "Build…" }));
  confirmLauncher(environment, stepAgents);
}

function confirmLauncher(
  environment: "Container" | "Local",
  stepAgents: Parameters<typeof launchBuild>[1] = {},
) {
  const environmentGroup = screen.getByRole("radiogroup", {
    name: "Where it runs",
  });
  fireEvent.click(
    within(environmentGroup).getByRole("radio", {
      name: new RegExp(`^${environment}`),
    }),
  );
  for (const [step, agent] of Object.entries(stepAgents)) {
    chooseLauncherPlatform(step as keyof typeof LAUNCHER_STEP_LABELS, agentPlatform(agent));
  }
  fireEvent.click(screen.getByRole("button", { name: "Start build" }));
}

const LAUNCHER_STEP_LABELS = {
  Build: "Build",
  Review: "Reviewer 1",
  Verify: "Verify",
  PR: "Pull request",
  Conflicts: "Resolve conflicts",
} as const;

function agentPlatform(agent: "Claude" | "Codex" | "OpenCode") {
  return agent === "Claude" ? "claude" : agent === "Codex" ? "codex" : "opencode";
}

function launcherPicker(step: keyof typeof LAUNCHER_STEP_LABELS) {
  return screen.getByRole("combobox", {
    name: `${LAUNCHER_STEP_LABELS[step]} step model`,
  });
}

function openLauncherPicker(step: keyof typeof LAUNCHER_STEP_LABELS) {
  fireEvent.pointerDown(launcherPicker(step), { button: 0, ctrlKey: false });
}

function chooseLauncherPlatform(
  step: keyof typeof LAUNCHER_STEP_LABELS,
  platform: "claude" | "codex" | "opencode",
) {
  openLauncherPicker(step);
  fireEvent.click(screen.getByRole("button", { name: `${platform} models` }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
}

/**
 * The launcher's defaults for a project with no repository overrides.
 *
 * The globally configured Claude model is stored as `claude-sonnet-5`, which the
 * fallback catalog lists under the alias `sonnet`; the launcher matches it
 * through the entry's resolved model, so the configured default is what opens
 * pre-selected rather than the catalog's first entry.
 */
function defaultSteps(agent = "claude", model = "sonnet") {
  const step = { agent, model, reasoningEffort: undefined };
  return {
    build: { ...step },
    review: { ...step },
    "address-findings": { ...step },
    verify: { ...step },
    pr: { ...step },
    "resolve-conflicts": { ...step },
  };
}

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Existing task",
    description: "A description",
    acceptanceCriteria: "Some criteria",
    status: "backlog",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    comments: [],
    images: [],
    prUrl: null,
    ...overrides,
  } as KanbanTask);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function installKanbanActionMocks() {
  appCommandStore(kanbanStore).setState({
    tasks: [],
    isLoading: false,
    currentProjectId: null,
    notes: "",
    notesLoading: false,
    currentNotesProjectId: null,
    loadTasks: mock(async () => {}),
    addTask: addTaskMock,
    updateTask: updateTaskMock,
    updateTaskContent: updateTaskContentMock,
    deleteTask: deleteTaskMock,
    moveTask: moveTaskMock,
    addComment: addCommentMock,
    deleteComment: deleteCommentMock,
    addImage: addImageMock,
    deleteImage: deleteImageMock,
    loadNotes: mock(async () => {}),
    saveNotes: mock(async () => {}),
  });
}

function resetStores() {
  appCommandStore(worktreeSnapshotStore).setState({ entries: new Map(), generation: null });
  appCommandStore(kanbanStore).setState({
    ...initialKanbanState,
    tasks: [],
    notes: "",
    currentProjectId: null,
    currentNotesProjectId: null,
  });
  appCommandStore(environmentStore).setState({
    ...initialEnvironmentState,
    environments: [],
    deletingEnvironments: new Set(),
  });
  // The build launcher reads its defaults and its model catalog from these, so
  // a test that seeds them must not leak into the next one.
  appCommandStore(configStore).setState({ config: initialConfig });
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
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });
}

/** Opens the launcher without answering it, for assertions on its defaults. */
function openLauncher() {
  fireEvent.click(screen.getByRole("button", { name: "Build…" }));
}

function isChecked(group: HTMLElement, name: string | RegExp) {
  return (within(group).getByRole("radio", { name }) as HTMLInputElement).checked;
}

function buildButton() {
  return screen.getByRole("button", { name: "Build…" }) as HTMLButtonElement;
}

function getDialogBody(dialog: HTMLElement = screen.getByRole("dialog")) {
  const scrollAreas = Array.from(dialog.querySelectorAll<HTMLElement>("[data-slot='scroll-area']"));
  const taskBody = scrollAreas.find(
    (node) => node.className.includes("min-h-0") && node.className.includes("flex-1"),
  );
  expect(taskBody).toBeTruthy();
  return taskBody!;
}

describe("KanbanTaskDialog", () => {
  let logs: LogCapture;

  beforeEach(() => {
    logs = captureLogs();
    cleanup();
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    startBuildMock.mockClear();
    startBuildMock.mockResolvedValue("pipeline-1");
    navigateToBuildMock.mockClear();
    getKanbanImageDataMock.mockClear();
    getKanbanImageDataMock.mockImplementation(async () => "");
    detectPrMock.mockClear();
    detectPrMock.mockImplementation(async () => null);
    detectPrLocalMock.mockClear();
    detectPrLocalMock.mockImplementation(async () => null);
    openInBrowserMock.mockClear();
    getEnvironmentHeadMock.mockReset();
    getEnvironmentHeadMock.mockImplementation(async () => null);
    getCachedOpenCodeModelCatalogMock.mockReset();
    getCachedOpenCodeModelCatalogMock.mockResolvedValue(null);
    getComposeDraftMock.mockReset();
    getComposeDraftMock.mockResolvedValue(null);
    saveComposeDraftMock.mockReset();
    saveComposeDraftMock.mockImplementation(async (draftKey, ownerType, ownerId, value) => ({
      draftKey,
      ownerType,
      ownerId,
      value,
      revision: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    deleteComposeDraftMock.mockReset();
    deleteComposeDraftMock.mockResolvedValue(undefined);
    readImageMock.mockClear();
    readImageMock.mockImplementation(async () => {
      throw new Error("no image");
    });
    addTaskMock.mockClear();
    addTaskMock.mockImplementation(async () => "task-created");
    updateTaskMock.mockClear();
    updateTaskMock.mockImplementation(async () => {});
    updateTaskContentMock.mockClear();
    updateTaskContentMock.mockImplementation(async () => true);
    deleteTaskMock.mockClear();
    moveTaskMock.mockClear();
    addCommentMock.mockClear();
    deleteCommentMock.mockClear();
    addImageMock.mockClear();
    deleteImageMock.mockClear();
    resetStores();
    installKanbanActionMocks();
    putImageDataMock.mockClear();
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData: putImageDataMock,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,QUJD") as typeof HTMLCanvasElement.prototype.toDataURL;
  });

  afterEach(() => {
    cleanup();
    stopWatchingSetups(appCommandScope());
    resetStores();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
    FileReader.prototype.readAsDataURL = originalReadAsDataURL;
    logs.restore();
  });

  afterAll(() => {
    mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.module("@/lib/native/clipboard", () => realClipboardSnapshot);
    mock.restore();
  });

  test("ticket Markdown opens the pane and dismisses the full dialog", async () => {
    const ui = appCommandStore(uiStore).getState();
    const panel = appCommandStore(filesPanelStore).getState();
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-pr" });
    setFilesPanelTestState({ isOpen: false, pullRequestTabs: {} });
    function Ticket() {
      const [open, setOpen] = useState(true);
      return (
        <KanbanTaskDialog
          task={makeTask({ description: "[Review PR](https://github.com/o/r/pull/42)" })}
          open={open}
          onOpenChange={setOpen}
        />
      );
    }
    try {
      renderInAppCommandScope(<Ticket />);
      fireEvent.click(screen.getByRole("link", { name: "Review PR" }));
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
      expect(
        appCommandStore(filesPanelStore).getState().pullRequestTabs["env-pr"]?.[0]?.ref.number,
      ).toBe(42);
      expect(openInBrowserMock).not.toHaveBeenCalled();
    } finally {
      cleanup();
      appCommandStore(uiStore).setState(ui);
      appCommandStore(filesPanelStore).setState(panel);
    }
  });

  test("ticket comment opens the pane and dismisses the full dialog", async () => {
    const ui = appCommandStore(uiStore).getState();
    const panel = appCommandStore(filesPanelStore).getState();
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-pr" });
    setFilesPanelTestState({ isOpen: false, pullRequestTabs: {} });
    function Ticket() {
      const [open, setOpen] = useState(true);
      return (
        <KanbanTaskDialog
          task={makeTask({
            comments: [
              {
                id: "pr",
                text: "https://github.com/o/r/pull/42",
                createdAt: "2026-01-01T00:00:00Z",
              },
            ],
          })}
          open={open}
          onOpenChange={setOpen}
        />
      );
    }
    try {
      renderInAppCommandScope(<Ticket />);
      fireEvent.click(screen.getByRole("button", { name: "https://github.com/o/r/pull/42" }));
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
      expect(
        appCommandStore(filesPanelStore).getState().pullRequestTabs["env-pr"]?.[0]?.ref.number,
      ).toBe(42);
      expect(openInBrowserMock).not.toHaveBeenCalled();
    } finally {
      cleanup();
      appCommandStore(uiStore).setState(ui);
      appCommandStore(filesPanelStore).setState(panel);
    }
  });

  test("editing comment PR links open externally and preserve the unsaved draft", async () => {
    const ui = appCommandStore(uiStore).getState();
    const panel = appCommandStore(filesPanelStore).getState();
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-pr" });
    setFilesPanelTestState({ isOpen: false, pullRequestTabs: {} });
    const onOpenChange = mock(() => {});
    const url = "https://github.com/o/r/pull/42";
    try {
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            comments: [{ id: "pr", text: url, createdAt: "2026-01-01T00:00:00Z" }],
          })}
          open
          onOpenChange={onOpenChange}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      fireEvent.change(screen.getByLabelText("Ticket text"), {
        target: { value: "Unsaved draft" },
      });
      fireEvent.click(screen.getByRole("button", { name: url }));
      await waitFor(() => expect(openInBrowserMock).toHaveBeenCalledWith(url));
      expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
      expect((screen.getByLabelText("Ticket text") as HTMLTextAreaElement).value).toBe(
        "Unsaved draft",
      );
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(onOpenChange).not.toHaveBeenCalled();
    } finally {
      cleanup();
      appCommandStore(uiStore).setState(ui);
      appCommandStore(filesPanelStore).setState(panel);
    }
  });

  test("create mode renders an sr-only dialog description", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    const description = screen.getByText(
      "Create a Kanban task with optional acceptance criteria and images.",
    );
    expect(description).toBeTruthy();
    // Radix wires DialogContent's aria-describedby to this node, so it must be
    // present (sr-only) to avoid the missing-description accessibility warning.
    expect(description.className).toContain("sr-only");
  });

  test("edit mode renders an sr-only dialog description", () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    const description = screen.getByText(
      "View and edit task details, build actions, images, and comments.",
    );
    expect(description).toBeTruthy();
    expect(description.className).toContain("sr-only");
  });

  test("edit mode keeps long ticket details in the tab's scrolling column, under its action bar", () => {
    const longTask = makeTask({
      description: Array.from({ length: 40 }, (_, i) => `Description line ${i + 1}`).join("\n"),
      acceptanceCriteria: Array.from({ length: 40 }, (_, i) => `Acceptance line ${i + 1}`).join(
        "\n",
      ),
    });

    renderInAppCommandScope(<KanbanTaskDialog task={longTask} open onOpenChange={() => {}} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("max-h-[90vh]");
    expect(dialog.className).toContain("overflow-hidden");

    const column = screen.getByTestId("ticket-view-scroll");
    expect(column.className).toContain("overflow-y-auto");
    expect(column.textContent).toContain("Acceptance line 40");
    column.scrollTop = 240;
    fireEvent.scroll(column);
    expect(column.scrollTop).toBe(240);
    // The bar is outside the column, so scrolling never takes it away.
    const bar = screen.getByRole("toolbar", { name: "Ticket actions" });
    expect(column.contains(bar)).toBe(false);
    expect(column.contains(screen.getByPlaceholderText("Add a comment..."))).toBe(true);
  });

  test("create mode keeps long draft details inside a scrollable body", () => {
    const longDescription = Array.from({ length: 40 }, (_, i) => `Draft description ${i + 1}`).join(
      "\n",
    );
    const longAcceptanceCriteria = Array.from(
      { length: 40 },
      (_, i) => `Draft acceptance ${i + 1}`,
    ).join("\n");

    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Scrollable draft" },
    });
    fireEvent.change(screen.getByPlaceholderText("Description..."), {
      target: { value: longDescription },
    });
    fireEvent.change(screen.getByPlaceholderText("Define what 'done' looks like..."), {
      target: { value: longAcceptanceCriteria },
    });

    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("max-h-[85vh]");
    expect(dialog.className).toContain("overflow-hidden");

    const taskBody = getDialogBody(dialog);
    expect(taskBody.style.overflow).toBe("auto");
    expect((screen.getByPlaceholderText("Description...") as HTMLTextAreaElement).value).toContain(
      "Draft description 40",
    );
    expect(
      (screen.getByPlaceholderText("Define what 'done' looks like...") as HTMLTextAreaElement)
        .value,
    ).toContain("Draft acceptance 40");

    taskBody.scrollTop = 180;
    fireEvent.scroll(taskBody);
    expect(taskBody.scrollTop).toBe(180);
    expect(taskBody.contains(screen.getByRole("button", { name: "Create task" }))).toBe(false);
  });

  test("restores a persisted create-task draft", async () => {
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "kanban-create:project-1:task",
      ownerType: "project",
      ownerId: "project-1",
      value: {
        title: "Recovered task",
        description: "Recovered description",
        acceptanceCriteria: "Recovered criteria",
        images: [],
      },
      revision: 3,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    await waitFor(() => {
      expect((screen.getByPlaceholderText("Task title...") as HTMLInputElement).value).toBe(
        "Recovered task",
      );
    });
    expect((screen.getByPlaceholderText("Description...") as HTMLTextAreaElement).value).toBe(
      "Recovered description",
    );
    expect(
      (screen.getByPlaceholderText("Define what 'done' looks like...") as HTMLTextAreaElement)
        .value,
    ).toBe("Recovered criteria");
  });

  test("ignores malformed create-task drafts", async () => {
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "kanban-create:project-1:task",
      ownerType: "project",
      ownerId: "project-1",
      value: {
        title: "Untrusted title",
        description: "Untrusted description",
        acceptanceCriteria: "Untrusted criteria",
        images: [{ id: "missing-required-image-fields" }],
      },
      revision: 2,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    expect((screen.getByPlaceholderText("Task title...") as HTMLInputElement).value).toBe("");
    expect(screen.queryByText("Untrusted description") === null).toBe(true);
  });

  test("reports rejected create-task draft hydration without breaking input", async () => {
    getComposeDraftMock.mockRejectedValueOnce(new Error("draft storage unavailable"));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.kanban",
          event: "draft.restore-failed",
          fields: expect.objectContaining({
            projectId: "project-1",
            error: expect.objectContaining({ message: "draft storage unavailable" }),
          }),
        }),
      ),
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Still editable" },
    });
    expect((screen.getByPlaceholderText("Task title...") as HTMLInputElement).value).toBe(
      "Still editable",
    );
  });

  test("persists create-task edits after the debounce", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Debounced draft" },
    });
    fireEvent.change(screen.getByPlaceholderText("Description..."), {
      target: { value: "Persisted normally" },
    });

    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "kanban-create:project-1:task",
        "project",
        "project-1",
        expect.objectContaining({
          title: "Debounced draft",
          description: "Persisted normally",
        }),
        expect.any(Number),
      ),
    );
  });

  test("deletes the persisted draft after the create form is cleared", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    const title = screen.getByPlaceholderText("Task title...");
    fireEvent.change(title, { target: { value: "Temporary" } });
    fireEvent.change(title, { target: { value: "" } });

    await waitFor(() =>
      expect(deleteComposeDraftMock).toHaveBeenCalledWith(
        "kanban-create:project-1:task",
        expect.any(Number),
      ),
    );
  });

  test("reports rejected debounced persistence and explicit discard", async () => {
    saveComposeDraftMock.mockRejectedValueOnce(new Error("save rejected"));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Rejected save" },
    });
    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.kanban",
          event: "draft.persist-failed",
          fields: expect.objectContaining({
            phase: "debounced",
            projectId: "project-1",
            error: expect.objectContaining({ message: "save rejected" }),
          }),
        }),
      ),
    );

    deleteComposeDraftMock.mockRejectedValueOnce(new Error("discard rejected"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.kanban",
          event: "draft.discard-failed",
          fields: expect.objectContaining({
            phase: "close",
            projectId: "project-1",
            error: expect.objectContaining({ message: "discard rejected" }),
          }),
        }),
      ),
    );
    // The draft is the user's text: its id and the failure are all a line may hold.
    expect(logs.lines.join("\n")).not.toContain("Rejected save");
  });

  test("keeps typing entered while create-draft hydration is pending", async () => {
    const snapshot = deferred<Awaited<ReturnType<typeof realBackend.getComposeDraft>>>();
    getComposeDraftMock.mockImplementationOnce(() => snapshot.promise);
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Newer local title" },
    });
    snapshot.resolve({
      draftKey: "kanban-create:project-1:task",
      ownerType: "project",
      ownerId: "project-1",
      value: {
        title: "Stale stored title",
        description: "",
        acceptanceCriteria: "",
        images: [],
      },
      revision: 1,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    await waitFor(() =>
      expect((screen.getByPlaceholderText("Task title...") as HTMLInputElement).value).toBe(
        "Newer local title",
      ),
    );
  });

  test("flushes a create-task edit when the dialog unmounts before debounce", async () => {
    const view = renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Flush on environment switch" },
    });

    view.unmount();

    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "kanban-create:project-1:task",
        "project",
        "project-1",
        expect.objectContaining({ title: "Flush on environment switch" }),
        0,
      ),
    );
  });

  test("keeps the create-task draft when task creation fails", async () => {
    addTaskMock.mockResolvedValueOnce(undefined);
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Task worth recovering" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      expect(addTaskMock).toHaveBeenCalledTimes(1);
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "kanban-create:project-1:task",
        "project",
        "project-1",
        expect.objectContaining({ title: "Task worth recovering" }),
        // 0 because hydration found no stored draft, and hydration is now
        // ordered ahead of this save. It used to assert 1: the save ran before
        // hydration published, so it inherited the revision a *previous* mount
        // of the same key had left in the shared cursor.
        0,
      );
    });
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
  });

  test("create mode saves a new task and acceptance criteria", async () => {
    const onOpenChange = mock(() => {});

    renderInAppCommandScope(
      <KanbanTaskDialog
        task={null}
        open
        onOpenChange={onOpenChange}
        createForProjectId="project-1"
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "  New task  " },
    });
    fireEvent.change(screen.getByPlaceholderText("Description..."), {
      target: { value: "  New description  " },
    });
    fireEvent.change(screen.getByPlaceholderText("Define what 'done' looks like..."), {
      target: { value: "  Done means shipped  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(addTaskMock).toHaveBeenCalledWith("project-1", "New task", "New description");
      expect(updateTaskMock).toHaveBeenCalledWith("task-created", {
        acceptanceCriteria: "Done means shipped",
      });
      expect(deleteComposeDraftMock).toHaveBeenCalledWith("kanban-create:project-1:task", 1);
    });
  });

  test("edit mode shows the ticket as section tiles with criteria ticks", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          kind: "work-brief",
          description: "A description\n\n## Delivery\n\nPolicy: push-no-pr",
          acceptanceCriteria: "- Passes\n- Fails\n- Unknown\n- New",
          sections: {
            summary: "A description",
            delivery: { policy: "push-no-pr" },
            acceptanceCriteria: [
              {
                id: "ac-1",
                text: "Passes",
                check: {
                  status: "passed",
                  evidence: "bun test a",
                  checkedAt: "2026-10-28T00:00:00.000Z",
                  source: "verify",
                },
              },
              {
                id: "ac-2",
                text: "Fails",
                check: {
                  status: "failed",
                  evidence: "still broken",
                  checkedAt: "2026-10-28T00:00:00.000Z",
                  source: "verify",
                },
              },
              {
                id: "ac-3",
                text: "Unknown",
                check: {
                  status: "not-checked",
                  evidence: "needs a phone",
                  checkedAt: "2026-10-28T00:00:00.000Z",
                  source: "verify",
                },
              },
              { id: "ac-4", text: "New" },
            ],
          },
        })}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getByTestId("ticket-kind").textContent).toBe("Work brief");
    expect(screen.getByTestId("ticket-tile-summary").textContent).toContain("A description");
    expect((screen.getByTestId("delivery-policy-select") as HTMLSelectElement).value).toBe(
      "push-no-pr",
    );
    const statuses = screen
      .getAllByTestId("ticket-criterion")
      .map((item) => item.getAttribute("data-status"));
    expect(statuses).toEqual(["passed", "failed", "not-checked", "unchecked"]);
    expect(screen.getByTestId("ticket-criteria-tally").textContent).toBe(
      "1/4 passed · 1 failed · 1 not checked",
    );
    expect(screen.getByText("still broken", { exact: false })).toBeTruthy();
  });

  describe("which commit a criterion was judged on", () => {
    const JUDGED = `abc1234${"0".repeat(33)}`;
    const verifyCheck = (extra: Record<string, unknown> = {}) => ({
      status: "passed" as const,
      evidence: "bun test a",
      checkedAt: "2026-10-28T00:00:00.000Z",
      source: "verify" as const,
      ...extra,
    });
    const renderTicket = () =>
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            environmentId: "env-1",
            acceptanceCriteria: "- Judged\n- Dirty\n- Older\n- By hand",
            sections: {
              acceptanceCriteria: [
                { id: "ac-1", text: "Judged", check: verifyCheck({ commit: JUDGED }) },
                {
                  id: "ac-2",
                  text: "Dirty",
                  check: verifyCheck({ commit: JUDGED, uncommittedChanges: true }),
                },
                { id: "ac-3", text: "Older", check: verifyCheck() },
                {
                  id: "ac-4",
                  text: "By hand",
                  check: { ...verifyCheck(), source: "manual", evidence: "Ticked by hand." },
                },
              ],
            },
          })}
          open
          onOpenChange={() => {}}
        />,
      );
    const commitLines = () =>
      screen.getAllByTestId("ticket-criterion").map((item) => {
        const line = within(item).queryByTestId("ticket-criterion-commit");
        return line
          ? `${line.textContent}${line.getAttribute("data-moved") ? " [moved]" : ""}`
          : null;
      });

    test("names the commit, a dirty worktree, and a check from before commits were recorded", async () => {
      renderTicket();
      await waitFor(() => expect(getEnvironmentHeadMock).toHaveBeenCalledWith("env-1"));
      expect(commitLines()).toEqual([
        "Judged on abc1234",
        "Judged on abc1234 with uncommitted changes",
        "Commit not recorded",
        null,
      ]);
    });

    test("says the branch has moved when the build environment's HEAD differs", async () => {
      getEnvironmentHeadMock.mockImplementation(async () => `def5678${"0".repeat(33)}`);
      renderTicket();
      await waitFor(() =>
        expect(commitLines()[0]).toBe("Judged on abc1234; the branch has moved since [moved]"),
      );
      expect(commitLines()[1]).toBe(
        "Judged on abc1234 with uncommitted changes; the branch has moved since [moved]",
      );
      expect(commitLines()[2]).toBe("Commit not recorded");
    });

    test("an unchanged HEAD is not called moved", async () => {
      getEnvironmentHeadMock.mockImplementation(async () => JUDGED);
      renderTicket();
      await waitFor(() => expect(getEnvironmentHeadMock).toHaveBeenCalled());
      await act(async () => {});
      expect(commitLines()[0]).toBe("Judged on abc1234");
    });

    test("refreshes a mounted dialog when its environment revision advances", async () => {
      getEnvironmentHeadMock.mockImplementation(async () => JUDGED);
      renderTicket();
      await waitFor(() => expect(commitLines()[0]).toBe("Judged on abc1234"));
      await act(async () => {});
      getEnvironmentHeadMock.mockImplementation(async () => `def5678${"0".repeat(33)}`);
      act(() => {
        appCommandStore(worktreeSnapshotStore).getState().applyChange({
          environmentId: "env-1",
          targetGeneration: 1,
          comparisonRef: "main",
          fileListRevision: 2,
          treeRevision: 1,
          freshness: "current",
          watched: true,
        });
      });
      await waitFor(() => expect(commitLines()[0]).toContain("branch has moved since"));
    });

    test("refreshes after Ship completes without changing the checks", async () => {
      getEnvironmentHeadMock.mockImplementation(async () => JUDGED);
      act(() =>
        appCommandStore(buildPipelineStore).setState({
          pipelines: new Map([
            ["pipeline-1", { id: "pipeline-1", taskId: "task-1", phase: "creating-pr" } as never],
          ]),
        }),
      );
      renderTicket();
      await waitFor(() => expect(getEnvironmentHeadMock).toHaveBeenCalled());
      await act(async () => {});
      getEnvironmentHeadMock.mockImplementation(async () => `def5678${"0".repeat(33)}`);
      act(() =>
        appCommandStore(buildPipelineStore).setState({
          pipelines: new Map([
            ["pipeline-1", { id: "pipeline-1", taskId: "task-1", phase: "complete" } as never],
          ]),
        }),
      );
      await waitFor(() => expect(commitLines()[0]).toContain("branch has moved since"));
    });

    test("focus refresh ignores an older in-flight read and cleans up on close", async () => {
      let resolveOld!: (head: string | null) => void;
      getEnvironmentHeadMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      );
      const view = renderTicket();
      await waitFor(() => expect(resolveOld).toBeDefined());
      getEnvironmentHeadMock.mockImplementation(async () => `def5678${"0".repeat(33)}`);
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(commitLines()[0]).toContain("branch has moved since"));
      await act(async () => {
        resolveOld(JUDGED);
      });
      expect(commitLines()[0]).toContain("branch has moved since");
      view.unmount();
      getEnvironmentHeadMock.mockClear();
      fireEvent(window, new Event("focus"));
      expect(getEnvironmentHeadMock).not.toHaveBeenCalled();
    });

    test("does not read HEAD when no check names a commit", async () => {
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            environmentId: "env-1",
            sections: { acceptanceCriteria: [{ id: "ac-1", text: "Old", check: verifyCheck() }] },
          })}
          open
          onOpenChange={() => {}}
        />,
      );
      await act(async () => {});
      expect(getEnvironmentHeadMock).not.toHaveBeenCalled();
    });
  });

  describe("Delivery tile", () => {
    const select = () => screen.getByTestId("delivery-policy-select") as HTMLSelectElement;
    const pipelineWith = (overrides: Record<string, unknown>) =>
      new Map([
        [
          "pipeline-1",
          { id: "pipeline-1", taskId: "task-1", phase: "creating-pr", ...overrides } as never,
        ],
      ]);

    test("a ticket with no policy shows the default and can set one", async () => {
      renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
      expect(select().value).toBe("open-pr");
      expect(Array.from(select().options).map((option) => option.text)).toEqual([
        "Open a PR, don't merge",
        "Push, no PR",
      ]);

      fireEvent.change(select(), { target: { value: "push-no-pr" } });

      await waitFor(() =>
        expect(updateTaskContentMock).toHaveBeenCalledWith("task-1", {
          sections: { delivery: { policy: "push-no-pr" } },
        }),
      );
    });

    test("changing the policy keeps the delivery note", async () => {
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            description: "Text\n\n## Delivery\n\nPolicy: open-pr\n\nMail me.",
            sections: { delivery: { policy: "open-pr", note: "Mail me." } },
          })}
          open
          onOpenChange={() => {}}
        />,
      );

      fireEvent.change(select(), { target: { value: "push-no-pr" } });

      await waitFor(() =>
        expect(updateTaskContentMock).toHaveBeenCalledWith("task-1", {
          sections: { delivery: { policy: "push-no-pr", note: "Mail me." } },
        }),
      );
    });

    test("commit-only shows as the current selection only on a ticket that has it", () => {
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            description: "Text\n\n## Delivery\n\nPolicy: commit-only",
            sections: { delivery: { policy: "commit-only" } },
          })}
          open
          onOpenChange={() => {}}
        />,
      );
      expect(select().value).toBe("commit-only");
      expect(Array.from(select().options).map((option) => option.value)).toContain("commit-only");
    });

    test("says so when the change comes too late for the running build", () => {
      appCommandStore(buildPipelineStore).setState({
        pipelines: pipelineWith({
          delivery: { policy: "open-pr", decidedAt: "2026-11-02T00:00:00.000Z" },
        }),
      });
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            buildPipelineId: "pipeline-1",
            description: "Text\n\n## Delivery\n\nPolicy: push-no-pr",
            sections: { delivery: { policy: "push-no-pr" } },
          })}
          open
          onOpenChange={() => {}}
        />,
      );
      const note = screen.getByTestId("ticket-delivery-too-late").textContent;
      expect(note).toContain("Too late for this build");
      expect(note).toContain("Open a PR, don't merge");
      expect(note).toContain("Push, no PR");
    });

    test("says nothing while the build still follows the ticket", () => {
      appCommandStore(buildPipelineStore).setState({
        pipelines: pipelineWith({ phase: "building" }),
      });
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={makeTask({
            buildPipelineId: "pipeline-1",
            description: "Text\n\n## Delivery\n\nPolicy: push-no-pr",
            sections: { delivery: { policy: "push-no-pr" } },
          })}
          open
          onOpenChange={() => {}}
        />,
      );
      expect(screen.queryByTestId("ticket-delivery-too-late") === null).toBe(true);
    });
  });

  test("a legacy ticket without sections still shows its text as tiles", () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    expect(screen.getByTestId("ticket-kind").textContent).toBe("Feature ticket");
    expect(screen.getByTestId("ticket-tile-summary").textContent).toContain("A description");
    expect(screen.getByTestId("ticket-tile-acceptanceCriteria").textContent).toContain(
      "Some criteria",
    );
  });

  test("a legacy ticket opened in the editor and saved untouched sends nothing", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          description: "**Problem:** loops.\n\n## Background\n\nSeen on mobile.",
          acceptanceCriteria: "- [x] Has a test\n- Redirects once",
        })}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getByTestId("ticket-tile-summary").textContent).toContain("Problem: loops.");
    expect(screen.getByTestId("ticket-tile-context").textContent).toContain("Seen on mobile.");
    expect(
      screen.getAllByTestId("ticket-criterion").map((item) => item.getAttribute("data-status")),
    ).toEqual(["passed", "unchecked"]);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    // Ticks are results, not text, and an alias heading opens under its
    // canonical name; saving that text untouched must not rewrite the ticket.
    expect((screen.getByLabelText("Ticket text") as HTMLTextAreaElement).value).toBe(
      "**Problem:** loops.\n\n## Context\n\nSeen on mobile.\n\n## Acceptance criteria\n\n- Has a test\n- Redirects once",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("Ticket text") === null).toBe(true));
    expect(updateTaskContentMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  test("edit opens one markdown editor and saves only what changed", async () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Ticket text") as HTMLTextAreaElement;
    expect(editor.value).toBe("A description\n\n## Acceptance criteria\n\n- Some criteria");

    // A title-only edit must not re-render the legacy text.
    fireEvent.change(screen.getByDisplayValue("Existing task"), {
      target: { value: "  Updated task  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateTaskContentMock).toHaveBeenCalledWith("task-1", { title: "Updated task" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Work brief" }));
    fireEvent.change(screen.getByLabelText("Ticket text"), {
      target: { value: "New\n\n## Acceptance criteria\n\n- Some criteria\n- Another" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateTaskContentMock).toHaveBeenLastCalledWith("task-1", {
        kind: "work-brief",
        markdown: "New\n\n## Acceptance criteria\n\n- Some criteria\n- Another",
      }),
    );
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  test("a failed save keeps the editor open with the edit", async () => {
    updateTaskContentMock.mockImplementation(async () => false);
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Ticket text"), { target: { value: "Kept" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateTaskContentMock).toHaveBeenCalled());
    expect((screen.getByLabelText("Ticket text") as HTMLTextAreaElement).value).toBe("Kept");
  });

  test("edit mode cancel discards title and text edits", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ description: "", acceptanceCriteria: "" })}
        open
        onOpenChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByText("Click to add a description and acceptance criteria..."));
    expect((screen.getByLabelText("Ticket text") as HTMLTextAreaElement).value).toBe(
      "## Context\n\n## Acceptance criteria\n\n## Out of scope",
    );
    fireEvent.change(screen.getByDisplayValue("Existing task"), {
      target: { value: "Discarded title" },
    });
    fireEvent.change(screen.getByLabelText("Ticket text"), {
      target: { value: "Discarded text" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(updateTaskContentMock).not.toHaveBeenCalled();
    expect(screen.getByText("Existing task")).toBeTruthy();
    expect(screen.getByText("Click to add a description and acceptance criteria...")).toBeTruthy();
  });

  test("saving an untouched template sends nothing", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ description: "", acceptanceCriteria: "" })}
        open
        onOpenChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("Ticket text") === null).toBe(true));
    expect(updateTaskContentMock).not.toHaveBeenCalled();
  });

  test("pressing Enter in the create title submits the task", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const title = screen.getByPlaceholderText("Task title...");
    fireEvent.change(title, { target: { value: "Keyboard task" } });
    fireEvent.keyDown(title, { key: "Enter" });

    await waitFor(() => {
      expect(addTaskMock).toHaveBeenCalledWith("project-1", "Keyboard task", "");
    });
  });

  test("comment input adds comments and existing comment delete controls remove comments", () => {
    const task = makeTask({
      comments: [
        {
          id: "comment-1",
          text: "Existing comment",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);

    fireEvent.change(screen.getByPlaceholderText("Add a comment..."), {
      target: { value: "  New comment  " },
    });
    fireEvent.keyDown(screen.getByPlaceholderText("Add a comment..."), {
      key: "Enter",
    });

    expect(addCommentMock).toHaveBeenCalledWith("task-1", "New comment");

    const existingComment = screen.getByText("Existing comment");
    const deleteButton = existingComment.closest("div")?.querySelector("button");
    expect(deleteButton).toBeTruthy();
    fireEvent.click(deleteButton!);

    expect(deleteCommentMock).toHaveBeenCalledWith("task-1", "comment-1");
  });

  test("comments ignore whitespace and Shift+Enter does not submit", () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const input = screen.getByPlaceholderText("Add a comment...") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(addCommentMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "Needs another line" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(addCommentMock).not.toHaveBeenCalled();
    expect(input.value).toBe("Needs another line");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(addCommentMock).toHaveBeenCalledWith("task-1", "Needs another line");
    expect(input.value).toBe("");
  });

  test("puts a comment back in the box when saving it fails", async () => {
    addCommentMock.mockImplementationOnce(async () => false);
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const input = screen.getByPlaceholderText("Add a comment...") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Will not save" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");
    await waitFor(() => expect(input.value).toBe("Will not save"));
  });

  test("restores a failed draft only on its submitting ticket", async () => {
    let settle!: (saved: boolean) => void;
    addCommentMock.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
    const a = makeTask({ id: "ticket-a" });
    const b = makeTask({ id: "ticket-b" });
    const view = renderInAppCommandScope(
      <KanbanTaskDialog task={a} open onOpenChange={() => {}} />,
    );
    const input = screen.getByPlaceholderText("Add a comment...");
    fireEvent.change(input, { target: { value: "Retry on A" } });
    fireEvent.keyDown(input, { key: "Enter" });
    view.rerender(<KanbanTaskDialog task={b} open onOpenChange={() => {}} />);
    await act(async () => settle(false));
    expect((screen.getByPlaceholderText("Add a comment...") as HTMLTextAreaElement).value).toBe("");
    view.rerender(<KanbanTaskDialog task={a} open onOpenChange={() => {}} />);
    expect((screen.getByPlaceholderText("Add a comment...") as HTMLTextAreaElement).value).toBe(
      "Retry on A",
    );
  });

  test("shows a comment still being saved without a delete button", () => {
    const task = makeTask({
      comments: [
        { id: "pending-comment:1", text: "On its way", createdAt: "2026-12-07T00:00:00.000Z" },
      ],
    });
    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);
    const comment = screen.getByText("On its way").closest("li")!;
    expect(within(comment).getByText("Saving…")).toBeTruthy();
    expect(within(comment).queryByRole("button", { name: "Delete comment" }) === null).toBe(true);
  });

  test("renders real comment links and opens them through the backend wrapper", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          comments: [
            {
              id: "comment-1",
              text: "Review https://example.com/details",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
        open
        onOpenChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "https://example.com/details" }));

    expect(openInBrowserMock).toHaveBeenCalledWith("https://example.com/details");
  });

  test("loads image thumbnails, opens preview, and deletes images", async () => {
    getKanbanImageDataMock.mockImplementation(async () => "base64-image-data");

    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          images: [
            {
              id: "image-1",
              filename: "attached.png",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
        open
        onOpenChange={() => {}}
      />,
    );

    await waitFor(() => {
      expect(getKanbanImageDataMock).toHaveBeenCalledWith("image-1");
      expect(screen.getByAltText("attached.png")).toBeTruthy();
    });

    fireEvent.click(screen.getByAltText("attached.png"));
    expect(screen.getAllByAltText("attached.png")).toHaveLength(2);

    const thumbnail = screen.getAllByAltText("attached.png")[0]!;
    const deleteButton = thumbnail.closest("div")?.querySelector("button");
    expect(deleteButton).toBeTruthy();
    fireEvent.click(deleteButton!);

    expect(deleteImageMock).toHaveBeenCalledWith("task-1", "image-1");
  });

  test("leaves a missing image in its loading placeholder when hydration fails", async () => {
    getKanbanImageDataMock.mockRejectedValueOnce(new Error("image missing"));
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          images: [
            {
              id: "image-missing",
              filename: "missing.png",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
        open
        onOpenChange={() => {}}
      />,
    );

    await waitFor(() => expect(getKanbanImageDataMock).toHaveBeenCalledWith("image-missing"));
    expect(screen.queryByAltText("missing.png") === null).toBe(true);
    expect(screen.getByRole("dialog").querySelector(".animate-spin")).toBeTruthy();
  });

  test("does not publish a late image hydration after unmount", async () => {
    const image = deferred<string>();
    getKanbanImageDataMock.mockImplementationOnce(() => image.promise);
    const view = renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({
          images: [
            {
              id: "image-late",
              filename: "late.png",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
        open
        onOpenChange={() => {}}
      />,
    );
    await waitFor(() => expect(getKanbanImageDataMock).toHaveBeenCalledWith("image-late"));
    view.unmount();

    await act(async () => image.resolve("late-base64"));
    expect(screen.queryByAltText("late.png") === null).toBe(true);
  });

  test("create mode attaches selected image files and saves them with the new task", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Task with image" },
    });

    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']");
    expect(fileInput).toBeTruthy();
    fireEvent.change(fileInput!, {
      target: {
        files: [
          new File(["image-bytes"], "attached.png", {
            type: "image/png",
          }),
        ],
      },
    });

    await waitFor(() => {
      expect(toastSuccessMock).toHaveBeenCalledWith("Image attached");
      expect(screen.getByAltText("attached.png")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      expect(addTaskMock).toHaveBeenCalledWith("project-1", "Task with image", "");
      expect(addImageMock).toHaveBeenCalledWith("task-created", "attached.png", expect.any(String));
    });
  });

  test("rejects non-image and oversized attachments", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["text"], "notes.txt", { type: "text/plain" })],
      },
    });
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Only image files are supported"),
    );

    toastErrorMock.mockClear();
    const oversized = new File(["x"], "large.png", { type: "image/png" });
    Object.defineProperty(oversized, "size", { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(fileInput, { target: { files: [oversized] } });
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Image is too large (max 5 MB)"),
    );
    expect(screen.queryByAltText("notes.txt") === null).toBe(true);
    expect(screen.queryByAltText("large.png") === null).toBe(true);
  });

  test("reports file-reader failures and resets the file input", async () => {
    FileReader.prototype.readAsDataURL = function (this: FileReader) {
      this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>);
    } as typeof FileReader.prototype.readAsDataURL;
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;

    fireEvent.change(fileInput, {
      target: {
        files: [new File(["image"], "broken.png", { type: "image/png" })],
      },
    });

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to read image file");
    });
    expect(screen.queryByAltText("broken.png") === null).toBe(true);
    expect(fileInput.value).toBe("");
  });

  test("attach control opens the hidden image picker", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    const click = mock(() => {});
    fileInput.click = click;

    fireEvent.click(screen.getByTitle("Attach image"));

    expect(click).toHaveBeenCalledTimes(1);
  });

  test("selected image files attach directly to an existing task", async () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["image"], "existing.png", { type: "image/png" })],
      },
    });

    await waitFor(() => {
      expect(addImageMock).toHaveBeenCalledWith("task-1", "existing.png", expect.any(String));
      expect(toastSuccessMock).toHaveBeenCalledWith("Image attached");
    });
  });

  test("reports failed image persistence after creating a task", async () => {
    addImageMock.mockRejectedValueOnce(new Error("disk full"));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Image failure" },
    });
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["image"], "failure.png", { type: "image/png" })],
      },
    });
    await screen.findByAltText("failure.png");
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("Failed to save 1 image"));
  });

  test("removes a pending image before creating the task", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["image"], "remove-me.png", { type: "image/png" })],
      },
    });
    const thumbnail = await screen.findByAltText("remove-me.png");
    const removeButton = thumbnail.closest("div")?.querySelector("button");
    expect(removeButton).toBeTruthy();
    fireEvent.click(removeButton!);

    expect(screen.queryByAltText("remove-me.png") === null).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "No image task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(addTaskMock).toHaveBeenCalled());
    expect(addImageMock).not.toHaveBeenCalled();
  });

  test("does not start a build when task creation returns no id", async () => {
    addTaskMock.mockImplementationOnce(async () => "");
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Failed creation" },
    });
    launchBuild("Container");

    // The store reports a failed create itself; the dialog only stops.
    await waitFor(() => expect(addTaskMock).toHaveBeenCalled());
    expect(toastErrorMock).not.toHaveBeenCalledWith("Failed to create task");
    expect(startBuildMock).not.toHaveBeenCalled();
  });

  test("continues a build when acceptance criteria persistence fails", async () => {
    const createdTask = makeTask({
      id: "task-created",
      title: "Partial build task",
    });
    addTaskMock.mockImplementationOnce(async () => {
      appCommandStore(kanbanStore).setState({ tasks: [createdTask] });
      return createdTask.id;
    });
    updateTaskMock.mockRejectedValueOnce(new Error("storage unavailable"));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: createdTask.title },
    });
    fireEvent.change(screen.getByPlaceholderText("Define what 'done' looks like..."), {
      target: { value: "Persist this" },
    });
    launchBuild("Local");

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Task created but acceptance criteria could not be saved",
      );
      expect(startBuildMock).toHaveBeenCalledWith(
        createdTask,
        "local",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      );
    });
  });

  test("reports when a newly created task cannot be found for building", async () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Missing build task" },
    });
    launchBuild("Container");
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Task created but could not start build");
    });
    expect(startBuildMock).not.toHaveBeenCalled();
  });

  test("creates a task and starts its local build", async () => {
    const createdTask = makeTask({
      id: "task-created",
      title: "Created build task",
    });
    addTaskMock.mockImplementationOnce(async () => {
      appCommandStore(kanbanStore).setState({ tasks: [createdTask] });
      return createdTask.id;
    });
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: createdTask.title },
    });
    launchBuild("Local");
    await waitFor(() =>
      expect(startBuildMock).toHaveBeenCalledWith(
        createdTask,
        "local",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      ),
    );
  });

  test("reports rejected pending images but still starts the created task build", async () => {
    const createdTask = makeTask({
      id: "task-created",
      title: "Build with missing image",
    });
    addTaskMock.mockImplementationOnce(async () => {
      appCommandStore(kanbanStore).setState({ tasks: [createdTask] });
      return createdTask.id;
    });
    addImageMock.mockRejectedValueOnce(new Error("disk full"));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: createdTask.title },
    });
    const fileInput = document.querySelector<HTMLInputElement>("input[type='file']")!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["image"], "unwritten.png", { type: "image/png" })],
      },
    });
    await screen.findByAltText("unwritten.png");

    launchBuild("Container");

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to save 1 image");
      expect(startBuildMock).toHaveBeenCalledWith(
        createdTask,
        "containerized",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      );
    });
  });

  test("create-and-build returns to the board before the build start settles", async () => {
    const onOpenChange = mock(() => {});
    const createdTask = makeTask({ id: "task-created", title: "Background build" });
    addTaskMock.mockImplementationOnce(async () => {
      appCommandStore(kanbanStore).setState({ tasks: [createdTask] });
      return createdTask.id;
    });
    const pending = deferred<string | undefined>();
    startBuildMock.mockImplementationOnce(() => pending.promise);
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={null}
        open
        onOpenChange={onOpenChange}
        createForProjectId="project-1"
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: createdTask.title },
    });

    launchBuild("Container");
    await waitFor(() => expect(startBuildMock).toHaveBeenCalledTimes(1));
    // Closed while the environment is still being created.
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(startBuildMock.mock.calls[0]![3]).toEqual(
      expect.objectContaining({ openEnvironment: false }),
    );
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(createdTask.id)?.status).toBe(
      "starting",
    );

    await act(async () => {
      pending.resolve(undefined);
      await pending.promise;
    });
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(createdTask.id)).toEqual(
      expect.objectContaining({ status: "failed" }),
    );
    expect(addTaskMock).toHaveBeenCalledTimes(1);
  });

  test("creates a task with a per-step harness chosen in the launcher", async () => {
    const createdTask = makeTask({
      id: "task-created",
      title: "Mixed harness build",
    });
    addTaskMock.mockImplementationOnce(async () => {
      appCommandStore(kanbanStore).setState({ tasks: [createdTask] });
      return createdTask.id;
    });
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: createdTask.title },
    });
    launchBuild("Local", { Review: "Codex", PR: "OpenCode" });

    await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
    const [, environmentType, agent, options] = startBuildMock.mock.calls[0]!;
    const steps = options?.steps;
    expect(environmentType).toBe("local");
    // The pipeline agent stays the build step's harness even when review differs.
    expect(agent).toBe("claude");
    expect(steps?.build?.agent).toBe("claude");
    expect(steps?.review?.agent).toBe("codex");
    expect(steps?.verify?.agent).toBe("claude");
    expect(steps?.pr?.agent).toBe("opencode");
    expect(steps?.["resolve-conflicts"]?.agent).toBe("claude");
  });

  test("reports a create-and-build that throws instead of leaving the launch stuck", async () => {
    // `addTask`, image saving and `startBuild` are all awaited from a `void`-ed
    // confirm handler, so a rejection escaping here would be unhandled and the
    // dialog would sit with a permanently disabled button and no explanation.
    addTaskMock.mockImplementationOnce(async () => {
      throw new Error("kanban store unavailable");
    });

    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Doomed task" },
    });
    launchBuild("Container");

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to create task and start build"),
    );
    expect(startBuildMock).not.toHaveBeenCalled();
    // Cleared in `finally`, so the launcher can be opened again.
    await waitFor(() => expect(buildButton().disabled).toBe(false));
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.kanban",
        event: "build.create-and-start-failed",
        fields: expect.objectContaining({ projectId: "project-1" }),
      }),
    );
    expect(logs.lines.join("\n")).not.toContain("Doomed task");
  });

  test("create mode attaches a pasted clipboard image with a generated UUID", async () => {
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));

    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(readImageMock).toHaveBeenCalledTimes(1);
      expect(screen.getByAltText(/^clipboard-.*\.png$/)).toBeTruthy();
      expect(toastSuccessMock).toHaveBeenCalledWith("Image pasted");
    });
    expect(pasteEvent.defaultPrevented).toBe(true);

    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Pasted image task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      expect(addImageMock).toHaveBeenCalledWith(
        "task-created",
        expect.stringMatching(/^clipboard-.*\.png$/),
        expect.any(String),
      );
    });
  });

  test("uses an image supplied by the browser paste event", async () => {
    const pastedFile = new File(["browser-image"], "browser.png", {
      type: "image/png",
    });
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pastedFile }],
        files: [],
      },
    });

    document.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(readImageMock).toHaveBeenCalledWith(pastedFile);
      expect(screen.getByAltText(/^clipboard-.*\.png$/)).toBeTruthy();
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
  });

  test("ignores image paste when focus is outside the task dialog", async () => {
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await act(async () => {});

    expect(readImageMock).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/^clipboard-.*\.png$/) === null).toBe(true);
    outside.remove();
  });

  test("paste exits cleanly when canvas creation or encoding fails", async () => {
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    HTMLCanvasElement.prototype.getContext = (() =>
      null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(readImageMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByAltText(/^clipboard-.*\.png$/) === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();

    cleanup();
    readImageMock.mockClear();
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData: putImageDataMock,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,") as typeof HTMLCanvasElement.prototype.toDataURL;
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(readImageMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByAltText(/^clipboard-.*\.png$/) === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("rejects an oversized encoded clipboard image", async () => {
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    HTMLCanvasElement.prototype.toDataURL = (() =>
      `data:image/png;base64,${"A".repeat(7 * 1024 * 1024)}`) as typeof HTMLCanvasElement.prototype.toDataURL;
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Image is too large (max 5 MB)");
    });
    expect(screen.queryByAltText(/^clipboard-.*\.png$/) === null).toBe(true);
  });

  test("pasted clipboard images attach directly to an existing task", async () => {
    readImageMock.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(addImageMock).toHaveBeenCalledWith(
        "task-1",
        expect.stringMatching(/^clipboard-.*\.png$/),
        "QUJD",
      );
      expect(toastSuccessMock).toHaveBeenCalledWith("Image pasted");
    });
  });

  test("existing task build actions start builds and close the dialog", async () => {
    const onOpenChange = mock(() => {});
    const task = makeTask();

    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={onOpenChange} />);

    launchBuild("Container");

    await waitFor(() => {
      expect(startBuildMock).toHaveBeenCalledWith(
        task,
        "containerized",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  test("an existing-task build returns to the board at once and records a failed start", async () => {
    const onOpenChange = mock(() => {});
    const task = makeTask();
    const pending = deferred<string | undefined>();
    startBuildMock.mockImplementationOnce(async (...args) => {
      // The hook reports the reason before resolving `undefined`.
      args[3]?.onFailure?.("Docker is not running");
      return pending.promise;
    });
    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={onOpenChange} />);

    launchBuild("Local");
    await waitFor(() => expect(startBuildMock).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(startBuildMock.mock.calls[0]![3]).toEqual(
      expect.objectContaining({ openEnvironment: false }),
    );

    await act(async () => {
      pending.resolve(undefined);
      await pending.promise;
    });
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(task.id)).toEqual(
      expect.objectContaining({ status: "failed", error: "Docker is not running" }),
    );
    // A failed start can be tried again.
    await waitFor(() => expect(buildButton().disabled).toBe(false));
    launchBuild("Local");
    await waitFor(() => expect(startBuildMock).toHaveBeenCalledTimes(2));
  });

  test.each([false, true])(
    "the card launcher returns to the board before the build settles (existing environment: %s)",
    async (hasEnvironment) => {
      const task = makeTask(hasEnvironment ? { environmentId: "env-1" } : {});
      appCommandStore(kanbanStore).setState({ tasks: [task] });
      const pending = deferred<string | undefined>();
      startBuildMock.mockReturnValueOnce(pending.promise);

      function BoardLauncher() {
        const [taskId, setTaskId] = useState<string | null>(task.id);
        return (
          <>
            <h1>Kanban board</h1>
            <KanbanCardBuildLauncher
              projectId={task.projectId}
              taskId={taskId}
              onClose={() => setTaskId(null)}
            />
          </>
        );
      }

      renderInAppCommandScope(<BoardLauncher />);
      expect(screen.getByRole("button", { name: "Start build" })).toBeTruthy();
      confirmLauncher("Container");
      if (hasEnvironment) {
        expect(screen.getByRole("alertdialog")).toBeTruthy();
        expect(screen.getByText("Environment already exists")).toBeTruthy();
        expect(startBuildMock).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Start build" }));
      }
      expect(screen.queryByRole("dialog") === null).toBe(true);
      expect(screen.queryByRole("alertdialog") === null).toBe(true);
      expect(screen.getByRole("heading", { name: "Kanban board" })).toBeTruthy();
      expect(startBuildMock).toHaveBeenCalledTimes(1);
      expect(startBuildMock.mock.calls[0]?.[3]).toMatchObject({ openEnvironment: false });
      expect(appCommandStore(kanbanStore).getState().buildStarts.get(task.id)?.status).toBe(
        "starting",
      );
      await act(async () => pending.resolve("pipeline-1"));
    },
  );

  test("existing environment build actions require confirmation before starting", async () => {
    const task = makeTask({ environmentId: "env-1" });

    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);

    launchBuild("Container");
    expect(startBuildMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Start build" }));

    await waitFor(() => {
      expect(startBuildMock).toHaveBeenCalledWith(
        task,
        "containerized",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      );
    });

    startBuildMock.mockClear();
    launchBuild("Local");
    expect(startBuildMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start build" }));
    await waitFor(() => {
      expect(startBuildMock).toHaveBeenCalledWith(
        task,
        "local",
        "claude",
        expect.objectContaining({
          steps: defaultSteps(),
          reviewers: expect.any(Array),
          reviewPreparation: expect.any(Object),
        }),
      );
    });
  });

  test("cancelling the existing-environment confirmation starts no build", async () => {
    const task = makeTask({ environmentId: "env-1" });

    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);

    launchBuild("Container");
    expect(screen.getByText("Environment already exists")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.queryByText("Environment already exists") === null).toBe(true),
    );
    // The held selection is dropped, so there is nothing left to confirm.
    expect(screen.queryByRole("button", { name: "Start build" }) === null).toBe(true);
    expect(startBuildMock).not.toHaveBeenCalled();
  });

  test("the launcher reopens on the default agent after being cancelled", () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    openLauncher();
    const defaultModelLabel = launcherPicker("Build").textContent;
    chooseLauncherPlatform("Build", "codex");
    expect(launcherPicker("Build").textContent).not.toBe(defaultModelLabel);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    openLauncher();
    expect(launcherPicker("Build").textContent).toBe(defaultModelLabel);
  });

  test("blocks another launch while a build start is in flight", async () => {
    const pending = deferred<string | undefined>();
    startBuildMock.mockImplementationOnce(() => pending.promise);

    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    launchBuild("Container");

    await waitFor(() => expect(buildButton().disabled).toBe(true));

    pending.resolve("pipeline-1");

    await waitFor(() => expect(buildButton().disabled).toBe(false));
  });

  test("reports a build start that throws instead of leaving the launch stuck", async () => {
    // The launcher's confirm handlers are `void`-ed, so a rejection escaping
    // here would be unhandled and the button would stay disabled forever.
    startBuildMock.mockImplementationOnce(() => {
      throw new Error("bridge exploded");
    });

    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);

    launchBuild("Container");

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Failed to start the build of "Existing task"', {
        description: "bridge exploded",
      }),
    );
    await waitFor(() => expect(buildButton().disabled).toBe(false));
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.kanban",
        event: "build.start-failed",
        fields: expect.objectContaining({ taskId: "task-1" }),
      }),
    );
  });

  test("an unfinished pipeline for the task blocks launching another build", () => {
    appCommandStore(buildPipelineStore)
      .getState()
      .replacePipeline(
        buildPipelineFixture({
          id: "pipeline-active",
          taskId: "task-1",
          projectId: "project-1",
          phase: "building",
        }),
      );

    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    expect(buildButton().disabled).toBe(true);

    cleanup();
    // A pipeline that already finished is not an active build.
    appCommandStore(buildPipelineStore)
      .getState()
      .replacePipeline(
        buildPipelineFixture({
          id: "pipeline-active",
          taskId: "task-1",
          projectId: "project-1",
          phase: "complete",
          backendRevision: 2,
        }),
      );

    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    expect(buildButton().disabled).toBe(false);
  });

  test("never offers OpenCode models owned by another project", async () => {
    getCachedOpenCodeModelCatalogMock.mockResolvedValueOnce({
      schemaVersion: 2,
      projectId: "project-other",
      catalogVersion: "catalog-v1",
      updatedAt: "2026-01-01T00:00:00.000Z",
      models: [{ id: "openrouter/zeta", name: "Zeta", provider: "OpenRouter", variants: [] }],
    });

    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask({ environmentId: "env-1" })} open onOpenChange={() => {}} />,
    );

    openLauncher();
    chooseLauncherPlatform("Build", "opencode");

    await waitFor(() =>
      expect(getCachedOpenCodeModelCatalogMock).toHaveBeenCalledWith("project-1"),
    );
    expect(launcherPicker("Build").textContent).toContain("Default");
    expect(launcherPicker("Build").textContent).not.toContain("Zeta");
  });

  test("loads the durable OpenCode model catalog for the build project", async () => {
    getCachedOpenCodeModelCatalogMock.mockResolvedValueOnce({
      schemaVersion: 2,
      projectId: "project-1",
      catalogVersion: "catalog-v1",
      updatedAt: "2026-01-01T00:00:00.000Z",
      models: [
        {
          id: "openrouter/project-model",
          name: "Project Model",
          provider: "OpenRouter",
          variants: ["high"],
        },
      ],
    });
    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask({ environmentId: "env-1" })} open onOpenChange={() => {}} />,
    );

    openLauncher();
    chooseLauncherPlatform("Build", "opencode");
    await waitFor(() => expect(launcherPicker("Build").textContent).toContain("Project Model"));
  });

  test("the launcher opens on the repository and project defaults", async () => {
    appCommandStore(configStore).setState({
      config: {
        ...initialConfig,
        global: {
          ...initialConfig.global,
          agentSettings: {
            ...initialConfig.global.agentSettings,
            platforms: {
              ...initialConfig.global.agentSettings?.platforms,
              codex: {
                ...initialConfig.global.agentSettings?.platforms?.codex,
                model: "gpt-6-luna",
              },
            },
          },
        },
        repositories: {
          ...initialConfig.repositories,
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
            agentSettings: { defaultAgent: "codex" },
          },
        },
      },
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project 1",
          gitUrl: "https://github.com/org/repo.git",
          localPath: "/tmp/project-1",
          addedAt: "2026-01-01T00:00:00.000Z",
          order: 0,
        },
      ],
    });

    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    openLauncher();

    // A project with a local path defaults to a worktree, not a container.
    expect(isChecked(screen.getByRole("radiogroup", { name: "Where it runs" }), /^Local/)).toBe(
      true,
    );
    expect(launcherPicker("Build").textContent).toContain("GPT-6-Luna");

    fireEvent.click(screen.getByRole("button", { name: "Start build" }));

    await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
    const [, environmentType, agent, options] = startBuildMock.mock.calls[0]!;
    expect(environmentType).toBe("local");
    expect(agent).toBe("codex");
    expect(options?.steps?.build).toEqual({
      agent: "codex",
      model: "gpt-6-luna",
      reasoningEffort: "high",
    });
  });

  test("clears the in-flight state when a build cannot start", async () => {
    // startBuild swallows its own failures and resolves undefined, so the
    // launcher's failure path is an early return from inside the try block.
    // Only the finally clause can put the buttons back.
    addTaskMock.mockImplementationOnce(async () => "");
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: "Doomed build" },
    });

    launchBuild("Container");

    // The store reports a failed create itself; the dialog only stops.
    await waitFor(() => expect(addTaskMock).toHaveBeenCalled());
    expect(toastErrorMock).not.toHaveBeenCalledWith("Failed to create task");
    expect(startBuildMock).not.toHaveBeenCalled();
    await waitFor(() => expect(buildButton().disabled).toBe(false));
    expect(
      (screen.getByRole("button", { name: "Create task" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("view build navigates to the linked environment and closes the dialog", () => {
    const onOpenChange = mock(() => {});
    const task = makeTask({ environmentId: "env-1" });
    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole("button", { name: /View build/ }));

    expect(navigateToBuildMock).toHaveBeenCalledWith(task);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("delete task control removes the task and closes the dialog", () => {
    const onOpenChange = mock(() => {});

    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask()} open onOpenChange={onOpenChange} />,
    );

    const deleteButton = screen.getByRole("dialog").querySelector("button");
    expect(deleteButton).toBeTruthy();
    fireEvent.click(deleteButton!);

    expect(deleteTaskMock).toHaveBeenCalledWith("task-1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("renders nothing when closed in edit mode with no task", () => {
    const { container } = renderInAppCommandScope(
      <KanbanTaskDialog task={null} open={false} onOpenChange={() => {}} />,
    );

    expect(container.innerHTML).toBe("");
    expect(
      screen.queryByText("View and edit task details, build actions, images, and comments.") ===
        null,
    ).toBe(true);
  });
});
