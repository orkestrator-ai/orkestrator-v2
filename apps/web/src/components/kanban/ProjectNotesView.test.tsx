import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  PROJECT_NOTES_LIMITS,
  type ProjectNotesHistory,
} from "@orkestrator/protocol/project-notes";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import * as realBackend from "@/lib/backend";
import { mockToastError } from "../../../../../tests/mocks/sonner";

const realBackendSnapshot = { ...realBackend };
const getProjectNotesMock = mock(async (_projectId: string) => ({ content: "saved notes" }));
const savedNotes = async (_projectId: string, content: string, base: number) => ({
  conflict: false,
  note: { content, revision: base + 1 },
});
const saveProjectNotesMock = mock(savedNotes);
const getComposeDraftMock = mock(
  async (..._args: unknown[]): Promise<Awaited<ReturnType<typeof realBackend.getComposeDraft>>> =>
    null,
);
const saveComposeDraftMock = mock(async (..._args: unknown[]) => undefined);
const deleteComposeDraftMock = mock(async (..._args: unknown[]) => undefined);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getProjectNotes: getProjectNotesMock,
  saveProjectNotes: saveProjectNotesMock,
  getComposeDraft: getComposeDraftMock,
  saveComposeDraft: saveComposeDraftMock,
  deleteComposeDraft: deleteComposeDraftMock,
  listProjectNotesVersions: (projectId: string) => listVersionsMock(projectId),
  getProjectNotesVersion: (projectId: string, id: string) => getVersionMock(projectId, id),
  restoreProjectNotesVersion: (projectId: string, id: string, revision: number) =>
    restoreMock(projectId, id, revision),
  dismissProjectNotesConflict: (projectId: string, id: string) => dismissMock(projectId, id),
}));

const versions = [
  {
    id: "v-2",
    revision: 4,
    savedAt: "2026-12-26T10:00:00.000Z",
    savedBy: "coordinator",
    length: 5,
  },
  { id: "v-1", revision: 3, savedAt: "2026-12-25T10:00:00.000Z", savedBy: "user", length: 5 },
].map((version) => ({ ...version, machineName: "Studio" })) as ProjectNotesHistory["versions"];
const listVersionsMock = mock(async (projectId: string): Promise<ProjectNotesHistory> => ({
  projectId,
  current: {
    revision: 5,
    savedAt: "2026-12-27T10:00:00.000Z",
    savedBy: "user",
    machineName: "Studio",
    length: 11,
  },
  versions,
}));
const getVersionMock = mock(async (_projectId: string, id: string) => ({
  id,
  content: `text of ${id}`,
  savedAt: "",
}));
const restoreMock = mock(async (_projectId: string, _id: string, _revision: number) => ({
  conflict: false,
}));
const dismissMock = mock(async (_projectId: string, _id: string) => undefined);

const { kanbanStore } = await import("@/stores/kanbanStore");
const { appCommandStore } = await import("@/test/app-command-store");
const { projectStore } = await import("@/stores/projectStore");
const { ProjectNotesView } = await import("./ProjectNotesView");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

afterEach(() => cleanup());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("ProjectNotesView", () => {
  let logs: LogCapture;

  afterEach(() => logs.restore());

  beforeEach(() => {
    logs = captureLogs();
    getProjectNotesMock.mockReset();
    getProjectNotesMock.mockResolvedValue({ content: "saved notes" });
    saveProjectNotesMock.mockReset();
    saveProjectNotesMock.mockImplementation(savedNotes);
    getComposeDraftMock.mockReset();
    getComposeDraftMock.mockResolvedValue(null);
    saveComposeDraftMock.mockReset();
    deleteComposeDraftMock.mockReset();
    deleteComposeDraftMock.mockResolvedValue(undefined);
    appCommandStore(kanbanStore).setState({
      notes: "",
      notesRevision: 0,
      notesUndecided: 0,
      notesLoading: false,
      notesLoaded: false,
      notesError: null,
      currentNotesProjectId: null,
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Orkestrator",
          gitUrl: "https://example.invalid/repo.git",
          localPath: null,
          addedAt: "2026-08-05T00:00:00.000Z",
          order: 0,
        },
      ],
    });
  });

  test("explains that notes live outside the repository", () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const notice = screen.getByRole("note").textContent ?? "";
    expect(notice).toContain("not in the repository");
    expect(notice).toContain("Unlike AGENTS.md");
    expect(notice).toContain("coordinator");
    expect(notice).toContain("Connected machines");
    expect(notice).toContain("last 20 versions");
    expect(screen.queryByRole("button", { name: "Back" }) === null).toBe(true);
  });

  test("loads notes, edits them, and saves explicitly", async () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "replacement" } });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(saveProjectNotesMock).toHaveBeenCalledWith("project-1", "replacement", 0),
    );
    await waitFor(() => expect(deleteComposeDraftMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  });

  test("does not erase text typed while an older save is in flight", async () => {
    const pendingSave = deferred<void>();
    saveProjectNotesMock.mockImplementationOnce(async (...args) => {
      await pendingSave.promise;
      return savedNotes(...args);
    });
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "first edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.change(editor, { target: { value: "newer edit" } });
    await act(async () => pendingSave.resolve());

    expect((editor as HTMLTextAreaElement).value).toBe("newer edit");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
  });

  test("serializes an older slow save before a newer manual save", async () => {
    const olderSave = deferred<void>();
    let backendContent = "saved notes";
    saveProjectNotesMock
      .mockImplementationOnce(async (_projectId, content, base) => {
        await olderSave.promise;
        backendContent = content;
        return savedNotes(_projectId, content, base);
      })
      .mockImplementationOnce(async (_projectId, content, base) => {
        backendContent = content;
        return savedNotes(_projectId, content, base);
      });
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "older edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveProjectNotesMock).toHaveBeenCalledTimes(1));

    fireEvent.change(editor, { target: { value: "newest edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The newer backend write waits behind the older one instead of racing it.
    expect(saveProjectNotesMock).toHaveBeenCalledTimes(1);

    olderSave.resolve();
    await waitFor(() => expect(saveProjectNotesMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(backendContent).toBe("newest edit"));
    expect((editor as HTMLTextAreaElement).value).toBe("newest edit");
    await waitFor(() => expect(deleteComposeDraftMock).toHaveBeenCalledTimes(1));
  });

  test("does not schedule a project-notes autosave while typing", async () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));
    const setTimeoutSpy = spyOn(globalThis, "setTimeout");

    try {
      fireEvent.change(editor, { target: { value: "first edit" } });
      fireEvent.change(editor, { target: { value: "typed and left alone" } });
      expect(saveProjectNotesMock).not.toHaveBeenCalled();
      // Durable draft persistence still schedules its 400 ms debounce. The
      // removed shared-note autosave used a separate 1000 ms timer.
      expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 1_000)).toBe(false);
      expect(deleteComposeDraftMock).not.toHaveBeenCalled();
      expect((editor as HTMLTextAreaElement).value).toBe("typed and left alone");
      expect(screen.getByText("Unsaved changes")).toBeTruthy();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  test("restores an unsaved durable draft after remount", async () => {
    const firstView = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const firstEditor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((firstEditor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(firstEditor, { target: { value: "recovered after remount" } });
    firstView.unmount();
    await waitFor(() => expect(saveComposeDraftMock).toHaveBeenCalled());

    getComposeDraftMock.mockResolvedValue({
      draftKey: "project-notes:project-1:editor",
      ownerType: "project",
      ownerId: "project-1",
      value: "recovered after remount",
      updatedAt: "2026-08-28T00:00:00.000Z",
      revision: 1,
    });
    const refresh = deferred<{ content: string }>();
    getProjectNotesMock.mockImplementationOnce(() => refresh.promise);
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const restoredEditor = await screen.findByPlaceholderText(/Write project notes here/);

    await waitFor(() =>
      expect((restoredEditor as HTMLTextAreaElement).value).toBe("recovered after remount"),
    );
    expect((restoredEditor as HTMLTextAreaElement).disabled).toBe(false);
    await act(async () => refresh.resolve({ content: "refreshed notes" }));
    expect((restoredEditor as HTMLTextAreaElement).value).toBe("recovered after remount");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep my draft" })).toBeTruthy();
  });

  test("keeps a live draft editable throughout a same-project resource refresh", async () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("saved notes"));
    fireEvent.change(editor, { target: { value: "unsaved draft" } });
    const refresh = deferred<{ content: string }>();
    getProjectNotesMock.mockImplementationOnce(() => refresh.promise);
    let loading!: Promise<void>;
    act(() => {
      loading = appCommandStore(kanbanStore).getState().loadNotes("project-1");
    });
    expect(editor.value).toBe("unsaved draft");
    expect(editor.disabled).toBe(false);
    fireEvent.change(editor, { target: { value: "edited during refresh" } });
    await act(async () => {
      refresh.resolve({ content: "remote notes" });
      await loading;
    });
    expect(editor.value).toBe("edited during refresh");
    expect(editor.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saveProjectNotesMock).toHaveBeenCalledWith("project-1", "edited during refresh", 0),
    );
  });

  test("retains the live draft and editability when a refresh fails and retries", async () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
      const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
      await waitFor(() => expect(editor.value).toBe("saved notes"));
      fireEvent.change(editor, { target: { value: "unsaved during failure" } });
      getProjectNotesMock.mockRejectedValueOnce(new Error("refresh failed"));
      await act(async () => {
        await appCommandStore(kanbanStore).getState().loadNotes("project-1");
      });
      expect(screen.getByRole("alert").textContent).toContain("refresh failed");
      expect(editor.value).toBe("unsaved during failure");
      expect(editor.disabled).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
      expect(editor.value).toBe("unsaved during failure");
      expect(editor.disabled).toBe(false);
    } finally {
      consoleError.mockRestore();
    }
  });

  test("flushes the durable draft on unmount without saving project notes", async () => {
    const view = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "unmounted before saving" } });
    view.unmount();

    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "project-notes:project-1:editor",
        "project",
        "project-1",
        { text: "unmounted before saving", base: 0 },
        0,
      ),
    );
    expect(saveProjectNotesMock).not.toHaveBeenCalled();
  });

  test("warns when an unsaved draft cannot be persisted on unmount", async () => {
    saveComposeDraftMock.mockRejectedValueOnce(new Error("draft storage unavailable"));
    const view = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "not durably stored" } });
    view.unmount();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Draft could not be saved", {
        id: "compose-draft-persistence:project-notes:project-1:editor",
        description:
          "Your input is still here, but it may be lost if you close or reload this view. Copy it somewhere safe or try editing again.",
      }),
    );
    expect(saveProjectNotesMock).not.toHaveBeenCalled();
  });

  test("discards the draft of the project the save belonged to after a switch", async () => {
    const pendingSave = deferred<void>();
    saveProjectNotesMock.mockImplementationOnce(async (...args) => {
      await pendingSave.promise;
      return savedNotes(...args);
    });
    const view = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "project one edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<ProjectNotesView projectId="project-2" />);
    await act(async () => pendingSave.resolve());

    // The completed save belongs to project-1, so its recovery record is the one
    // that may be removed — never the freshly keyed project-2 draft.
    await waitFor(() => expect(deleteComposeDraftMock).toHaveBeenCalled());
    for (const call of deleteComposeDraftMock.mock.calls) {
      expect(call[0]).toBe("project-notes:project-1:editor");
    }
  });

  test("never renders the previous project's draft while the next load is pending or failed", async () => {
    const secondLoad = deferred<{ content: string }>();
    getProjectNotesMock
      .mockResolvedValueOnce({ content: "private project one notes" })
      .mockImplementationOnce(() => secondLoad.promise);
    const view = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = (await screen.findByPlaceholderText(
      /Write project notes here/,
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("private project one notes"));

    view.rerender(<ProjectNotesView projectId="project-2" />);
    expect(editor.value).toBe("");
    expect(editor.disabled).toBe(true);

    secondLoad.reject(new Error("project two unavailable"));
    await screen.findByRole("alert");
    expect(editor.value).toBe("");
    expect(editor.disabled).toBe(true);
  });

  test("re-persists a draft that is edited again after a discard", async () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "saved once" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deleteComposeDraftMock).toHaveBeenCalled());

    fireEvent.change(editor, { target: { value: "edited after the discard" } });

    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "project-notes:project-1:editor",
        "project",
        "project-1",
        { text: "edited after the discard", base: 1 },
        0,
      ),
    );
  });

  test("keeps the editor disabled and saves nothing when the load fails", async () => {
    getProjectNotesMock.mockRejectedValueOnce(new Error("notes unavailable"));
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("notes unavailable");
    const editor = screen.getByPlaceholderText(/Write project notes here/) as HTMLTextAreaElement;
    // An enabled empty editor could save its first keystroke over the real
    // backend notes, which the failed load never read.
    expect(editor.disabled).toBe(true);
    expect(editor.value).toBe("");
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);

    fireEvent.change(editor, { target: { value: "x" } });
    expect(saveProjectNotesMock).not.toHaveBeenCalled();
    expect(saveComposeDraftMock).not.toHaveBeenCalled();

    getProjectNotesMock.mockResolvedValue({ content: "recovered notes" });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(editor.value).toBe("recovered notes"));
    expect(editor.disabled).toBe(false);
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.kanban",
        event: "notes.load-failed",
        fields: expect.objectContaining({ projectId: "project-1" }),
      }),
    );
  });

  test("a stale save retains the draft and lets the user review the current revision", async () => {
    saveProjectNotesMock.mockResolvedValueOnce({
      conflict: true,
      note: { content: "Another editor", revision: 3 },
    });
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("saved notes"));
    fireEvent.change(editor, { target: { value: "My draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Another editor");
    expect(editor.value).toBe("My draft");
    expect(saveProjectNotesMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saveProjectNotesMock).toHaveBeenLastCalledWith("project-1", "My draft", 3),
    );
  });

  test("keeps failed edits visible and recoverable", async () => {
    saveProjectNotesMock.mockRejectedValueOnce(new Error("disk full"));
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));

    fireEvent.change(editor, { target: { value: "unsaved edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.kanban",
          event: "notes.draft-retained",
          fields: expect.objectContaining({
            projectId: "project-1",
            error: expect.objectContaining({ message: "disk full" }),
          }),
        }),
      ),
    );
    expect(logs.records()).toContainEqual(
      expect.objectContaining({ level: "error", area: "web.kanban", event: "notes.save-failed" }),
    );
    expect(logs.lines.join("\n")).not.toContain("unsaved edit");
    expect((editor as HTMLTextAreaElement).value).toBe("unsaved edit");
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
  });

  test("a refresh that confirms a lost acknowledgement becomes the new edit base", async () => {
    saveProjectNotesMock.mockRejectedValueOnce(new Error("connection lost"));
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = (await screen.findByPlaceholderText(
      /Write project notes here/,
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("saved notes"));
    fireEvent.change(editor, { target: { value: "my edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/Save unconfirmed/);

    // The write did land: the refreshed snapshot holds the submitted text.
    getProjectNotesMock.mockResolvedValue({ content: "my edit", revision: 1 } as never);
    fireEvent.click(screen.getByRole("button", { name: "Refresh notes" }));
    await waitFor(() => expect(screen.queryByText(/Save unconfirmed/) === null).toBe(true));
    expect(screen.queryByText(/Review saved revision/) === null).toBe(true);

    fireEvent.change(editor, { target: { value: "my edit, continued" } });
    expect(screen.queryByText(/Review saved revision/) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saveProjectNotesMock).toHaveBeenLastCalledWith("project-1", "my edit, continued", 1),
    );
  });

  test.each([
    ["saved", "too long to share"],
    ["draft", "too long to save"],
  ])("says that a %s text over the limit is %s", async (kind, message) => {
    const long = "x".repeat(PROJECT_NOTES_LIMITS.maxChars + 1);
    if (kind === "saved") getProjectNotesMock.mockResolvedValue({ content: long });
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await screen.findByPlaceholderText(/Write project notes here/);
    await waitFor(() => expect(editor.hasAttribute("disabled")).toBe(false));
    if (kind === "draft") fireEvent.change(editor, { target: { value: long } });
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(editor, { target: { value: "short" } });
    await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });

  describe("history", () => {
    const notes = (over: Record<string, unknown> = {}) => ({
      content: "saved notes",
      revision: 5,
      ...over,
    });
    const open = async (name: "History" | "Compare" = "History") => {
      renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
      const button = await screen.findByRole("button", { name });
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      expect(listVersionsMock).not.toHaveBeenCalled();
      fireEvent.click(button);
      await screen.findByRole("dialog", { name: "Notes history" });
    };
    const shown = () => screen.findByLabelText("Notes text");

    beforeEach(() => {
      for (const each of [listVersionsMock, getVersionMock, restoreMock, dismissMock]) {
        each.mockClear();
      }
      getProjectNotesMock.mockResolvedValue(notes());
    });

    test("shows an earlier version and restores it over the revision on screen", async () => {
      await open();
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      expect(screen.getByText("Coordinator on Studio")).toBeTruthy();
      fireEvent.click(screen.getAllByRole("button", { name: /You on Studio/ })[1]!);
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-1"));
      getProjectNotesMock.mockResolvedValue(notes({ content: "text of v-1", revision: 6 }));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      await waitFor(() => expect(restoreMock).toHaveBeenCalledWith("project-1", "v-1", 5));
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-1"));
      expect(screen.queryByRole("button", { name: "Restore this version" }) === null).toBe(true);
    });

    test("says that nothing was restored when the notes moved", async () => {
      restoreMock.mockResolvedValueOnce({ conflict: true });
      await open();
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      expect((await screen.findByRole("alert")).textContent).toContain("nothing was restored");
    });

    test("keeps saying so once the newer notes and their versions have loaded", async () => {
      restoreMock.mockResolvedValueOnce({ conflict: true });
      await open();
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      getProjectNotesMock.mockResolvedValue(notes({ content: "newer", revision: 6 }));
      listVersionsMock.mockImplementationOnce(async (projectId) => ({
        projectId,
        current: { ...versions[0]!, revision: 6 },
        versions: [{ ...versions[0]!, id: "v-3", revision: 5 }, ...versions],
      }));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      await waitFor(() => expect(listVersionsMock).toHaveBeenCalledTimes(2));
      await act(async () => {
        await listVersionsMock.mock.results[1]!.value;
      });
      expect(screen.getByRole("alert").textContent).toContain("nothing was restored");
      // The version that was added on top does not take the place of the one chosen.
      expect((await shown()).textContent).toBe("text of v-2");
      // Looking at a version is the review it asks for.
      fireEvent.click(screen.getByRole("button", { name: /Current notes/ }));
      expect(screen.queryByRole("alert") === null).toBe(true);
    });

    test("a version that cannot be read says so and can be asked for again", async () => {
      getVersionMock.mockRejectedValueOnce(new Error("unavailable"));
      await open();
      expect((await screen.findByRole("alert")).textContent).toContain("Could not load");
      expect(
        screen.getByRole("button", { name: "Restore this version" }).hasAttribute("disabled"),
      ).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      expect(screen.queryByRole("alert") === null).toBe(true);
    });

    test("a restore that ends after a switch leaves the other project's editor alone", async () => {
      const restoring = deferred<{ conflict: boolean }>();
      restoreMock.mockImplementationOnce(() => restoring.promise);
      const { rerender } = renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
      const button = await screen.findByRole("button", { name: "History" });
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      fireEvent.click(button);
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      getProjectNotesMock.mockResolvedValue({ content: "project 2 notes" });
      rerender(<ProjectNotesView projectId="project-2" />);
      const editor = () =>
        screen.getByPlaceholderText<HTMLTextAreaElement>(/Write project notes here/);
      await waitFor(() => expect(editor().value).toBe("project 2 notes"));
      fireEvent.change(editor(), { target: { value: "project 2 draft" } });
      getProjectNotesMock.mockClear();
      await act(async () => {
        restoring.resolve({ conflict: false });
        await restoring.promise;
      });
      expect(getProjectNotesMock).not.toHaveBeenCalled();
      expect(editor().value).toBe("project 2 draft");
      expect(editor().disabled).toBe(false);
    });

    test("a restore keeps an unsaved draft for the user to decide", async () => {
      renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
      const editor = await screen.findByPlaceholderText(/Write project notes here/);
      await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("saved notes"));
      fireEvent.change(editor, { target: { value: "my draft" } });
      fireEvent.click(screen.getByRole("button", { name: "History" }));
      await screen.findByText("Your unsaved changes stay in the editor.");
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-2"));
      getProjectNotesMock.mockResolvedValue(notes({ content: "text of v-2", revision: 6 }));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      await waitFor(() => expect(screen.getByText(/Review saved revision 6/)).toBeTruthy());
      expect((editor as HTMLTextAreaElement).value).toBe("my draft");
    });

    test("offers a version that was set aside and lets the user keep the current notes", async () => {
      getProjectNotesMock.mockResolvedValue(notes({ undecided: 1 }));
      const setAside = {
        ...versions[1]!,
        id: "v-0",
        machineName: "Laptop",
        conflict: true as const,
      };
      listVersionsMock.mockImplementation(async (projectId) => ({
        projectId,
        current: { ...versions[0]!, revision: 5 },
        versions: [...versions, setAside],
      }));
      await open("Compare");
      // It is the one on screen, although two newer versions exist.
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-0"));
      expect(screen.getByText("You on Laptop")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Use this version" })).toBeTruthy();
      getProjectNotesMock.mockResolvedValue(notes());
      fireEvent.click(screen.getByRole("button", { name: "Keep current notes" }));
      await waitFor(() => expect(dismissMock).toHaveBeenCalledWith("project-1", "v-0"));
      await waitFor(async () => expect((await shown()).textContent).toBe("saved notes"));
      expect(screen.queryByText(/was saved elsewhere and set aside/) === null).toBe(true);
      expect(restoreMock).not.toHaveBeenCalled();

      // Closed and opened again, it starts on the versions, not on the last choice.
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      const history = await screen.findByRole("button", { name: "History" });
      await waitFor(() => expect(document.activeElement === history).toBe(true));
      fireEvent.click(history);
      await waitFor(async () => expect((await shown()).textContent).toBe("text of v-0"));
    });

    test("an older node keeps its notes page and says that it has no history", async () => {
      listVersionsMock.mockImplementation(async () => {
        throw new Error(unknownBackendCommandMessage("list_project_notes_versions"));
      });
      await open();
      expect((await screen.findByRole("alert")).textContent).toContain("older Orkestrator");
    });
  });
});
