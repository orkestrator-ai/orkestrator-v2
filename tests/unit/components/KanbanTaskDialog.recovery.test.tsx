import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandScope } from "@/lib/node-scope-slots";
import { stopWatchingSetups } from "@/components/kanban/kanban-build-start";
import { isObservingTicketSetup } from "@/components/kanban/kanban-ticket-setup-watch";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../mocks/sonner";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

/**
 * Recovering a create-task submission: the request key stored with the draft
 * is kept while its outcome is uncertain and released only once the owning
 * backend's ledger says nothing was saved under it. A local Create & Build
 * keeps reporting its environment setup after the dialog has closed.
 */

import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";

type Snapshot = Awaited<ReturnType<typeof realBackend.getTicketOperation>>;
type Operation = NonNullable<Snapshot["operation"]>;
type CreateInput = Parameters<typeof realBackend.createCompleteTicket>[0];
type StoredDraft = Awaited<ReturnType<typeof realBackend.getComposeDraft>>;

const owner = { installationId: "node", namespace: "current" };
function op(fields: Partial<Operation>): Operation {
  return {
    operationId: "op-1",
    revision: 1,
    stage: "done",
    state: "succeeded",
    setup: "none",
    actions: [],
    ...fields,
  };
}
const saved: Snapshot = { ...owner, operation: op({ ticketId: "task-created" }) };
const nothing: Snapshot = { ...owner, operation: null };

const startBuildMock = mock(async (): Promise<string | undefined> => "pipeline-1");
const lookup = mock(async (_input: { projectId: string; taskId?: string; requestId?: string }) =>
  Promise.resolve(nothing),
);
const createTicket = mock(async (_input: CreateInput) => Promise.resolve(saved));
const getComposeDraftMock = mock(async (_draftKey: string): Promise<StoredDraft> => null);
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

const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({ startBuild: startBuildMock, navigateToBuild: mock(() => {}) }),
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getKanbanImageData: mock(async () => ""),
  getEnvironmentHead: mock(async () => null),
  getCachedOpenCodeModelCatalog: mock(async () => null),
  getKanbanTask: mock(async () => null),
  getTicketOperation: lookup,
  createCompleteTicket: createTicket,
  getComposeDraft: getComposeDraftMock,
  saveComposeDraft: saveComposeDraftMock,
  deleteComposeDraft: deleteComposeDraftMock,
}));

const { KanbanTaskDialog } = await import("@/components/kanban/KanbanTaskDialog");
const { kanbanStore } = await import("@/stores/kanbanStore");
const initialKanbanState = appCommandStore(kanbanStore).getState();
const originalReadAsDataURL = FileReader.prototype.readAsDataURL;

const DRAFT_KEY = "kanban-create:project-1:task";

function openDialog(onOpenChange: (open: boolean) => void = () => {}) {
  return renderInAppCommandScope(
    <KanbanTaskDialog
      task={null}
      open
      onOpenChange={onOpenChange}
      createForProjectId="project-1"
    />,
  );
}

function stored(value: Record<string, unknown>): StoredDraft {
  return {
    draftKey: DRAFT_KEY,
    ownerType: "project",
    ownerId: "project-1",
    revision: 1,
    updatedAt: "2026-01-02T00:00:00.000Z",
    value,
  };
}

/** The draft value the latest save stored, as a reopened dialog would load it. */
function lastSavedDraft(): StoredDraft {
  return stored(saveComposeDraftMock.mock.calls.at(-1)![3] as Record<string, unknown>);
}

const titleInput = () => screen.getByPlaceholderText("Task title...") as HTMLInputElement;
const descriptionInput = () => screen.getByPlaceholderText("Description...") as HTMLTextAreaElement;
const criteriaInput = () =>
  screen.getByPlaceholderText("Define what 'done' looks like...") as HTMLTextAreaElement;
/** The form is locked (inert) while a submission's outcome is unknown. */
const locked = () => titleInput().closest("[inert]") !== null;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function launchLocalBuild() {
  fireEvent.click(screen.getByRole("button", { name: "Build…" }));
  fireEvent.click(
    within(screen.getByRole("radiogroup", { name: "Where it runs" })).getByRole("radio", {
      name: /^Local/,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Start build" }));
}

const pendingSubmission = {
  requestId: "req-original",
  namespace: "current",
  installationId: "node",
};

beforeEach(() => {
  cleanup();
  toastErrorMock.mockClear();
  toastSuccessMock.mockClear();
  startBuildMock.mockClear();
  lookup.mockReset();
  lookup.mockResolvedValue(nothing);
  createTicket.mockReset();
  createTicket.mockResolvedValue(saved);
  getComposeDraftMock.mockReset();
  getComposeDraftMock.mockResolvedValue(null);
  saveComposeDraftMock.mockClear();
  deleteComposeDraftMock.mockReset();
  deleteComposeDraftMock.mockResolvedValue(undefined);
  FileReader.prototype.readAsDataURL = function (this: FileReader) {
    Object.defineProperty(this, "result", {
      configurable: true,
      value: "data:image/png;base64,aW1hZ2U=",
    });
    this.onload?.(new ProgressEvent("load") as ProgressEvent<FileReader>);
  };
  appCommandStore(kanbanStore).setState({
    ...initialKanbanState,
    tasks: [],
    refreshTask: mock(async () => true),
  });
});

afterEach(() => {
  cleanup();
  stopWatchingSetups(appCommandScope());
  FileReader.prototype.readAsDataURL = originalReadAsDataURL;
});

afterAll(() => {
  appCommandStore(kanbanStore).setState(initialKanbanState, true);
  mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

describe("KanbanTaskDialog submission recovery", () => {
  test("typing during a draft load keeps its submission, and a submit reuses the original key", async () => {
    const snapshot = deferred<StoredDraft>();
    getComposeDraftMock.mockImplementationOnce(() => snapshot.promise);
    lookup.mockResolvedValue(saved);
    const close = mock((_open: boolean) => {});
    openDialog(close);

    fireEvent.change(titleInput(), { target: { value: "Typed while loading" } });
    await act(async () =>
      snapshot.resolve(
        stored({
          title: "Stored title",
          description: "",
          acceptanceCriteria: "",
          images: [],
          submission: pendingSubmission,
        }),
      ),
    );

    // The user's text wins, and the debounced write keeps the key with it.
    await waitFor(() =>
      expect(
        saveComposeDraftMock.mock.calls.some(([key, , , value]) => {
          const draft = value as { title?: string; submission?: { requestId?: string } };
          return (
            key === DRAFT_KEY &&
            draft.title === "Typed while loading" &&
            draft.submission?.requestId === "req-original"
          );
        }),
      ).toBe(true),
    );
    expect(titleInput().value).toBe("Typed while loading");

    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(createTicket.mock.calls.length).toBeLessThanOrEqual(1);
    for (const [input] of createTicket.mock.calls) expect(input.requestId).toBe("req-original");
    for (const [input] of lookup.mock.calls) expect(input.requestId).toBe("req-original");
  });

  test("a restored submission the ledger shows as interrupted unlocks the draft for a fresh submit", async () => {
    getComposeDraftMock.mockResolvedValueOnce(
      stored({
        title: "Interrupted task",
        priority: "high",
        description: "Kept description",
        acceptanceCriteria: "Kept criteria",
        images: [
          {
            id: "image-1",
            filename: "kept.png",
            data: "aW1hZ2U=",
            previewUrl: "data:image/png;base64,aW1hZ2U=",
          },
        ],
        submission: pendingSubmission,
      }),
    );
    lookup.mockResolvedValueOnce({
      ...owner,
      operation: op({ state: "interrupted", actions: ["review"] }),
    });
    const close = mock((_open: boolean) => {});
    openDialog(close);

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "The task was not saved. Your draft is ready to submit again.",
      ),
    );
    expect(locked()).toBe(false);
    expect(titleInput().value).toBe("Interrupted task");
    expect(screen.getByAltText("kept.png")).toBeTruthy();
    // The released draft is stored without the old key.
    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        DRAFT_KEY,
        "project",
        "project-1",
        expect.not.objectContaining({ submission: expect.anything() }),
        expect.any(Number),
      ),
    );
    const released = saveComposeDraftMock.mock.calls.at(-1)![3] as Record<string, unknown>;
    expect(released.submission).toBeUndefined();
    expect(released.priority).toBe("high");
    // Plain comparisons: Bun's toMatchObject with a nested asymmetric matcher
    // rewrites the received object, which is the component's own image state.
    expect([released.title, released.description, released.acceptanceCriteria]).toEqual([
      "Interrupted task",
      "Kept description",
      "Kept criteria",
    ]);
    expect((released.images as { filename: string }[]).map((image) => image.filename)).toEqual([
      "kept.png",
    ]);

    fireEvent.change(titleInput(), { target: { value: "Interrupted task, edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(createTicket).toHaveBeenCalledTimes(1);
    const input = createTicket.mock.calls[0]![0];
    expect(input.requestId).not.toBe("req-original");
    expect(input).toMatchObject({
      title: "Interrupted task, edited",
      priority: "high",
      description: "Kept description",
      acceptanceCriteria: "Kept criteria",
      images: [{ filename: "kept.png", data: "aW1hZ2U=" }],
    });
  });

  test("an interrupted create answer is confirmed by the ledger before the draft unlocks", async () => {
    createTicket.mockResolvedValueOnce({ ...owner, operation: op({ state: "interrupted" }) });
    lookup
      .mockResolvedValueOnce(nothing)
      .mockResolvedValueOnce({ ...owner, operation: op({ state: "interrupted" }) });
    openDialog();
    fireEvent.change(titleInput(), { target: { value: "Needs another go" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Task could not be saved. Check the images and try again.",
      ),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1]![0].requestId).toBe(createTicket.mock.calls[0]![0].requestId);
    await waitFor(() => expect(locked()).toBe(false));
    expect(titleInput().value).toBe("Needs another go");

    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(createTicket).toHaveBeenCalledTimes(2));
    expect(createTicket.mock.calls[1]![0].requestId).not.toBe(
      createTicket.mock.calls[0]![0].requestId,
    );
    expect(createTicket.mock.calls[1]![0].title).toBe("Needs another go");
  });

  test("a create rejected before admission unlocks the draft for a fresh submit", async () => {
    createTicket.mockRejectedValueOnce(new Error("Project not found"));
    const close = mock((_open: boolean) => {});
    openDialog(close);
    fireEvent.change(titleInput(), { target: { value: "Rejected early" } });
    fireEvent.change(criteriaInput(), { target: { value: "Still here" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Task could not be saved. Your draft is still available.",
      ),
    );
    await waitFor(() => expect(locked()).toBe(false));
    expect(criteriaInput().value).toBe("Still here");
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(createTicket.mock.calls[1]![0].requestId).not.toBe(
      createTicket.mock.calls[0]![0].requestId,
    );
  });

  test("an uncertain outcome stays locked with a Check status action that never resends", async () => {
    createTicket.mockRejectedValueOnce(new Error("connection lost"));
    lookup
      .mockResolvedValueOnce(nothing)
      .mockRejectedValueOnce(new Error("lookup unavailable"))
      .mockResolvedValueOnce({ ...owner, operation: op({ state: "running", stage: "saving" }) })
      .mockResolvedValueOnce(saved);
    openDialog();
    fireEvent.change(titleInput(), { target: { value: "Unknown outcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not confirm the task. Your draft is still available.",
      ),
    );
    const requestId = createTicket.mock.calls[0]![0].requestId;
    expect(locked()).toBe(true);
    const check = await screen.findByRole("button", { name: "Check status" });

    fireEvent.click(check);
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "The task is still being saved. Check its status again in a moment.",
      ),
    );
    expect(locked()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Task already saved"));
    expect(createTicket).toHaveBeenCalledTimes(1);
    for (const [input] of lookup.mock.calls) expect(input.requestId).toBe(requestId);
    expect(deleteComposeDraftMock).toHaveBeenCalledTimes(1);
  });

  test("Cancel keeps a pending submission and reopening reconciles its original key", async () => {
    createTicket.mockRejectedValueOnce(new Error("connection lost"));
    lookup.mockResolvedValueOnce(nothing).mockRejectedValueOnce(new Error("lookup unavailable"));
    const close = mock((_open: boolean) => {});
    const view = openDialog(close);
    fireEvent.change(titleInput(), { target: { value: "Cancelled while pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not confirm the task. Your draft is still available.",
      ),
    );
    const requestId = createTicket.mock.calls[0]![0].requestId;

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(close).toHaveBeenCalledWith(false);
    await act(async () => {});
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
    const draft = lastSavedDraft();
    expect(draft?.value).toMatchObject({ submission: { requestId } });
    view.unmount();

    getComposeDraftMock.mockResolvedValueOnce(draft);
    lookup.mockResolvedValueOnce(saved);
    openDialog();
    await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Task already saved"));
    expect(lookup.mock.calls.at(-1)![0]).toEqual({ projectId: "project-1", requestId });
    expect(createTicket).toHaveBeenCalledTimes(1);
  });

  test("leaving during the owner lookup keeps every field and image for the next open", async () => {
    const ownerLookup = deferred<Snapshot>();
    lookup.mockImplementationOnce(() => ownerLookup.promise);
    const view = openDialog();
    await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
    fireEvent.change(titleInput(), { target: { value: "Left mid-lookup" } });
    fireEvent.change(descriptionInput(), { target: { value: "A description" } });
    fireEvent.change(criteriaInput(), { target: { value: "Criteria" } });
    fireEvent.change(document.querySelector("input[type=file]")!, {
      target: { files: [new File(["image"], "shot.png", { type: "image/png" })] },
    });
    await screen.findByAltText("shot.png");
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));

    view.unmount();
    await act(async () => ownerLookup.reject(new Error("unreachable")));
    expect(createTicket).not.toHaveBeenCalled();
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();

    getComposeDraftMock.mockResolvedValueOnce(lastSavedDraft());
    openDialog();
    await waitFor(() => expect(titleInput().value).toBe("Left mid-lookup"));
    expect(descriptionInput().value).toBe("A description");
    expect(criteriaInput().value).toBe("Criteria");
    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(locked()).toBe(false);
  });

  test.each([
    {
      setup: "failed" as const,
      message: "Task saved. Review the failed build on the board.",
    },
    { setup: "approval" as const, message: "Environment setup needs approval" },
  ])(
    "a local Create & Build still starting reports a later setup $setup after the dialog closes",
    async ({ setup, message }) => {
      createTicket.mockResolvedValueOnce({
        ...owner,
        operation: op({
          ticketId: "task-created",
          pipelineId: "pipeline-local",
          setup: "starting",
          actions: ["refresh"],
        }),
      });
      lookup
        .mockResolvedValueOnce(nothing)
        .mockResolvedValueOnce({
          ...owner,
          operation: op({
            ticketId: "task-created",
            pipelineId: "pipeline-local",
            setup: "starting",
            actions: ["refresh"],
          }),
        })
        .mockResolvedValue({
          ...owner,
          operation: op({
            ticketId: "task-created",
            pipelineId: "pipeline-local",
            setup,
            actions: setup === "approval" ? ["approve", "refresh"] : ["review"],
          }),
        });
      const close = mock((_open: boolean) => {});
      const view = openDialog(close);
      fireEvent.change(titleInput(), { target: { value: "Build me" } });
      launchLocalBuild();

      await waitFor(() => expect(close).toHaveBeenCalledWith(false));
      expect(toastSuccessMock).toHaveBeenCalledWith("Build pipeline starting");
      view.unmount();

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(message, expect.anything()), {
        timeout: 4_000,
      });
      const requestId = createTicket.mock.calls[0]![0].requestId;
      expect(lookup.mock.calls.at(-1)![0]).toEqual({
        projectId: "project-1",
        taskId: "task-created",
        requestId,
      });
      // Settled: the watch has stopped, so nothing reads again.
      expect(isObservingTicketSetup(appCommandScope(), { projectId: "project-1", requestId })).toBe(
        false,
      );
      expect(startBuildMock).not.toHaveBeenCalled();
    },
  );

  test("a restored Create & Build receipt reports its setup instead of clearing silently", async () => {
    getComposeDraftMock.mockResolvedValueOnce(
      stored({
        title: "Restored build",
        description: "",
        acceptanceCriteria: "",
        images: [],
        submission: {
          ...pendingSubmission,
          selection: { environmentType: "local", steps: {} },
        },
      }),
    );
    lookup.mockResolvedValueOnce({
      ...owner,
      operation: op({
        ticketId: "task-created",
        pipelineId: "pipeline-local",
        setup: "approval",
        actions: ["approve", "refresh"],
      }),
    });
    openDialog();
    await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Task already saved"));
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Environment setup needs approval",
      expect.objectContaining({ description: expect.stringContaining("Restored build") }),
    );
    expect(deleteComposeDraftMock).toHaveBeenCalledWith(DRAFT_KEY, expect.any(Number));
  });
});
