import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { useEffect, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { fileDirtyStore } from "@/stores/fileDirtyStore";
import * as realBackend from "@/lib/backend";
import * as realMonacoFileEditor from "./MonacoFileEditor";

// Plan item 2003: a file tab draws a retained buffer at once after an
// environment switch (NV-1 step 1), and opens through one placeholder with
// its read and its editor's code started together (LZ-3).

const realBackendSnapshot = { ...realBackend };
const realMonacoFileEditorSnapshot = { ...realMonacoFileEditor };

const RED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

type FileRead = { content: string; language: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Every read waits for the test to answer it. */
let pendingRead: ReturnType<typeof deferred<FileRead>> | null = null;
const events: string[] = [];
const readLocalFileMock = mock(async (_worktreePath: string, _filePath: string) => {
  events.push("read");
  pendingRead = deferred<FileRead>();
  return pendingRead.promise;
});
const writeLocalFileMock = mock(async () => undefined);
let rawMount: Promise<void> | undefined;
const readEnvironmentFileBase64Mock = mock(async () => RED_PNG);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  readLocalFile: readLocalFileMock,
  writeLocalFile: writeLocalFileMock,
  readEnvironmentFileBase64: readEnvironmentFileBase64Mock,
  getFileDraft: async () => null,
  saveFileDraft: async () => undefined,
  deleteFileDraft: async () => undefined,
}));

mock.module("./MonacoFileEditor", () => ({
  MonacoFileEditor: ({
    language,
    value,
    onChange,
    onSave,
    placeholder,
  }: {
    language: string;
    value: string;
    onChange: (value: string) => void;
    onSave: () => void;
    placeholder?: ReactNode;
  }) => {
    const [mounted, setMounted] = useState(!rawMount);
    useEffect(() => {
      void rawMount?.then(() => setMounted(true));
    }, []);
    if (!mounted) return placeholder;
    return (
      <textarea
        aria-label={`Monaco ${language}`}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.ctrlKey && event.key === "s") onSave();
        }}
      />
    );
  },
}));

const { FileViewerTab, textEditorPreloads } = await import("./FileViewerTab");
const realPreloads = { ...textEditorPreloads };

function tab(filePath = "src/notes.txt", tabId = "notes-tab") {
  return (
    <FileViewerTab
      tabId={tabId}
      environmentId="env-1"
      filePath={filePath}
      worktreePath="/repo"
      isLocalEnvironment
      isActive
    />
  );
}

async function answerRead(content: string) {
  const read = pendingRead;
  if (!read) throw new Error("no file read pending");
  pendingRead = null;
  await act(async () => {
    read.resolve({ content, language: "plaintext" });
    await Promise.resolve();
  });
}

const editor = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: /^Monaco/ });
const dirtyEntry = (tabId = "notes-tab") =>
  appCommandStore(fileDirtyStore).getState().dirtyFiles.get(tabId);

beforeEach(() => {
  events.length = 0;
  pendingRead = null;
  rawMount = undefined;
  writeLocalFileMock.mockClear();
  readLocalFileMock.mockClear();
  readEnvironmentFileBase64Mock.mockClear();
  textEditorPreloads.editor = async () => {
    events.push("editor-chunk");
  };
  textEditorPreloads.monaco = async () => {
    events.push("monaco");
  };
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
});

afterEach(() => {
  cleanup();
  Object.assign(textEditorPreloads, realPreloads);
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
});

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("./MonacoFileEditor", () => realMonacoFileEditorSnapshot);
});

describe("opening a file", () => {
  test("starts the read, the editor chunk and Monaco in the same tick", () => {
    renderInAppCommandScope(tab());
    // All three began in the mount's effects, before any of them answered.
    expect([...events].sort()).toEqual(["editor-chunk", "monaco", "read"]);
    expect(pendingRead).not.toBeNull();
  });

  test("keeps the file placeholder for cold Raw Markdown until Monaco mounts", async () => {
    const mount = deferred<void>();
    rawMount = mount.promise;
    renderInAppCommandScope(tab("notes.md"));
    expect(screen.getByTestId("tab-launch-shimmer").dataset.surface).toBe("file");
    await answerRead("Paragraph\n\n[^1]: footnote");
    await waitFor(() => expect(events).toContain("monaco"));
    expect(await screen.findByTestId("tab-launch-shimmer")).toBeTruthy();
    expect(screen.queryAllByRole("status", { name: "Loading raw editor…" })).toHaveLength(0);
    await act(async () => mount.resolve());
    expect(await screen.findByRole("textbox", { name: /^Monaco/ })).toBeTruthy();
    expect(screen.queryAllByTestId("tab-launch-shimmer")).toHaveLength(0);
  });

  test("an image requests no editor", async () => {
    renderInAppCommandScope(tab("assets/logo.png", "image-tab"));
    expect(await screen.findByRole("img", { name: "assets/logo.png" })).toBeTruthy();
    expect(events).not.toContain("editor-chunk");
    expect(events).not.toContain("monaco");
  });

  test("shows one file-shaped placeholder, with no loading text, until the editor has content", async () => {
    const seen = new Set<string>();
    const observer = new MutationObserver(() => seen.add(document.body.textContent ?? ""));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      renderInAppCommandScope(tab());
      seen.add(document.body.textContent ?? "");
      expect(screen.getByTestId("tab-launch-shimmer").dataset.surface).toBe("file");
      expect(editor()).toBeNull();
      await answerRead("hello");
      expect(editor()?.value).toBe("hello");
      expect(screen.queryByTestId("tab-launch-shimmer") === null).toBe(true);
    } finally {
      observer.disconnect();
    }
    for (const text of seen) expect(text).not.toMatch(/Loading/);
  });
});

describe("returning to a file tab (an environment switch remounts it)", () => {
  test("draws the retained buffer at once and takes a newer file from disk", async () => {
    const first = renderInAppCommandScope(tab());
    await answerRead("version 1");
    first.unmount();

    renderInAppCommandScope(tab());
    // No placeholder: the buffer is on screen while disk is read again.
    expect(screen.queryByTestId("tab-launch-shimmer") === null).toBe(true);
    expect(editor()?.value).toBe("version 1");
    expect(readLocalFileMock).toHaveBeenCalledTimes(2);

    await answerRead("version 2");
    expect(editor()?.value).toBe("version 2");
    // A new document, so an editor that read the old one at mount takes it.
    expect(dirtyEntry()).toMatchObject({
      content: "version 2",
      originalContent: "version 2",
      documentRevision: 1,
    });
    expect(screen.queryAllByRole("alert", { name: "File changed on disk" })).toHaveLength(0);
  });

  test("a delayed disk read cannot replace a save that just completed", async () => {
    const first = renderInAppCommandScope(tab());
    await answerRead("old disk");
    first.unmount();

    renderInAppCommandScope(tab());
    const input = screen.getByRole("textbox", { name: /^Monaco/ });
    fireEvent.change(input, { target: { value: "saved text" } });
    fireEvent.keyDown(input, { key: "s", ctrlKey: true });
    await waitFor(() => expect(dirtyEntry()?.originalContent).toBe("saved text"));
    expect(writeLocalFileMock).toHaveBeenCalledTimes(1);

    await answerRead("old disk");
    expect(editor()?.value).toBe("saved text");
    expect(dirtyEntry()?.originalContent).toBe("saved text");
  });

  test("revalidating Raw-only Markdown clears its warning and preserves Raw mode", async () => {
    const first = renderInAppCommandScope(tab("notes.md"));
    await answerRead("Paragraph\n\n[^1]: footnote");
    await screen.findByText("Raw mode only");
    first.unmount();

    renderInAppCommandScope(tab("notes.md"));
    await screen.findByText("Raw mode only");
    await answerRead("# Updated");
    expect(screen.queryAllByText("Raw mode only")).toHaveLength(0);
    expect(screen.getByRole("tab", { name: "Raw" }).getAttribute("aria-selected")).toBe("true");
    expect(editor()?.value).toBe("# Updated");
  });

  test("an unchanged file leaves the buffer as it was", async () => {
    const first = renderInAppCommandScope(tab());
    await answerRead("same");
    const before = dirtyEntry();
    first.unmount();

    renderInAppCommandScope(tab());
    await answerRead("same");
    expect(editor()?.value).toBe("same");
    expect(dirtyEntry()?.documentRevision).toBe(before?.documentRevision);
  });

  test("unsaved edits survive the switch and the revalidation", async () => {
    const first = renderInAppCommandScope(tab());
    await answerRead("disk 1");
    act(() => appCommandStore(fileDirtyStore).getState().setContent("notes-tab", "my edits"));
    first.unmount();

    renderInAppCommandScope(tab());
    expect(editor()?.value).toBe("my edits");
    await answerRead("disk 2");
    expect(editor()?.value).toBe("my edits");
    // The newer disk version is kept beside the edits, as a conflict.
    expect(dirtyEntry()).toMatchObject({
      content: "my edits",
      originalContent: "disk 2",
      baseContent: "disk 1",
    });
  });

  test("a failed revalidation of a clean buffer is reported", async () => {
    const first = renderInAppCommandScope(tab());
    await answerRead("kept");
    first.unmount();

    renderInAppCommandScope(tab());
    expect(editor()?.value).toBe("kept");
    const read = pendingRead!;
    await act(async () => {
      read.reject(new Error("file vanished"));
      await Promise.resolve();
    });
    expect(await screen.findByText("Failed to load file")).toBeTruthy();
    expect(screen.getByText("file vanished")).toBeTruthy();
  });
});
