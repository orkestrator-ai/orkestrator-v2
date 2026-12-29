import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
const listVersions = async (projectId: string): Promise<ProjectNotesHistory> => ({
  projectId,
  current: {
    revision: 5,
    savedAt: "2026-12-27T10:00:00.000Z",
    savedBy: "user",
    machineName: "Studio",
    length: 11,
  },
  versions,
});
const listVersionsMock = mock(listVersions);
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

const EDITOR = { name: "Project notes" };

/** Goes to the editor as the user does; found by role, so a hidden one does not count. */
async function openEditor(content = "saved notes"): Promise<HTMLTextAreaElement> {
  const edit = screen.getByRole("button", { name: "Edit" });
  await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
  fireEvent.click(edit);
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", EDITOR);
  await waitFor(() => expect(editor.value).toBe(content));
  return editor;
}

/** The editor while the notes are not loaded: it must exist disabled and empty, or be hidden. */
const unreadyEditor = () =>
  screen.getByPlaceholderText<HTMLTextAreaElement>(/Write project notes here/);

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
    const line = screen.getByRole("note").textContent ?? "";
    expect(line).toContain("Every agent on this project gets these notes");
    expect(line).toContain("not stored in the repository");
    expect(line).not.toContain("AGENTS.md");
    const more = screen.getByRole("button", { name: "Learn more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const notice = screen.getByRole("note").textContent ?? "";
    expect(notice).toContain("unlike AGENTS.md");
    expect(notice).toContain("coordinator");
    expect(notice).toContain("Connected machines");
    expect(notice).toContain("last 20 versions");
    expect(screen.queryByRole("button", { name: "Back" }) === null).toBe(true);
  });

  test("loads notes, edits them, and saves explicitly", async () => {
    renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    const editor = await openEditor();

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
    const editor = await openEditor();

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
    const editor = await openEditor();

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
    const editor = await openEditor();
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
    const firstEditor = await openEditor();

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
    // A draft opens for editing, without a click on Edit.
    const restoredEditor = await screen.findByRole("textbox", EDITOR);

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
    const editor = await openEditor();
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
      const editor = await openEditor();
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
    const editor = await openEditor();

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
    const editor = await openEditor();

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
    const editor = await openEditor();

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
    const editor = await openEditor("private project one notes");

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
    const editor = await openEditor();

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
    const editor = unreadyEditor();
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

    expect(await openEditor("recovered notes")).toBe(editor);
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
    const editor = await openEditor();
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
    const editor = await openEditor();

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
    const editor = await openEditor();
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
    const editor = await openEditor(kind === "saved" ? long : undefined);
    if (kind === "draft") fireEvent.change(editor, { target: { value: long } });
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(editor, { target: { value: "short" } });
    await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });

  describe("reading and editing", () => {
    const LIMIT = PROJECT_NOTES_LIMITS.maxPromptBytes;
    const state = () => screen.getByRole("heading", { level: 2 }).parentElement!.textContent!;
    const disabled = (name: string) =>
      screen.getByRole("button", { name }).hasAttribute("disabled");
    const reader = () => screen.findByRole("region", EDITOR);
    const saveKeys = () =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "s", ctrlKey: true });
    const open = (content: string, revision = 5) => {
      getProjectNotesMock.mockResolvedValue({ content, revision } as never);
      return renderInAppCommandScope(<ProjectNotesView projectId="project-1" />);
    };

    beforeEach(() => {
      listVersionsMock.mockReset();
      listVersionsMock.mockImplementation(listVersions);
    });

    test("saved notes open formatted, and pictures and unsafe links stay text", async () => {
      open(
        "# Rules\n\n**Bold** ![Flow](https://pictures.example.invalid/a.png) [bad](javascript:alert(1)) [port](https://example.invalid:bad/path) [host](<https://bad host.invalid/>) [good](https://example.invalid/)",
      );
      const area = await reader();
      expect(area.querySelector("h1")?.textContent).toBe("Rules");
      expect(area.querySelector("img") === null).toBe(true);
      expect(area.textContent).toContain("[Image: Flow]");
      const links = [...area.querySelectorAll("a")].map((link) => link.getAttribute("href"));
      expect(links).toEqual(["https://example.invalid/"]);
      expect(screen.queryByRole("textbox", EDITOR) === null).toBe(true);
    });

    test("a link in long notes finds its address at their end", async () => {
      const filler = "A paragraph of the long notes.\n\n".repeat(1_200);
      open(`See the [guide][ref].\n\n${filler}[ref]: https://example.invalid/guide\n`);
      const link = (await reader()).querySelector("a");
      expect(link?.textContent).toBe("guide");
      expect(link?.getAttribute("href")).toBe("https://example.invalid/guide");
    });

    test("a part too long to format is shown whole, as written", async () => {
      const long = `**As written** ${"word ".repeat(7_000)}end of the part`;
      open(`# Before\n\n${long}\n\n# After\n`);
      const area = await reader();
      await within(area).findByText(/This part is too long to format/);
      expect(area.querySelector("pre")?.textContent).toBe(`${long}\n\n`);
      expect([...area.querySelectorAll("h1")].map((heading) => heading.textContent)).toEqual([
        "Before",
        "After",
      ]);
    });

    test("switching views with nothing typed changes nothing", async () => {
      const text = "one\n\n\n  two  \n* three\n";
      open(text);
      await reader();
      await openEditor(text);
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
      await openEditor(text);
      expect(state()).not.toContain("Unsaved changes");
      expect(disabled("Save")).toBe(true);
      expect(saveComposeDraftMock).not.toHaveBeenCalled();
    });

    test("reading shows the draft and says that it is not saved", async () => {
      open("saved notes");
      fireEvent.change(await openEditor(), { target: { value: "# My draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
      const area = await reader();
      expect(area.querySelector("h1")?.textContent).toBe("My draft");
      expect(area.textContent).toContain("This is your unsaved draft");
      expect(state()).toContain("Unsaved changes");
      await openEditor("# My draft");
    });

    test("lists the contents from three headings on, and one goes to its heading", async () => {
      const scrolled = spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
      try {
        const view = open("# One\n\n## Two");
        await reader();
        expect(screen.queryByRole("navigation", { name: "Contents" }) === null).toBe(true);
        view.unmount();
        open("# One\n\n## Two\n\n## Three");
        await screen.findByRole("navigation", { name: "Contents" });
        fireEvent.click(screen.getByRole("button", { name: "Three" }));
        expect(scrolled).toHaveBeenCalledTimes(1);
        expect(document.activeElement?.textContent).toBe("Three");
        expect(document.activeElement?.tagName).toBe("H2");
      } finally {
        scrolled.mockRestore();
      }
    });

    test("the shortcut saves once, by the rules of the Save button", async () => {
      open("saved notes");
      const editor = await openEditor();
      // Nothing to save, but the browser must not offer to save the page either.
      expect(saveKeys()).toBe(false);
      expect(saveProjectNotesMock).not.toHaveBeenCalled();

      saveProjectNotesMock.mockResolvedValueOnce({
        conflict: true,
        note: { content: "Another editor", revision: 7 },
      });
      fireEvent.change(editor, { target: { value: "mine" } });
      expect(saveKeys()).toBe(false);
      await screen.findByText(/Review saved revision 7/);
      saveKeys();
      expect(saveProjectNotesMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
      saveKeys();
      saveKeys();
      await waitFor(() => expect(state()).toContain("Saved"));
      expect(saveProjectNotesMock).toHaveBeenCalledTimes(2);
      expect(saveProjectNotesMock).toHaveBeenLastCalledWith("project-1", "mine", 7);
      // The view the user saved in stays.
      expect(screen.getByRole<HTMLTextAreaElement>("textbox", EDITOR).value).toBe("mine");
    });

    test("discarding asks first and then returns to the saved notes", async () => {
      open("saved notes");
      const editor = await openEditor();
      expect(screen.queryByRole("button", { name: "Discard changes" }) === null).toBe(true);
      fireEvent.change(editor, { target: { value: "a mistake" } });
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Keep my changes" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
      expect(editor.value).toBe("a mistake");
      expect(deleteComposeDraftMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      await screen.findByRole("alertdialog");
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(editor.value).toBe("saved notes"));
      await waitFor(() => expect(deleteComposeDraftMock).toHaveBeenCalled());
      expect(saveProjectNotesMock).not.toHaveBeenCalled();
      expect(state()).not.toContain("Unsaved changes");
    });

    test("a draft cannot be discarded while a save may still fail", async () => {
      const pendingSave = deferred<Awaited<ReturnType<typeof savedNotes>>>();
      saveProjectNotesMock.mockImplementationOnce(() => pendingSave.promise);
      open("saved notes");
      const editor = await openEditor();
      fireEvent.change(editor, { target: { value: "first edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      fireEvent.change(editor, { target: { value: "first edit, continued" } });
      expect(disabled("Discard changes")).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      expect(screen.queryByRole("alertdialog") === null).toBe(true);

      await waitFor(() => expect(saveProjectNotesMock).toHaveBeenCalledTimes(1));
      await act(async () => pendingSave.reject(new Error("disk full")));
      await screen.findByText(/Save unconfirmed. Your draft is retained/);
      expect(editor.value).toBe("first edit, continued");
      expect(disabled("Discard changes")).toBe(false);
    });

    test.each(["discard", "save"])(
      "a recovery copy that stays after a %s is not called a failed save",
      async (action) => {
        mockToastError.mockClear();
        deleteComposeDraftMock.mockRejectedValue(new Error("disk full"));
        open("saved notes");
        const editor = await openEditor();
        fireEvent.change(editor, { target: { value: "my edit" } });
        if (action === "save") {
          fireEvent.click(screen.getByRole("button", { name: "Save" }));
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
          await screen.findByRole("alertdialog");
          fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
        }
        await waitFor(() =>
          expect(mockToastError).toHaveBeenCalledWith(
            "Draft could not be cleared",
            expect.objectContaining({
              id: "compose-draft-persistence:project-notes:project-1:editor",
            }),
          ),
        );
        await waitFor(() => expect(state()).not.toContain("Unsaved changes"));
        expect(editor.value).toBe(action === "save" ? "my edit" : "saved notes");
        expect(screen.queryByText(/Save unconfirmed/) === null).toBe(true);
      },
    );

    test.each(["Discard changes", "Use saved notes"])(
      "%s after an unconfirmed save shows what is saved now",
      async (choice) => {
        saveProjectNotesMock.mockRejectedValueOnce(new Error("connection lost"));
        open("saved notes");
        const editor = await openEditor();
        fireEvent.change(editor, { target: { value: "my edit" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await screen.findByText(/Save unconfirmed/);
        if (choice === "Use saved notes") {
          getProjectNotesMock.mockResolvedValue({ content: "elsewhere", revision: 6 } as never);
          fireEvent.click(screen.getByRole("button", { name: "Refresh notes" }));
          await screen.findByText(/Review saved revision 6/);
        }

        // The save, or a later one, did land since the notes were last read.
        getProjectNotesMock.mockResolvedValue({ content: "landed", revision: 7 } as never);
        fireEvent.click(screen.getByRole("button", { name: choice }));
        if (choice === "Discard changes") {
          await screen.findByRole("alertdialog");
          fireEvent.click(screen.getByRole("button", { name: choice }));
        }
        await waitFor(() => expect(editor.value).toBe("landed"));
        expect(screen.queryByText(/Save unconfirmed/) === null).toBe(true);
        await waitFor(() => expect(state()).not.toContain("Unsaved changes"));
      },
    );

    test("the discard question does not come back for a later edit", async () => {
      open("saved notes");
      const editor = await openEditor();
      fireEvent.change(editor, { target: { value: "my edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      await screen.findByRole("alertdialog");

      // A refresh brings the same text, so there is nothing left to discard.
      getProjectNotesMock.mockResolvedValue({ content: "my edit", revision: 6 } as never);
      await act(() => appCommandStore(kanbanStore).getState().loadNotes("project-1"));
      await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
      fireEvent.change(editor, { target: { value: "my edit, continued" } });
      expect(state()).toContain("Unsaved changes");
      expect(screen.queryByRole("alertdialog") === null).toBe(true);
    });

    test("the discard question does not come back with its project", async () => {
      getComposeDraftMock.mockImplementation(async (key) =>
        key === "project-notes:project-1:editor"
          ? {
              draftKey: "project-notes:project-1:editor",
              ownerType: "project",
              ownerId: "project-1",
              value: { text: "my draft", base: 5 },
              updatedAt: "2026-12-28T00:00:00.000Z",
              revision: 1,
            }
          : null,
      );
      const view = open("saved notes");
      await waitFor(() => expect(unreadyEditor().value).toBe("my draft"));
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      await screen.findByRole("alertdialog");
      view.rerender(<ProjectNotesView projectId="project-2" />);
      await waitFor(() => expect(unreadyEditor().value).toBe("saved notes"));
      view.rerender(<ProjectNotesView projectId="project-1" />);
      await waitFor(() => expect(unreadyEditor().value).toBe("my draft"));
      expect(screen.queryByRole("alertdialog") === null).toBe(true);
    });

    test("says who saved the notes, when and on which machine", async () => {
      listVersionsMock.mockImplementation(async (projectId) => ({
        projectId,
        current: { ...versions[0]!, savedBy: "coordinator", revision: 5 },
        versions,
      }));
      open("saved notes");
      const line = await screen.findByTestId("project-notes-last-saved");
      expect(line.textContent).toContain("Last saved by the coordinator on Studio");
      expect(line.querySelector("time")?.getAttribute("datetime")).toBe(versions[0]!.savedAt);
    });

    test.each([
      [
        "an older machine",
        async () => {
          throw new Error(unknownBackendCommandMessage("list_project_notes_versions"));
        },
        0,
      ],
      [
        "a failed read",
        async () => {
          throw new Error("unavailable");
        },
        1,
      ],
      [
        "an answer about other notes than those shown",
        async (projectId: string) => ({
          projectId,
          current: { ...versions[0]!, revision: 4 },
          versions: [],
        }),
        0,
      ],
    ])("leaves the last save out after %s", async (_name, answer, logged) => {
      listVersionsMock.mockImplementation(answer);
      open("private notes text");
      await reader();
      await waitFor(() => expect(listVersionsMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.allSettled(listVersionsMock.mock.results.map((result) => result.value));
      });
      expect(screen.queryByTestId("project-notes-last-saved") === null).toBe(true);
      expect(screen.queryByRole("alert") === null).toBe(true);
      expect(
        logs.records().filter((record) => record.event === "notes.history-failed"),
      ).toHaveLength(logged);
      expect(logs.lines.join("\n")).not.toContain("private notes text");
    });

    test("counts the text on screen against what agents get, and still saves it", async () => {
      open("saved notes");
      const editor = await openEditor();
      expect(screen.queryByTestId("project-notes-length") === null).toBe(true);
      fireEvent.change(editor, { target: { value: "x".repeat(LIMIT - 1024) } });
      expect((await screen.findByTestId("project-notes-length")).textContent).toBe(
        "31 KB of the 32 KB that every agent gets in full.",
      );
      fireEvent.change(editor, { target: { value: "x".repeat(LIMIT + 2048) } });
      await waitFor(() =>
        expect(screen.getByTestId("project-notes-length").textContent).toContain("2 KB too long"),
      );
      expect(screen.getByTestId("project-notes-length").textContent).toContain(
        "Coordinators and agent tabs get the first 32 KB and have to read the rest themselves",
      );
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(saveProjectNotesMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(state()).toContain("Saved"));
    });

    test("empty notes say what they are for and take the cursor", async () => {
      open("", 0);
      const editor = await screen.findByRole("textbox", EDITOR);
      await waitFor(() => expect(document.activeElement === editor).toBe(true));
      const hint = document.getElementById(editor.getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toContain("what every agent should know");
      expect(hint.querySelectorAll("li")).toHaveLength(3);
      // Never saved, so there is nobody to name and nothing to ask.
      expect(listVersionsMock).not.toHaveBeenCalled();
      fireEvent.change(editor, { target: { value: "First" } });
      expect(hint.isConnected).toBe(false);
    });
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
      // The header asks who saved the notes; the versions wait for the dialog.
      await waitFor(() => expect(listVersionsMock).toHaveBeenCalledTimes(1));
      expect(getVersionMock).not.toHaveBeenCalled();
      fireEvent.click(button);
      await screen.findByRole("dialog", { name: "Notes history" });
    };
    const shown = () => screen.findByLabelText("Notes text");

    beforeEach(() => {
      for (const each of [listVersionsMock, getVersionMock, restoreMock, dismissMock]) {
        each.mockClear();
      }
      listVersionsMock.mockImplementation(listVersions);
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
      const asked = listVersionsMock.mock.calls.length;
      listVersionsMock.mockImplementation(async (projectId) => ({
        projectId,
        current: { ...versions[0]!, revision: 6 },
        versions: [{ ...versions[0]!, id: "v-3", revision: 5 }, ...versions],
      }));
      fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
      // Asked again by the header and by the dialog, and both answers are in.
      await waitFor(() => expect(listVersionsMock).toHaveBeenCalledTimes(asked + 2));
      await act(async () => {
        await Promise.all(listVersionsMock.mock.results.map((result) => result.value));
      });
      expect(screen.getAllByRole("button", { name: /on Studio/ })).toHaveLength(4);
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
      // The dialog closed over the page leaves its controls hidden from roles.
      const editor = unreadyEditor;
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
      const editor = await openEditor();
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
