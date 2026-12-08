import { afterAll, afterEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  TerminalProvider,
  useTerminalContext,
  type CreateFileTabOptions,
} from "../../../apps/web/src/contexts/TerminalContext";
import { filesPanelStore } from "../../../apps/web/src/stores/filesPanelStore";
import type { FileNode, GitFileChange } from "../../../apps/web/src/lib/backend";
import { invoke } from "../../../apps/web/src/lib/native/backend";
import { mockToastError } from "../../mocks/sonner";
import * as realHooks from "@/hooks";
import * as realContextMenu from "@/components/ui/context-menu";
import * as realAlertDialog from "@/components/ui/alert-dialog";
import {
  createContext,
  useContext,
  useEffect,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { setFilesPanelTestState } from "../../../apps/web/src/test/files-panel-state";
import { useFilesPanelChromeStore } from "../../../apps/web/src/stores/filesPanelChromeStore";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

const realHooksSnapshot = { ...realHooks };
const realContextMenuSnapshot = { ...realContextMenu };
const realAlertDialogSnapshot = { ...realAlertDialog };
const refreshMock = mock(() => {});
const revertFileMock = mock(async () => {});
const deleteFileMock = mock(async () => {});
const renameFileMock = mock(async () => "renamed.txt");
const moveFileMock = mock(async () => {});
let mockEnvironmentId: string | null = "env-container";
let mockFileActionPending: string | null = null;
let mockIsMobile = false;
let mockIsLocalEnvironment = false;
let mockWorktreePath: string | null = null;
const invokeMock = invoke as ReturnType<typeof mock>;

// This renderer owner can be starved behind the subprocess-heavy aggregate
// groups. A file-level budget prevents a paused synchronous case from being
// torn down under Bun's generic five-second deadline.
jest.setTimeout(30_000);

mock.module("@/hooks", () => ({
  ...realHooksSnapshot,
  useFilesPanel: () => ({
    refresh: refreshMock,
    loadChanges: mock(() => {}),
    loadFileTree: mock(() => {}),
    isAvailable: true,
    environmentId: mockEnvironmentId,
    containerId: "container-1",
    worktreePath: mockWorktreePath,
    isLocalEnvironment: mockIsLocalEnvironment,
    revertFile: revertFileMock,
    deleteFile: deleteFileMock,
    moveFile: moveFileMock,
    renameFile: renameFileMock,
    fileActionPending: mockFileActionPending,
  }),
  useMediaQuery: () => mockIsMobile,
}));

mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button onClick={onSelect}>{children}</button>
  ),
}));

const AlertDialogOpenChangeContext = createContext<((open: boolean) => void) | null>(null);
mock.module("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({
    children,
    open,
    onOpenChange,
  }: {
    children: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) =>
    open ? (
      <AlertDialogOpenChangeContext.Provider value={onOpenChange ?? null}>
        {children}
      </AlertDialogOpenChangeContext.Provider>
    ) : null,
  AlertDialogAction: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  AlertDialogCancel: ({ children, onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => {
    const onOpenChange = useContext(AlertDialogOpenChangeContext);
    return (
      <button
        type="button"
        {...props}
        onClick={(event) => {
          onClick?.(event);
          onOpenChange?.(false);
        }}
      >
        {children}
      </button>
    );
  },
  AlertDialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const { ChangedFileItem } =
  await import("../../../apps/web/src/components/files-panel/ChangedFileItem");
const { FileTreeNode } = await import("../../../apps/web/src/components/files-panel/FileTreeNode");
const { FilesPanelHeader } =
  await import("../../../apps/web/src/components/files-panel/FilesPanelHeader");
const { FilesPanel } = await import("../../../apps/web/src/components/files-panel/FilesPanel");
const { AllFilesView } = await import("../../../apps/web/src/components/files-panel/AllFilesView");
const { ChangesView } = await import("../../../apps/web/src/components/files-panel/ChangesView");
const { FileActionDialog } =
  await import("../../../apps/web/src/components/files-panel/FileActionDialog");
const { CreateFolderDialog } =
  await import("../../../apps/web/src/components/files-panel/CreateFolderDialog");
const filesPanelExports = await import("../../../apps/web/src/components/files-panel");

const change: GitFileChange = {
  path: "src/components/Button.tsx",
  filename: "Button.tsx",
  directory: "src/components",
  additions: 12,
  deletions: 3,
  status: "M",
};

const fileTree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [{ name: "App.tsx", path: "src/App.tsx", isDirectory: false }],
  },
];

const nestedFileTree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [
      {
        name: "components",
        path: "src/components",
        isDirectory: true,
        children: [{ name: "Button.tsx", path: "src/components/Button.tsx", isDirectory: false }],
      },
    ],
  },
];

function FileViewHarness({
  children,
  createFileTab,
}: {
  children: ReactNode;
  createFileTab: (filePath: string, options?: CreateFileTabOptions) => void;
}) {
  const { setCreateFileTab } = useTerminalContext();
  useEffect(() => {
    setCreateFileTab(createFileTab);
    return () => setCreateFileTab(null);
  }, [createFileTab, setCreateFileTab]);
  return children;
}

describe("Files panel components", () => {
  afterEach(() => {
    cleanup();
    refreshMock.mockClear();
    revertFileMock.mockClear();
    deleteFileMock.mockClear();
    moveFileMock.mockClear();
    renameFileMock.mockClear();
    revertFileMock.mockImplementation(async () => {});
    deleteFileMock.mockImplementation(async () => {});
    moveFileMock.mockImplementation(async () => {});
    mockEnvironmentId = "env-container";
    mockFileActionPending = null;
    mockIsMobile = false;
    mockIsLocalEnvironment = false;
    mockWorktreePath = null;
    invokeMock.mockClear();
    setFilesPanelTestState({
      isOpen: false,
      activeTab: "changes",
      expandedFolders: [],
      changes: [],
      isLoadingChanges: false,
      fileTree: [],
      isLoadingTree: false,
    });
  });

  afterAll(() => {
    mock.module("@/hooks", () => realHooksSnapshot);
    mock.module("@/components/ui/context-menu", () => realContextMenuSnapshot);
    mock.module("@/components/ui/alert-dialog", () => realAlertDialogSnapshot);
  });

  for (const nextTarget of ["env-other", "project-root:other-project"]) {
    test(`cancels pending rename when switching to ${nextTarget}`, async () => {
      appCommandStore(filesPanelStore).setState({
        activeTab: "all-files",
        isLoadingTree: false,
        fileTree: [{ name: "same.txt", path: "same.txt", isDirectory: false }],
      });
      const renderPanel = () => (
        <TerminalProvider>
          <FilesPanel />
        </TerminalProvider>
      );
      const view = renderInAppCommandScope(renderPanel());
      fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
      fireEvent.change(screen.getByLabelText("File name"), { target: { value: "renamed.txt" } });
      const staleConfirm = screen.getByRole("button", { name: "Rename" });
      mockEnvironmentId = nextTarget;
      view.rerender(renderPanel());
      expect(screen.queryByRole("dialog", { name: "Rename file" }) === null).toBe(true);
      fireEvent.click(staleConfirm);
      expect(renameFileMock).not.toHaveBeenCalled();
      // The same path in the new workspace can still be renamed explicitly.
      fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
      fireEvent.change(screen.getByLabelText("File name"), { target: { value: "renamed.txt" } });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      await waitFor(() => expect(renameFileMock).toHaveBeenCalledTimes(1));
    });
  }

  test("ChangedFileItem renders directory, filename, stats, and click target", () => {
    const onClick = mock(() => {});
    renderInAppCommandScope(<ChangedFileItem change={change} onClick={onClick} />);

    const directory = screen.getByText("src/components").parentElement!;
    const filename = screen.getByText("/Button.tsx");
    expect(directory.className).toContain("[direction:rtl]");
    expect(directory.className).toContain("shrink");
    expect(filename.className).toContain("shrink-0");
    expect(filename.className).toContain("max-w-full");
    expect(filename.className).toContain("truncate");
    expect(filename.parentElement?.className).toContain("items-baseline");
    expect(filename.parentElement?.className).toContain("text-xs");
    expect(directory.className).not.toContain("text-xs");
    expect(filename.className).not.toContain("text-sm");
    expect(screen.getByText("+12").className).toContain("text-success");
    expect(screen.getByText("-3").className).toContain("text-failure");

    const fileButton = screen.getByTitle("src/components/Button.tsx");
    fireEvent.click(fileButton);
    expect(onClick).toHaveBeenCalledWith("src/components/Button.tsx", "M");
  });

  test("ChangedFileItem exposes revert and delete context actions", () => {
    const onReveal = mock(() => {});
    const onRevert = mock(() => {});
    const onDelete = mock(() => {});
    renderInAppCommandScope(
      <ChangedFileItem
        change={change}
        onReveal={onReveal}
        onRevert={onRevert}
        onDelete={onDelete}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reveal in file manager" }));
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete file" }));

    expect(onReveal).toHaveBeenCalledWith("src/components/Button.tsx");
    expect(onRevert).toHaveBeenCalledWith("src/components/Button.tsx");
    expect(onDelete).toHaveBeenCalledWith("src/components/Button.tsx");
  });

  test("ChangedFileItem hides reveal for deleted files", () => {
    renderInAppCommandScope(
      <ChangedFileItem change={{ ...change, status: "D" }} onReveal={mock(() => {})} />,
    );

    expect(screen.queryByRole("button", { name: "Reveal in file manager" }) === null).toBe(true);
  });

  test("ChangedFileItem isolates the directory so a leading dot stays at the start", () => {
    const dotChange: GitFileChange = {
      ...change,
      path: ".playwright-mcp/page-2026-08-16T23-58-53-138Z.yml",
      filename: "page-2026-08-16T23-58-53-138Z.yml",
      directory: ".playwright-mcp",
    };
    renderInAppCommandScope(<ChangedFileItem change={dotChange} />);

    // The RTL truncation direction reorders a leading neutral "." to the visual end
    // unless the text sits in its own LTR bidi isolate.
    const isolate = screen.getByText(".playwright-mcp");
    expect(isolate.tagName).toBe("BDI");
    expect(isolate.getAttribute("dir")).toBe("ltr");
    expect(isolate.parentElement?.className).toContain("[direction:rtl]");
  });

  test("ChangedFileItem renders a root-level file without a directory segment", () => {
    const rootChange: GitFileChange = {
      ...change,
      path: "README.md",
      filename: "README.md",
      directory: "",
    };
    renderInAppCommandScope(<ChangedFileItem change={rootChange} />);

    const filename = screen.getByText("README.md");
    expect(filename.parentElement?.childElementCount).toBe(1);
    expect(screen.queryByText("/") === null).toBe(true);
    expect(screen.getByTitle("README.md")).toBeTruthy();
  });

  test("ChangedFileItem suppresses zero and negative change counts", () => {
    const { rerender } = renderInAppCommandScope(
      <ChangedFileItem change={{ ...change, additions: 0, deletions: 0 }} />,
    );

    expect(screen.queryByText("+0") === null).toBe(true);
    expect(screen.queryByText("-0") === null).toBe(true);

    rerender(<ChangedFileItem change={{ ...change, additions: -2, deletions: -3 }} />);

    expect(screen.queryByText("+-2") === null).toBe(true);
    expect(screen.queryByText("--3") === null).toBe(true);
  });

  test("ChangedFileItem exposes only the supplied context action", () => {
    const onRevert = mock(() => {});
    const onDelete = mock(() => {});
    const { rerender } = renderInAppCommandScope(
      <ChangedFileItem change={change} onRevert={onRevert} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(onRevert).toHaveBeenCalledWith(change.path);
    expect(screen.queryByRole("button", { name: "Delete file" }) === null).toBe(true);

    rerender(<ChangedFileItem change={change} onDelete={onDelete} />);

    expect(screen.queryByRole("button", { name: "Revert" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Delete file" }));
    expect(onDelete).toHaveBeenCalledWith(change.path);
  });

  test("ChangedFileItem remains clickable when onClick is omitted", () => {
    renderInAppCommandScope(<ChangedFileItem change={change} />);

    expect(() => fireEvent.click(screen.getByTitle(change.path))).not.toThrow();
  });

  test("all-files rows always expose delete and only changed files expose revert", () => {
    const file: FileNode = { name: "App.tsx", path: "src/App.tsx", isDirectory: false };
    const onRevert = mock(() => {});
    const onDelete = mock(() => {});
    const { rerender } = renderInAppCommandScope(
      <FileTreeNode
        item={file}
        depth={0}
        changedPaths={new Set([file.path])}
        onRevert={onRevert}
        onDelete={onDelete}
      />,
    );

    expect(screen.getByRole("button", { name: "Revert" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete file" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete file" }));
    expect(onRevert).toHaveBeenCalledWith(file.path);
    expect(onDelete).toHaveBeenCalledWith([file.path]);

    rerender(
      <FileTreeNode
        item={file}
        depth={0}
        changedPaths={new Set()}
        onRevert={onRevert}
        onDelete={onDelete}
      />,
    );

    expect(screen.queryByRole("button", { name: "Revert" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Delete file" })).toBeTruthy();
  });

  test("FilesPanelHeader shows changed count and refresh loading state", () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "changes",
      changes: [change],
      isLoadingChanges: true,
      isLoadingTree: false,
    });

    renderInAppCommandScope(<FilesPanelHeader onRefresh={refreshMock} />);

    expect(screen.getByText("1")).toBeTruthy();
    const refreshButton = screen
      .getAllByRole("button")
      .find((button) => button.querySelector(".animate-spin")) as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(true);
  });

  test("FilesPanelHeader switches tabs, refreshes, and closes the panel", () => {
    setFilesPanelTestState({
      isOpen: true,
      activeTab: "changes",
      isLoadingChanges: false,
      isLoadingTree: false,
    });
    renderInAppCommandScope(<FilesPanelHeader onRefresh={refreshMock} />);

    fireEvent.mouseDown(screen.getByRole("tab", { name: "All files" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(appCommandStore(filesPanelStore).getState().activeTab).toBe("all-files");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  });

  test("view components render loading and empty states", () => {
    appCommandStore(filesPanelStore).setState({ isLoadingTree: true, fileTree: [] });
    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <AllFilesView />
      </TerminalProvider>,
    );
    expect(screen.getByText("Loading files...")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ isLoadingTree: false, fileTree: [] }));
    rerender(
      <TerminalProvider>
        <AllFilesView />
      </TerminalProvider>,
    );
    expect(screen.getByText("No files found")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ isLoadingChanges: true, changes: [] }));
    rerender(
      <TerminalProvider>
        <ChangesView />
      </TerminalProvider>,
    );
    expect(screen.getByText("Loading changes...")).toBeTruthy();

    act(() => appCommandStore(filesPanelStore).setState({ isLoadingChanges: false, changes: [] }));
    rerender(
      <TerminalProvider>
        <ChangesView />
      </TerminalProvider>,
    );
    expect(screen.getByText("No changes")).toBeTruthy();
  });

  test("file views open regular and diff tabs and close on mobile", async () => {
    const createFileTab = mock((_filePath: string, _options?: CreateFileTabOptions) => {});
    mockIsMobile = true;
    setFilesPanelTestState({
      isOpen: true,
      activeTab: "all-files",
      expandedFolders: ["src"],
      fileTree,
      changes: [change],
    });
    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <FileViewHarness createFileTab={createFileTab}>
          <AllFilesView />
        </FileViewHarness>
      </TerminalProvider>,
    );

    await waitFor(() => expect(screen.getByText("App.tsx")).toBeTruthy());
    fireEvent.click(screen.getByText("App.tsx"));
    expect(createFileTab).toHaveBeenCalledWith("src/App.tsx");
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);

    act(() => setFilesPanelTestState({ isOpen: true, activeTab: "changes" }));
    rerender(
      <TerminalProvider>
        <FileViewHarness createFileTab={createFileTab}>
          <ChangesView />
        </FileViewHarness>
      </TerminalProvider>,
    );
    fireEvent.click(screen.getByTitle(change.path));
    expect(createFileTab).toHaveBeenCalledWith(change.path, { isDiff: true, gitStatus: "M" });
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  });

  test("FileActionDialog describes and dispatches revert and delete actions", () => {
    const onCancel = mock(() => {});
    const onConfirm = mock(async () => {});
    const { rerender } = renderInAppCommandScope(
      <FileActionDialog
        action={{ environmentId: "env-1", kind: "revert", paths: ["src/App.tsx"] }}
        targetRef="main"
        isPending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole("heading", { name: "Revert file?" })).toBeTruthy();
    expect(screen.getByText("src/App.tsx")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    rerender(
      <FileActionDialog
        action={null}
        targetRef="main"
        isPending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    rerender(
      <FileActionDialog
        action={{ environmentId: "env-1", kind: "revert", paths: ["src/App.tsx"] }}
        targetRef="main"
        isPending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(
      <FileActionDialog
        action={{ environmentId: "env-1", kind: "delete", paths: ["src/App.tsx"] }}
        targetRef="main"
        isPending={true}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole("heading", { name: "Delete file?" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Working..." }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    rerender(
      <FileActionDialog
        action={{
          environmentId: "env-1",
          kind: "delete",
          paths: ["src/App.tsx", "README.md"],
        }}
        targetRef="main"
        isPending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole("heading", { name: "Delete files?" })).toBeTruthy();
    expect(screen.getByText("src/App.tsx")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete files" }));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  test("bounds a large bulk-delete path list", () => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/file-${index}.ts`);
    renderInAppCommandScope(
      <FileActionDialog
        action={{ environmentId: "env-1", kind: "delete", paths }}
        targetRef="main"
        isPending={false}
        onCancel={mock(() => {})}
        onConfirm={mock(async () => {})}
      />,
    );

    expect(screen.getByText("+42 more")).toBeTruthy();
    const list = screen.getByText("+42 more").parentElement!;
    expect(list.className).toContain("max-h-32");
    expect(list.className).toContain("overflow-y-auto");
    expect(screen.queryByText("src/file-49.ts") === null).toBe(true);
    expect(screen.getByRole("button", { name: "Delete files" })).toBeTruthy();
  });

  test("FilesPanel renders the panel surface and switches between tab views", () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      fileTree: [],
      changes: [change],
    });

    const { container, rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    expect(container.firstElementChild?.className).toContain("bg-zinc-900");
    expect(screen.getByText("No files found")).toBeTruthy();

    act(() => {
      appCommandStore(filesPanelStore).setState({ activeTab: "changes" });
    });
    rerender(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );
    expect(screen.getByText("src/components")).toBeTruthy();
    expect(screen.getByText("/Button.tsx")).toBeTruthy();
  });

  test("All files folders are collapsed by default and expand on click", () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      expandedFolders: [],
      fileTree,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    expect(screen.getByText("src")).toBeTruthy();
    expect(screen.queryByText("App.tsx") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /src/i }));

    expect(screen.getByText("App.tsx")).toBeTruthy();
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual(["src"]);
  });

  test("clicking an expanded folder collapses it and hides its children", () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      expandedFolders: ["src"],
      fileTree,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    // Starts expanded because "src" is in expandedFolders.
    expect(screen.getByText("App.tsx")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /src/i }));

    expect(screen.queryByText("App.tsx") === null).toBe(true);
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual([]);
  });

  test("nested folders stay collapsed until their own parent row is clicked", () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      expandedFolders: ["src"],
      fileTree: nestedFileTree,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    // Expanding the parent reveals the nested folder row but NOT its children,
    // because each folder tracks its own expanded state by path.
    expect(screen.getByText("components")).toBeTruthy();
    expect(screen.queryByText("Button.tsx") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /components/i }));

    expect(screen.getByText("Button.tsx")).toBeTruthy();
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual([
      "src",
      "src/components",
    ]);
  });

  test("FilesPanel confirms actions and keeps failed actions open for retry", async () => {
    appCommandStore(filesPanelStore).setState({ activeTab: "changes", changes: [change] });
    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(screen.getByRole("heading", { name: "Revert file?" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Revert" }).at(-1)!);
    await waitFor(() => {
      expect(revertFileMock).toHaveBeenCalledWith(change.path);
      expect(screen.queryByRole("heading", { name: "Revert file?" }) === null).toBe(true);
    });

    deleteFileMock.mockImplementation(async () => {
      throw new Error("delete failed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete file" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Delete file" }).at(-1)!);
    await waitFor(() =>
      expect(deleteFileMock).toHaveBeenCalledWith([change.path], { target: "file" }),
    );
    expect(screen.getByRole("heading", { name: "Delete file?" })).toBeTruthy();

    mockEnvironmentId = "env-other";
    rerender(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Delete file?" }) === null).toBe(true),
    );
  }, 20_000);

  test("confirms a multi-file delete from All Files with the full path list", async () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      expandedFolders: ["src"],
      fileTree: [
        {
          name: "src",
          path: "src",
          isDirectory: true,
          children: [
            { name: "App.tsx", path: "src/App.tsx", isDirectory: false },
            { name: "main.ts", path: "src/main.ts", isDirectory: false },
          ],
        },
      ],
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "main.ts" }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getAllByText("Delete 2 files")[0]!);

    expect(screen.getByRole("heading", { name: "Delete files?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete files" }));
    await waitFor(() =>
      expect(deleteFileMock).toHaveBeenCalledWith(["src/App.tsx", "src/main.ts"], {
        target: "file",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Delete files?" }) === null).toBe(true),
    );
  });

  test("narrows a partial delete to the remaining paths for retry", async () => {
    appCommandStore(filesPanelStore).setState({
      activeTab: "all-files",
      expandedFolders: ["src"],
      fileTree: [
        {
          name: "src",
          path: "src",
          isDirectory: true,
          children: [
            { name: "App.tsx", path: "src/App.tsx", isDirectory: false },
            { name: "main.ts", path: "src/main.ts", isDirectory: false },
          ],
        },
      ],
    });
    deleteFileMock
      .mockImplementationOnce(async () => {
        throw new realHooks.FileBatchActionError(
          "1 of 2 files were changed before the failure: boom",
          { remainingPaths: ["src/main.ts"], completedPaths: ["src/App.tsx"] },
        );
      })
      .mockImplementationOnce(async () => {});

    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "main.ts" }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: "App.tsx" }));
    fireEvent.click(screen.getAllByText("Delete 2 files")[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Delete files" }));

    await waitFor(() =>
      expect(deleteFileMock).toHaveBeenCalledWith(["src/App.tsx", "src/main.ts"], {
        target: "file",
      }),
    );
    expect(screen.getByRole("heading", { name: "Delete file?" })).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete file" }).at(-1)!);
    await waitFor(() =>
      expect(deleteFileMock).toHaveBeenLastCalledWith(["src/main.ts"], { target: "file" }),
    );
  });

  test("FilesPanel does not queue destructive actions without an environment", () => {
    mockEnvironmentId = null;
    appCommandStore(filesPanelStore).setState({ activeTab: "changes", changes: [change] });
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete file" }));
    expect(screen.queryByRole("heading", { name: "Delete file?" }) === null).toBe(true);
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("reveals local files by absolute worktree path and hides the action for containers", async () => {
    mockEnvironmentId = "env-local";
    mockIsLocalEnvironment = true;
    mockWorktreePath = "/worktrees/feature/";
    appCommandStore(filesPanelStore).setState({ activeTab: "changes", changes: [change] });
    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reveal in file manager" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("reveal_in_file_manager", {
        path: "/worktrees/feature/src/components/Button.tsx",
      }),
    );

    mockIsLocalEnvironment = false;
    mockWorktreePath = null;
    rerender(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );
    expect(screen.queryByRole("button", { name: "Reveal in file manager" }) === null).toBe(true);
  });

  test("reports file-manager reveal failures", async () => {
    mockEnvironmentId = "env-local";
    mockIsLocalEnvironment = true;
    mockWorktreePath = "/worktrees/feature";
    invokeMock.mockRejectedValueOnce(new Error("file manager unavailable"));
    appCommandStore(filesPanelStore).setState({ activeTab: "changes", changes: [change] });
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reveal in file manager" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to reveal file", {
        description: "file manager unavailable",
      }),
    );
  });

  test("the files-panel barrel exports every public component", () => {
    expect(filesPanelExports.FilesPanel).toBe(FilesPanel);
    expect(filesPanelExports.FilesPanelHeader).toBe(FilesPanelHeader);
    expect(filesPanelExports.ChangedFileItem).toBe(ChangedFileItem);
    expect(filesPanelExports.FileTreeNode).toBe(FileTreeNode);
    expect(filesPanelExports.AllFilesView).toBe(AllFilesView);
    expect(filesPanelExports.ChangesView).toBe(ChangesView);
    expect(filesPanelExports.FileActionDialog).toBe(FileActionDialog);
    expect(filesPanelExports.CreateFolderDialog).toBe(CreateFolderDialog);
  });
});
