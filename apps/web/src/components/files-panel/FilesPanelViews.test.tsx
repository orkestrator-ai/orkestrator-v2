import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useEffect } from "react";
import { TerminalProvider, useTerminalContext } from "@/contexts";
import { filesPanelStore } from "@/stores";
import type { FileNode, GitFileChange } from "@/lib/backend";
import * as backend from "@/lib/backend";
import { restoreMatchMedia, setMobileViewport } from "../../../../../tests/mocks/match-media";
import { AllFilesView } from "./AllFilesView";
import * as fileSelection from "./file-selection";
import { ChangedFileItem } from "./ChangedFileItem";
import { ChangesView } from "./ChangesView";
import { CreateFolderDialog } from "./CreateFolderDialog";
import { FileTreeList } from "./FileTreeList";
import { FileTreeNode } from "./FileTreeNode";
import { fileNameStemLength, RenameFileDialog } from "./RenameFileDialog";
import { FilesPanelHeader } from "./FilesPanelHeader";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { mockToastError, mockToastSuccess } from "../../../../../tests/mocks/sonner";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { appCommandStore } from "@/test/app-command-store";

const createFileTab = mock(() => undefined);

function RegisterFileTab() {
  const { setCreateFileTab } = useTerminalContext();
  useEffect(() => {
    setCreateFileTab(createFileTab);
    return () => setCreateFileTab(null);
  }, [setCreateFileTab]);
  return null;
}

function renderWithTerminal(children: React.ReactNode) {
  return renderInAppCommandScope(
    <TerminalProvider>
      <RegisterFileTab />
      {children}
    </TerminalProvider>,
  );
}

const change: GitFileChange = {
  path: "src/App.tsx",
  filename: "App.tsx",
  directory: "src",
  status: "M",
  additions: 2,
  deletions: 1,
};

const fileTree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [
      {
        name: "App.tsx",
        path: "src/App.tsx",
        isDirectory: false,
      },
    ],
  },
  {
    name: "archive",
    path: "archive",
    isDirectory: true,
    children: [],
  },
];

const multiFileTree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [
      { name: "App.tsx", path: "src/App.tsx", isDirectory: false },
      { name: "main.ts", path: "src/main.ts", isDirectory: false },
      { name: "utils.ts", path: "src/utils.ts", isDirectory: false },
    ],
  },
  {
    name: "archive",
    path: "archive",
    isDirectory: true,
    children: [],
  },
  { name: "README.md", path: "README.md", isDirectory: false },
];

function createDataTransfer(files: File[] = [], items: DataTransferItem[] = []): DataTransfer {
  const values = new Map<string, string>();
  const nativeTypes = files.length > 0 || items.length > 0 ? ["Files"] : [];
  return {
    dropEffect: "none",
    effectAllowed: "uninitialized",
    files: files as unknown as FileList,
    items: items as unknown as DataTransferItemList,
    types: [...nativeTypes],
    clearData: (type?: string) => {
      if (type) values.delete(type);
      else values.clear();
    },
    getData: (type: string) => values.get(type) ?? "",
    setData(type: string, value: string) {
      values.set(type, value);
      (this.types as string[]).splice(0, this.types.length, ...nativeTypes, ...values.keys());
    },
    setDragImage: () => undefined,
  } as DataTransfer;
}

function fireDrag(target: Element, type: string, dataTransfer: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  fireEvent(target, event);
  return event;
}

describe("files panel views", () => {
  beforeEach(() => {
    createFileTab.mockClear();
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => undefined);
    mockToastError.mockClear();
    mockToastSuccess.mockClear();
    setMobileViewport(false);
    setFilesPanelTestState({
      isOpen: true,
      activeTab: "changes",
      expandedFolders: [],
      changes: [],
      isLoadingChanges: false,
      fileTree: [],
      isLoadingTree: false,
      targetBranch: "main",
    });
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia();
  });

  test("AllFilesView covers loading, empty, and opening a file", async () => {
    appCommandStore(filesPanelStore).setState({ isLoadingTree: true });
    const view = renderWithTerminal(<AllFilesView />);
    expect(screen.getByText("Loading files...")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ isLoadingTree: false, fileTree: [] }));
    expect(screen.getByText("No files found")).toBeTruthy();

    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree,
        expandedFolders: ["src"],
        changes: [change],
      }),
    );
    await waitFor(() => expect(screen.getByText("App.tsx")).toBeTruthy());
    const fileButton = screen.getByRole("button", { name: "App.tsx" });
    expect(fileButton.getAttribute("draggable")).toBe("false");
    fireEvent.click(fileButton);
    expect(createFileTab).toHaveBeenCalledWith("src/App.tsx");
    view.unmount();
  });

  test("ChangesView covers loading, empty, and diff opening on mobile", async () => {
    setMobileViewport(true);
    appCommandStore(filesPanelStore).setState({ isLoadingChanges: true });
    renderWithTerminal(<ChangesView />);
    expect(screen.getByText("Loading changes...")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ isLoadingChanges: false, changes: [] }));
    expect(screen.getByText("No changes")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ changes: [change] }));
    await waitFor(() => expect(screen.getByTitle("src/App.tsx")).toBeTruthy());
    fireEvent.click(screen.getByTitle("src/App.tsx"));
    expect(createFileTab).toHaveBeenCalledWith("src/App.tsx", {
      isDiff: true,
      gitStatus: "M",
    });
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  });

  test("without environment panes, file clicks fall back to the project-root opener", async () => {
    const onOpenFile = mock((_path: string, _options?: unknown) => undefined);
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      fileTree,
      expandedFolders: ["src"],
      changes: [change],
    });
    // No RegisterFileTab: the project board has no editor panes of its own.
    const allFiles = renderInAppCommandScope(
      <TerminalProvider>
        <AllFilesView onOpenFile={onOpenFile} />
      </TerminalProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx");
    allFiles.unmount();

    renderInAppCommandScope(
      <TerminalProvider>
        <ChangesView onOpenFile={onOpenFile} />
      </TerminalProvider>,
    );
    fireEvent.click(await screen.findByTitle("src/App.tsx"));
    expect(onOpenFile).toHaveBeenLastCalledWith("src/App.tsx", { isDiff: true, gitStatus: "M" });
    expect(createFileTab).not.toHaveBeenCalled();
  });

  test("environment panes take precedence over the project-root opener", async () => {
    const onOpenFile = mock((_path: string, _options?: unknown) => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onOpenFile={onOpenFile} />);
    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    expect(createFileTab).toHaveBeenCalledWith("src/App.tsx");
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  test("ChangedFileItem copies a workspace-relative path for deleted files", async () => {
    renderInAppCommandScope(<ChangedFileItem change={{ ...change, status: "D" }} />);

    fireEvent.contextMenu(screen.getByTitle("src/App.tsx"));
    fireEvent.click(await screen.findByText("Copy path"));

    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith("src/App.tsx"));
    expect(mockToastSuccess).toHaveBeenCalledWith("Path copied to clipboard", {
      description: "src/App.tsx",
    });
  });

  test("ChangedFileItem reports clipboard write failures", async () => {
    const writeError = new Error("Clipboard unavailable");
    const logs = captureLogs();
    mockWriteText.mockImplementation(async () => {
      throw writeError;
    });

    try {
      renderInAppCommandScope(<ChangedFileItem change={change} />);

      fireEvent.contextMenu(screen.getByTitle("src/App.tsx"));
      fireEvent.click(await screen.findByText("Copy path"));

      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Failed to copy path"));
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.files",
          event: "path.copy-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: writeError.message }),
          }),
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("src/App.tsx");
    } finally {
      logs.restore();
    }
  });

  test("FileTreeNode exposes Copy path without optional action callbacks", async () => {
    renderInAppCommandScope(
      <FileTreeNode item={fileTree[0]!.children![0]!} depth={1} isExpanded={false} />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(await screen.findByText("Copy path"));

    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith("src/App.tsx"));
    expect(mockToastSuccess).toHaveBeenCalledWith("Path copied to clipboard", {
      description: "src/App.tsx",
    });
  });

  test("FileTreeList expands folders and exposes changed-file actions", async () => {
    const onReveal = mock(() => undefined);
    const onRevert = mock(() => undefined);
    const onDelete = mock(() => undefined);
    renderInAppCommandScope(
      <FileTreeList
        nodes={[fileTree[0]!]}
        changedPaths={new Set(["src/App.tsx"])}
        onReveal={onReveal}
        onRevert={onRevert}
        onDelete={onDelete}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "src" }));
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toContain("src");
    const fileButton = await screen.findByRole("button", { name: "App.tsx" });
    fireEvent.contextMenu(fileButton);
    fireEvent.click(await screen.findByText("Copy path"));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith("src/App.tsx"));
    fireEvent.contextMenu(fileButton);
    fireEvent.click(await screen.findByText("Reveal in file manager"));
    expect(onReveal).toHaveBeenCalledWith("src/App.tsx");
    fireEvent.contextMenu(fileButton);
    const revert = await screen.findByText("Revert");
    fireEvent.click(revert);
    expect(onRevert).toHaveBeenCalledWith("src/App.tsx");
    fireEvent.contextMenu(fileButton);
    fireEvent.click(await screen.findByText("Delete file"));
    expect(onDelete).toHaveBeenCalledWith(["src/App.tsx"]);
  });

  test("FileTreeList shows incomplete contents after expansion and remount, but not for empty folders", async () => {
    const incomplete: FileNode = {
      name: "build",
      path: "build",
      isDirectory: true,
      children: [],
      truncated: true,
    };
    const view = renderInAppCommandScope(<FileTreeList nodes={[incomplete]} />);
    expect(screen.queryByText("Some folder contents are not shown.") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "build" }));
    expect(await screen.findByText("Some folder contents are not shown.")).toBeTruthy();
    view.unmount();
    const remounted = renderInAppCommandScope(<FileTreeList nodes={[incomplete]} />);
    expect(await screen.findByText("Some folder contents are not shown.")).toBeTruthy();
    remounted.rerender(<FileTreeList nodes={[{ ...incomplete, truncated: undefined }]} />);
    expect(screen.queryByText("Some folder contents are not shown.") === null).toBe(true);
  });

  test("FileTreeList shows loading and failure with a keyboard-accessible retry", async () => {
    const incomplete: FileNode = {
      name: "build",
      path: "build",
      isDirectory: true,
      children: [],
      truncated: true,
    };
    appCommandStore(filesPanelStore).setState({
      expandedFolders: ["build"],
      loadingFolders: ["build"],
      failedFolders: [],
    });
    renderInAppCommandScope(<FileTreeList nodes={[incomplete]} />);
    expect(await screen.findByText("Loading folder…")).toBeTruthy();
    act(() =>
      appCommandStore(filesPanelStore).setState({ loadingFolders: [], failedFolders: ["build"] }),
    );
    expect((await screen.findByRole("status")).textContent).toBe("Could not load folder.");
    expect(screen.queryByText("Some folder contents are not shown.") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry loading build" }));
    expect(appCommandStore(filesPanelStore).getState().failedFolders).toEqual([]);
  });

  test("expanding one folder re-renders only the affected nodes", () => {
    // Every row calls `pathsForFileAction` once per render, so its calls name
    // the rows that rendered.
    const rendered = spyOn(fileSelection, "pathsForFileAction");
    try {
      appCommandStore(filesPanelStore).setState({
        expandedFolders: [],
        fileTree: [
          {
            name: "a",
            path: "a",
            isDirectory: true,
            children: [{ name: "x.ts", path: "a/x.ts", isDirectory: false }],
          },
          { name: "b", path: "b", isDirectory: true, children: [] },
          { name: "c.ts", path: "c.ts", isDirectory: false },
        ],
      });
      renderWithTerminal(
        <AllFilesView onDelete={() => undefined} onRename={async (path) => path} />,
      );
      expect(rendered.mock.calls.map(([path]) => path)).toEqual(["a", "b", "c.ts"]);
      rendered.mockClear();

      act(() => appCommandStore(filesPanelStore).getState().setFolderExpanded("a", true));

      // The expanded folder and its newly shown child; not "b" or "c.ts".
      expect(rendered.mock.calls.map(([path]) => path)).toEqual(["a", "a/x.ts"]);
    } finally {
      rendered.mockRestore();
    }
  });

  test("AllFilesView renders loaded subtree children in the merged tree", async () => {
    appCommandStore(filesPanelStore).setState({
      expandedFolders: ["build"],
      loadingFolders: [],
      failedFolders: [],
      fileTree: [
        { name: "build", path: "build", isDirectory: true, children: [], truncated: true },
      ],
      fileSubtrees: {
        build: {
          children: [{ name: "fresh.txt", path: "build/fresh.txt", isDirectory: false }],
          truncated: false,
        },
      },
    });
    renderWithTerminal(<AllFilesView onDelete={() => undefined} />);
    expect(await screen.findByRole("button", { name: "fresh.txt" })).toBeTruthy();
    expect(screen.queryByText("Some folder contents are not shown.") === null).toBe(true);
  });

  test("FileTreeNode drags a file onto a destination folder", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onMove={onMove} onDelete={() => undefined} />);

    const fileButton = await screen.findByRole("button", { name: "App.tsx" });
    const destination = screen.getByRole("button", { name: "archive" });
    const dataTransfer = createDataTransfer();

    expect(fileButton.getAttribute("draggable")).toBe("true");
    fireDrag(fileButton, "dragstart", dataTransfer);
    expect(dataTransfer.effectAllowed).toBe("move");
    fireDrag(destination, "dragover", dataTransfer);
    expect(destination.className).toContain("ring-primary/60");
    fireDrag(destination, "drop", dataTransfer);

    expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], "archive");
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toContain("archive");
  });

  test("offers an explicit Move to dialog for keyboard and touch users", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onMove={onMove} />);

    fireEvent.click(await screen.findByRole("button", { name: "Move App.tsx to another folder" }));
    expect(await screen.findByRole("dialog", { name: "Move file" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "archive" }));
    expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], "archive");

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(await screen.findByText("Move to…"));
    expect(screen.getByRole("option", { name: "src" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("option", { name: "Workspace root" }));
    expect(onMove).toHaveBeenLastCalledWith(["src/App.tsx"], ".");
  });

  test("the Move to list reads the whole tree when it opens, not before", async () => {
    // The panel's tree carries only its expanded folders (plan item 2005).
    const panelTree: FileNode[] = [
      fileTree[0]!,
      { name: "archive", path: "archive", isDirectory: true, children: [], truncated: true },
    ];
    const wholeTree: FileNode[] = [
      fileTree[0]!,
      {
        name: "archive",
        path: "archive",
        isDirectory: true,
        children: [{ name: "2025", path: "archive/2025", isDirectory: true, children: [] }],
      },
    ];
    const read = spyOn(backend, "getLocalFileTree").mockImplementation(async () => wholeTree);
    try {
      const onMove = mock(() => undefined);
      appCommandStore(filesPanelStore).setState({
        fileTree: panelTree,
        expandedFolders: ["src"],
      });
      renderWithTerminal(<AllFilesView onMove={onMove} workspace={{ worktreePath: "/w" }} />);
      await screen.findByRole("button", { name: "App.tsx" });
      expect(read).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Move App.tsx to another folder" }));
      fireEvent.click(await screen.findByRole("option", { name: "archive/2025" }));
      expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], "archive/2025");
      expect(read.mock.calls).toEqual([["/w"]]);
    } finally {
      read.mockRestore();
    }
  });

  test("moves nested files to the root and suppresses same-parent drops", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onMove={onMove} />);
    const fileButton = await screen.findByRole("button", { name: "App.tsx" });
    const sourceFolder = screen.getByRole("button", { name: "src" });
    const rootTarget = screen.getByLabelText("Workspace root drop target");

    const sameParentTransfer = createDataTransfer();
    fireDrag(fileButton, "dragstart", sameParentTransfer);
    fireDrag(sourceFolder, "drop", sameParentTransfer);
    expect(onMove).not.toHaveBeenCalled();

    const rootTransfer = createDataTransfer();
    fireDrag(fileButton, "dragstart", rootTransfer);
    fireDrag(rootTarget, "dragover", rootTransfer);
    expect(rootTarget.className).toContain("ring-primary/60");
    fireDrag(rootTarget, "drop", rootTransfer);
    expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], ".");
  });

  test("copies files dragged from the operating system into folders and the workspace root", () => {
    const onCopyFiles = mock(() => undefined);
    const first = new File(["hello"], "notes.txt", { type: "text/plain" });
    const second = new File([new Uint8Array([0, 1, 255])], "image.bin");
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCopyFiles={onCopyFiles} />);

    const destination = screen.getByRole("button", { name: "archive" });
    const folderTransfer = createDataTransfer([first, second]);
    fireDrag(destination, "dragover", folderTransfer);
    expect(folderTransfer.dropEffect).toBe("copy");
    expect(destination.className).toContain("ring-primary/60");
    fireDrag(destination, "drop", folderTransfer);
    expect(onCopyFiles).toHaveBeenCalledWith({ files: [first, second], folders: [] }, "archive");
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toContain("archive");

    const rootTransfer = createDataTransfer([first]);
    const rootTarget = screen.getByLabelText("Workspace root drop target");
    fireDrag(rootTarget, "dragover", rootTransfer);
    expect(rootTransfer.dropEffect).toBe("copy");
    fireDrag(rootTarget, "drop", rootTransfer);
    expect(onCopyFiles).toHaveBeenLastCalledWith({ files: [first], folders: [] }, ".");
  });

  test("copies files into the empty workspace drop target", () => {
    const onCopyFiles = mock(() => undefined);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    appCommandStore(filesPanelStore).setState({ fileTree: [], isLoadingTree: false });
    renderWithTerminal(<AllFilesView onCopyFiles={onCopyFiles} />);

    const target = screen.getByLabelText("Workspace root drop target");
    const dataTransfer = createDataTransfer([file]);
    fireDrag(target, "dragenter", dataTransfer);
    fireDrag(target, "dragover", dataTransfer);
    expect(dataTransfer.dropEffect).toBe("copy");
    expect(target.className).toContain("ring-primary/60");
    fireDrag(target, "drop", dataTransfer);

    expect(onCopyFiles).toHaveBeenCalledWith({ files: [file], folders: [] }, ".");
    expect(target.className).not.toContain("ring-primary/60");
  });

  test("passes dropped folders on as directory entries beside the regular files", () => {
    const onCopyFiles = mock(() => undefined);
    const file = new File(["hello"], "notes.txt");
    const folder = new File([], "photos");
    const folderEntry = {
      name: "photos",
      isFile: false,
      isDirectory: true,
      createReader: () => ({ readEntries: (success: (entries: unknown[]) => void) => success([]) }),
    };
    const fileItem = {
      kind: "file",
      type: "text/plain",
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ name: "notes.txt", isFile: true, isDirectory: false }),
    } as unknown as DataTransferItem;
    const folderItem = {
      kind: "file",
      type: "",
      getAsFile: () => folder,
      webkitGetAsEntry: () => folderEntry,
    } as unknown as DataTransferItem;
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCopyFiles={onCopyFiles} />);

    const event = fireDrag(
      screen.getByRole("button", { name: "archive" }),
      "drop",
      createDataTransfer([file, folder], [fileItem, folderItem]),
    );

    expect(event.defaultPrevented).toBe(true);
    expect(onCopyFiles).toHaveBeenCalledWith({ files: [file], folders: [folderEntry] }, "archive");
    expect(mockToastError).not.toHaveBeenCalled();

    // A drop of nothing but a folder reaches the workspace root too.
    const rootEvent = fireDrag(
      screen.getByLabelText("Workspace root drop target"),
      "drop",
      createDataTransfer([folder], [folderItem]),
    );
    expect(rootEvent.defaultPrevented).toBe(true);
    expect(onCopyFiles).toHaveBeenLastCalledWith({ files: [], folders: [folderEntry] }, ".");
  });

  test("prioritizes workspace drags and leaves empty external drags to the browser", () => {
    const onMove = mock(() => undefined);
    const onCopyFiles = mock(() => undefined);
    const file = new File(["hello"], "notes.txt");
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onMove={onMove} onCopyFiles={onCopyFiles} />);
    const destination = screen.getByRole("button", { name: "archive" });

    const mixedTransfer = createDataTransfer([file]);
    mixedTransfer.setData("application/x-orkestrator-workspace-file", "src/App.tsx");
    fireDrag(destination, "drop", mixedTransfer);
    expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], "archive");
    expect(onCopyFiles).not.toHaveBeenCalled();

    const emptyExternalTransfer = createDataTransfer();
    (emptyExternalTransfer.types as string[]).push("Files");
    const emptyEvent = fireDrag(destination, "drop", emptyExternalTransfer);
    expect(emptyEvent.defaultPrevented).toBe(false);
    expect(onCopyFiles).not.toHaveBeenCalled();
  });

  test("ignores foreign drags, clears hover state, and disables moves while pending", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    const view = renderWithTerminal(<AllFilesView onMove={onMove} />);
    const destination = screen.getByRole("button", { name: "archive" });
    const foreignTransfer = createDataTransfer();
    foreignTransfer.setData("text/plain", "src/App.tsx");
    fireDrag(destination, "dragover", foreignTransfer);
    expect(destination.className).not.toContain("ring-primary/60");
    fireDrag(destination, "drop", foreignTransfer);
    expect(onMove).not.toHaveBeenCalled();

    const emptyWorkspaceTransfer = createDataTransfer();
    emptyWorkspaceTransfer.setData("application/x-orkestrator-workspace-file", "");
    fireDrag(destination, "drop", emptyWorkspaceTransfer);
    expect(onMove).not.toHaveBeenCalled();

    const workspaceTransfer = createDataTransfer();
    workspaceTransfer.setData("application/x-orkestrator-workspace-file", "src/App.tsx");
    fireDrag(destination, "dragover", workspaceTransfer);
    expect(destination.className).toContain("ring-primary/60");
    fireDrag(destination, "dragleave", workspaceTransfer);
    expect(destination.className).not.toContain("ring-primary/60");

    view.rerender(
      <TerminalProvider>
        <RegisterFileTab />
        <AllFilesView onMove={onMove} movePending />
      </TerminalProvider>,
    );
    expect(screen.getByRole("button", { name: "App.tsx" }).getAttribute("draggable")).toBe("false");
    expect(
      screen
        .getByRole("button", { name: "Move App.tsx to another folder" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireDrag(screen.getByRole("button", { name: "archive" }), "drop", workspaceTransfer);
    expect(onMove).not.toHaveBeenCalled();
  });

  test("creates a folder from a folder, file, or empty workspace location", async () => {
    const onCreateFolder = mock(async (parentDirectory: string, folderName: string) =>
      parentDirectory === "." ? folderName : `${parentDirectory}/${folderName}`,
    );
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCreateFolder={onCreateFolder} />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    fireEvent.click(await screen.findByText("New folder"));
    expect(await screen.findByRole("dialog", { name: "New folder" })).toBeTruthy();
    expect(screen.queryByText(/workspace root/) === null).toBe(true);
    expect(screen.getByText(/Create a folder in/).textContent).toContain("src");

    const nameInput = screen.getByLabelText("Folder name") as HTMLInputElement;
    expect(nameInput.value).toBe("New Folder");
    fireEvent.change(nameInput, { target: { value: "hooks" } });
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));

    // The callback starts the mutation. Only dismissal marks the end of the
    // interaction and makes it safe to open another context menu.
    const waitForDismissal = () =>
      waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "New folder" }) === null).toBe(true),
      );
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith("src", "hooks"));
    await waitForDismissal();
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toContain("src");

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    const fileMenuItems = await screen.findAllByText("New folder");
    fireEvent.click(fileMenuItems.at(-1)!);
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "legacy" } });
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith("src", "legacy"));
    await waitForDismissal();

    fireEvent.contextMenu(screen.getByLabelText("Workspace empty space"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(onCreateFolder).toHaveBeenLastCalledWith(".", "New Folder"));
    await waitForDismissal();
  });

  test("opens only the leaf context menu for a nested file", async () => {
    const onCreateFolder = mock(async () => "src/hooks");
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCreateFolder={onCreateFolder} />);

    const fileButton = await screen.findByRole("button", { name: "App.tsx" });
    const srcButton = screen.getByRole("button", { name: "src" });
    expect(srcButton.contains(fileButton)).toBe(false);
    expect(screen.getByLabelText("Workspace empty space").contains(fileButton)).toBe(false);

    fireEvent.pointerDown(fileButton, { pointerType: "touch", pointerId: 1, button: 0 });
    fireEvent.contextMenu(fileButton);
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getAllByText("New folder")).toHaveLength(1);
  });

  test("deletes a folder from its context menu", async () => {
    const onDelete = mock((_paths: string[]) => undefined);
    const onDeleteFolder = mock((_path: string) => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onDelete={onDelete} onDeleteFolder={onDeleteFolder} />);

    // A folder menu exists even without folder creation, and offers only folder deletion.
    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("New folder") === null).toBe(true);
    expect(screen.queryByText("Delete file") === null).toBe(true);
    fireEvent.click(screen.getByText("Delete folder"));
    expect(onDeleteFolder).toHaveBeenCalledWith("src");
    expect(onDelete).not.toHaveBeenCalled();

    // Files keep their own delete action and never offer folder deletion.
    fireEvent.contextMenu(await screen.findByRole("button", { name: "App.tsx" }));
    expect(await screen.findByText("Delete file")).toBeTruthy();
    expect(screen.queryByText("Delete folder") === null).toBe(true);
  });

  test("keeps Delete folder disabled while a mutation is pending", async () => {
    const onDeleteFolder = mock((_path: string) => undefined);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: [] });
    renderWithTerminal(<AllFilesView onDeleteFolder={onDeleteFolder} movePending />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "archive" }));
    const item = await screen.findByText("Delete folder");
    expect(item.closest("[data-disabled]") !== null || item.hasAttribute("data-disabled")).toBe(
      true,
    );
  });

  test("keeps New folder disabled while a mutation is pending", async () => {
    const onCreateFolder = mock(async () => "src/hooks");
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCreateFolder={onCreateFolder} movePending />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    const item = await screen.findByText("New folder");
    expect(item.closest("[data-disabled]") !== null || item.hasAttribute("data-disabled")).toBe(
      true,
    );
  });

  test("creates a folder at the workspace root from empty space in a populated tree", async () => {
    const onCreateFolder = mock(async (_parent: string, folderName: string) => folderName);
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onCreateFolder={onCreateFolder} />);

    fireEvent.contextMenu(screen.getByLabelText("Workspace empty space"));
    fireEvent.click(await screen.findByText("New folder"));
    expect(await screen.findByRole("dialog", { name: "New folder" })).toBeTruthy();
    expect(screen.getByText(/workspace root/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith(".", "notes"));
    expect(screen.queryByRole("dialog", { name: "New folder" }) === null).toBe(true);
  });

  test("creates a folder at the workspace root from empty space", async () => {
    const onCreateFolder = mock(async (_parent: string, folderName: string) => folderName);
    appCommandStore(filesPanelStore).setState({ fileTree: [], isLoadingTree: false });
    renderWithTerminal(<AllFilesView onCreateFolder={onCreateFolder} />);

    fireEvent.contextMenu(screen.getByText("No files found"));
    fireEvent.click(await screen.findByText("New folder"));
    expect(await screen.findByRole("dialog", { name: "New folder" })).toBeTruthy();
    expect(screen.getByText(/workspace root/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "docs" } });
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith(".", "docs"));
  });

  test("CreateFolderDialog keeps the dialog open when creation fails", async () => {
    const onCreate = mock(async () => {
      throw new Error("already exists");
    });
    renderInAppCommandScope(
      <CreateFolderDialog
        parentDirectory="src"
        isPending={false}
        onCancel={() => undefined}
        onCreate={onCreate}
      />,
    );

    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "hooks" } });
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(screen.getByText("already exists")).toBeTruthy());
    expect(screen.getByRole("dialog", { name: "New folder" })).toBeTruthy();
  });

  test("CreateFolderDialog ignores dismissals while creation is pending", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onCreate = mock(async () => pending);
    const onCancel = mock(() => undefined);
    renderInAppCommandScope(
      <CreateFolderDialog
        parentDirectory="src"
        isPending
        onCancel={onCancel}
        onCreate={onCreate}
      />,
    );

    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Creating…" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "New folder" }), { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    release();
  });

  test("renames a file from its context menu", async () => {
    const onRename = mock(async (path: string, newName: string) =>
      path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/${newName}` : newName,
    );
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onRename={onRename} />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(await screen.findByText("Rename…"));
    expect(await screen.findByRole("dialog", { name: "Rename file" })).toBeTruthy();
    const nameInput = screen.getByLabelText("File name") as HTMLInputElement;
    expect(nameInput.value).toBe("App.tsx");
    expect(screen.getByRole("button", { name: "Rename" }).hasAttribute("disabled")).toBe(true);

    fireEvent.change(nameInput, { target: { value: "  Main.tsx " } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(onRename).toHaveBeenCalledWith("src/App.tsx", "Main.tsx", { target: "file" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename file" }) === null).toBe(true),
    );
  });

  test("preserves rename selection and range anchor when the tree refreshes before completion", async () => {
    let resolveRename: (path: string) => void = () => {};
    const onRename = mock(
      () =>
        new Promise<string>((resolve) => {
          resolveRename = resolve;
        }),
    );
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onRename={onRename} />);
    fireEvent.click(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(await screen.findByText("Rename…"));
    fireEvent.change(screen.getByLabelText("File name"), { target: { value: "Main.tsx" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(onRename).toHaveBeenCalledWith("src/App.tsx", "Main.tsx", { target: "file" }),
    );

    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree: multiFileTree.map((node) =>
          node.path === "src"
            ? {
                ...node,
                children: node.children?.map((child) =>
                  child.path === "src/App.tsx"
                    ? { ...child, name: "Main.tsx", path: "src/Main.tsx" }
                    : child,
                ),
              }
            : node,
        ),
      }),
    );
    expect(screen.getByText("Main.tsx").closest("button")?.getAttribute("aria-pressed")).toBe(
      "false",
    );
    await act(async () => resolveRename("src/Main.tsx"));
    expect(screen.getByRole("button", { name: "Main.tsx" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    createFileTab.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "utils.ts" }), { shiftKey: true });
    expect(createFileTab).not.toHaveBeenCalled();
    for (const name of ["Main.tsx", "main.ts", "utils.ts"]) {
      expect(screen.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
    }
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  test("offers Rename for files and folders only when renaming is available", async () => {
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    const { unmount } = renderWithTerminal(
      <AllFilesView onRename={mock(async () => "x")} onCreateFolder={mock(async () => "x")} />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    expect(await screen.findByText("Rename…")).toBeTruthy();
    unmount();

    const { unmount: unmountWithoutRename } = renderWithTerminal(<AllFilesView />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("Rename…") === null).toBe(true);
    unmountWithoutRename();

    renderWithTerminal(<AllFilesView onCreateFolder={mock(async () => "x")} />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("Rename…") === null).toBe(true);
  });

  test("renames a folder from its context menu and carries its selected files", async () => {
    const onRename = mock(async (_path: string, newName: string) => newName);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onRename={onRename} />);
    fireEvent.click(screen.getByRole("button", { name: "main.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });

    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    fireEvent.click(await screen.findByText("Rename…"));
    expect(await screen.findByRole("dialog", { name: "Rename folder" })).toBeTruthy();
    const nameInput = screen.getByLabelText("Folder name") as HTMLInputElement;
    expect(nameInput.value).toBe("src");

    fireEvent.change(nameInput, { target: { value: "lib" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("src", "lib", { target: "folder" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename folder" }) === null).toBe(true),
    );

    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree: multiFileTree.map((node) =>
          node.path === "src"
            ? {
                ...node,
                name: "lib",
                path: "lib",
                children: node.children?.map((child) => ({
                  ...child,
                  path: `lib/${child.name}`,
                })),
              }
            : node,
        ),
        expandedFolders: ["lib"],
      }),
    );
    expect(screen.getByRole("button", { name: "main.ts" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "App.tsx" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  test("keeps a renamed selection and range anchor across nested lazy reads", async () => {
    const store = appCommandStore(filesPanelStore);
    const nestedFiles = [
      { name: "a.ts", path: "src/deep/a.ts", isDirectory: false },
      { name: "b.ts", path: "src/deep/b.ts", isDirectory: false },
    ];
    const child = { name: "deep", path: "src/deep", isDirectory: true, truncated: true };
    store.setState({
      fileTree: [{ name: "src", path: "src", isDirectory: true, truncated: true }],
      expandedFolders: ["src", "src/deep"],
      fileSubtrees: {
        src: { children: [child], truncated: false },
        "src/deep": { children: nestedFiles, truncated: false },
      },
    });
    const onRename = mock(async () => {
      store.setState({
        fileTree: [{ name: "lib", path: "lib", isDirectory: true, truncated: true }],
        expandedFolders: ["lib", "lib/deep"],
        fileSubtrees: {},
      });
      return "lib";
    });

    renderWithTerminal(<AllFilesView onRename={onRename} />);
    fireEvent.click(screen.getByRole("button", { name: "a.ts" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
    fireEvent.click(await screen.findByText("Rename…"));
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "lib" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename folder" }) === null).toBe(true),
    );

    const lib = { children: [{ ...child, path: "lib/deep" }], truncated: false };
    act(() => store.setState({ fileSubtrees: { lib } }));
    expect(screen.getByRole("button", { name: "deep" })).toBeTruthy();
    act(() =>
      store.setState({
        fileSubtrees: {
          lib,
          "lib/deep": {
            children: nestedFiles.map((file) => ({ ...file, path: `lib/deep/${file.name}` })),
            truncated: false,
          },
        },
      }),
    );
    expect(screen.getByRole("button", { name: "a.ts" }).getAttribute("aria-pressed")).toBe("true");

    createFileTab.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "b.ts" }), { shiftKey: true });
    expect(createFileTab).not.toHaveBeenCalled();
    for (const name of ["a.ts", "b.ts"]) {
      expect(screen.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
    }
  });

  test("keeps Rename disabled while a mutation is pending", async () => {
    appCommandStore(filesPanelStore).setState({ fileTree, expandedFolders: ["src"] });
    renderWithTerminal(<AllFilesView onRename={mock(async () => "x")} movePending />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    const item = await screen.findByText("Rename…");
    expect(item.closest("[data-disabled]") !== null || item.hasAttribute("data-disabled")).toBe(
      true,
    );
  });

  test("RenameFileDialog keeps the dialog open and shows the error when renaming fails", async () => {
    const onRename = mock(async () => {
      throw new Error("A file already exists at src/Main.tsx");
    });
    renderInAppCommandScope(
      <RenameFileDialog
        filePath="src/App.tsx"
        isPending={false}
        onCancel={() => undefined}
        onRename={onRename}
      />,
    );

    fireEvent.change(screen.getByLabelText("File name"), { target: { value: "Main.tsx" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(screen.getByText("A file already exists at src/Main.tsx")).toBeTruthy(),
    );
    expect(screen.getByRole("dialog", { name: "Rename file" })).toBeTruthy();
  });

  test("RenameFileDialog rejects path separators without calling rename", async () => {
    const onRename = mock(async () => undefined);
    renderInAppCommandScope(
      <RenameFileDialog
        filePath="src/App.tsx"
        isPending={false}
        onCancel={() => undefined}
        onRename={onRename}
      />,
    );

    fireEvent.change(screen.getByLabelText("File name"), { target: { value: "../App.tsx" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByText("File names cannot contain / or \\")).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();
  });

  test("RenameFileDialog uses folder wording and rejects separators in folder names", async () => {
    const onRename = mock(async () => undefined);
    renderInAppCommandScope(
      <RenameFileDialog
        filePath="src/components.v2"
        isFolder
        isPending={false}
        onCancel={() => undefined}
        onRename={onRename}
      />,
    );

    expect(screen.getByRole("dialog", { name: "Rename folder" })).toBeTruthy();
    const nameInput = screen.getByLabelText("Folder name") as HTMLInputElement;
    expect(nameInput.value).toBe("components.v2");
    fireEvent.change(nameInput, { target: { value: "a/b" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByText("Folder names cannot contain / or \\")).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();
  });

  test("RenameFileDialog validates the folder limit in UTF-8 bytes", async () => {
    const onRename = mock(async () => undefined);
    renderInAppCommandScope(
      <RenameFileDialog
        filePath="src/docs"
        isFolder
        isPending={false}
        onCancel={() => undefined}
        onRename={onRename}
      />,
    );
    const input = screen.getByLabelText("Folder name");
    fireEvent.change(input, { target: { value: "é".repeat(128) } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByText("Folder names cannot exceed 255 bytes")).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();

    const allowedName = "é".repeat(127) + "z";
    fireEvent.change(input, { target: { value: allowedName } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(onRename).toHaveBeenCalledWith("src/docs", allowedName);
  });

  test("RenameFileDialog ignores dismissals while renaming is pending", () => {
    const onCancel = mock(() => undefined);
    renderInAppCommandScope(
      <RenameFileDialog
        filePath="src/App.tsx"
        isPending
        onCancel={onCancel}
        onRename={mock(async () => undefined)}
      />,
    );

    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Renaming…" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Rename file" }), { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
  });

  test("fileNameStemLength selects the name before its extension", () => {
    expect(fileNameStemLength("App.tsx")).toBe(3);
    expect(fileNameStemLength("archive.tar.gz")).toBe(11);
    expect(fileNameStemLength(".env")).toBe(4);
    expect(fileNameStemLength("Makefile")).toBe(8);
  });

  test("Shift-click selects a visible file range without opening files", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView />);

    const app = await screen.findByRole("button", { name: "App.tsx" });
    const utils = screen.getByRole("button", { name: "utils.ts" });
    fireEvent.click(app);
    expect(createFileTab).toHaveBeenCalledWith("src/App.tsx");
    createFileTab.mockClear();

    fireEvent.click(utils, { shiftKey: true });
    expect(createFileTab).not.toHaveBeenCalled();
    expect(app.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "main.ts" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(utils.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  test("Command-click and Control-click add files to the selection", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView />);

    const app = await screen.findByRole("button", { name: "App.tsx" });
    const readme = screen.getByRole("button", { name: "README.md" });
    fireEvent.click(app);
    createFileTab.mockClear();
    fireEvent.click(readme, { metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "main.ts" }), { ctrlKey: true });

    expect(createFileTab).not.toHaveBeenCalled();
    expect(app.getAttribute("aria-pressed")).toBe("true");
    expect(readme.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "main.ts" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  test("a second Command-click removes an already-selected file without opening it", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView />);

    const app = await screen.findByRole("button", { name: "App.tsx" });
    const readme = screen.getByRole("button", { name: "README.md" });
    fireEvent.click(app);
    createFileTab.mockClear();
    fireEvent.click(readme, { metaKey: true });
    expect(readme.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(readme, { metaKey: true });
    expect(readme.getAttribute("aria-pressed")).toBe("false");
    expect(app.getAttribute("aria-pressed")).toBe("true");
    expect(createFileTab).not.toHaveBeenCalled();
  });

  test("dragging a selected file moves the whole selection", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onMove={onMove} />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });
    const dataTransfer = createDataTransfer();
    fireDrag(screen.getByRole("button", { name: "App.tsx" }), "dragstart", dataTransfer);
    fireDrag(screen.getByRole("button", { name: "archive" }), "drop", dataTransfer);

    expect(onMove).toHaveBeenCalledWith(["src/App.tsx", "README.md"], "archive");
  });

  test("right-click delete and Move to apply to the selected files", async () => {
    const onMove = mock(() => undefined);
    const onDelete = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onMove={onMove} onDelete={onDelete} />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });

    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(await screen.findByText("Delete 2 files"));
    expect(onDelete).toHaveBeenCalledWith(["src/App.tsx", "README.md"]);

    fireEvent.click(screen.getAllByRole("button", { name: "Move 2 files to another folder" })[0]!);
    expect(await screen.findByRole("dialog", { name: "Move files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "archive" }));
    expect(onMove).toHaveBeenCalledWith(["src/App.tsx", "README.md"], "archive");
  });

  test("right-clicking an unselected file acts on that file only", async () => {
    const onDelete = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onDelete={onDelete} />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: "main.ts" }));
    fireEvent.click(await screen.findByText("Delete file"));

    expect(onDelete).toHaveBeenCalledWith(["src/main.ts"]);
    expect(screen.getByRole("button", { name: "main.ts" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "App.tsx" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  test("Shift-click falls back when the anchor is no longer visible", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    act(() => appCommandStore(filesPanelStore).setState({ expandedFolders: [] }));
    expect(screen.queryByRole("button", { name: "App.tsx" }) === null).toBe(true);

    const readme = screen.getByRole("button", { name: "README.md" });
    fireEvent.click(readme, { shiftKey: true });

    expect(readme.getAttribute("aria-pressed")).toBe("true");
    expect(createFileTab).toHaveBeenCalledTimes(1);
  });

  test("prunes selection when the tree no longer contains a selected path", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree: [{ name: "archive", path: "archive", isDirectory: true, children: [] }],
        expandedFolders: [],
      }),
    );
    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree: multiFileTree,
        expandedFolders: ["src"],
      }),
    );

    expect(screen.getByRole("button", { name: "App.tsx" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.getByRole("button", { name: "README.md" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  test("move dialog names selected files hidden inside a collapsed folder", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onMove={onMove} />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });

    act(() => appCommandStore(filesPanelStore).setState({ expandedFolders: [] }));
    expect(screen.queryByRole("button", { name: "App.tsx" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "README.md" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Move 2 files to another folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Move files" });
    expect(within(dialog).getByText("src/App.tsx")).toBeTruthy();
    expect(within(dialog).getByText("README.md")).toBeTruthy();
  });

  test("moveTo filters out sources already in the destination", async () => {
    const onMove = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onMove={onMove} />);

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "README.md" }), { metaKey: true });

    fireEvent.click(screen.getAllByRole("button", { name: "Move 2 files to another folder" })[0]!);
    await screen.findByRole("dialog", { name: "Move files" });
    fireEvent.click(screen.getByRole("option", { name: "Workspace root" }));

    expect(onMove).toHaveBeenCalledWith(["src/App.tsx"], ".");
  });

  test("destinationDisabled reflects the sources that would actually move", async () => {
    appCommandStore(filesPanelStore).setState({
      fileTree: multiFileTree,
      expandedFolders: ["src"],
    });
    renderWithTerminal(<AllFilesView onMove={() => undefined} />);

    fireEvent.click(await screen.findByRole("button", { name: "README.md" }));
    fireEvent.click(screen.getByRole("button", { name: "Move README.md to another folder" }));
    await screen.findByRole("dialog", { name: "Move file" });

    expect(screen.getByRole("option", { name: "Workspace root" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("option", { name: "src" }).hasAttribute("disabled")).toBe(false);
  });

  test("FilesPanelHeader switches tabs, reports count, refreshes, and closes", () => {
    const onRefresh = mock(() => undefined);
    appCommandStore(filesPanelStore).setState({ changes: [change] });
    const { container } = renderInAppCommandScope(<FilesPanelHeader onRefresh={onRefresh} />);
    expect(screen.getByText("1")).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "All files" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(appCommandStore(filesPanelStore).getState().activeTab).toBe("all-files");

    const iconButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
      button.querySelector("svg"),
    );
    fireEvent.click(iconButtons.at(-2)!);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    fireEvent.click(iconButtons.at(-1)!);
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  });
});
