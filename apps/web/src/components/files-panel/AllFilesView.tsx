import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  optimisticallyRemovedPaths,
  useFilesPanelStore,
  withoutRemovedNodes,
} from "@/stores/filesPanelStore";
import type { ExternalFileDrop } from "@/lib/external-file-drop";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { useTerminalContext, type CreateFileTabOptions } from "@/contexts";
import { isDesignFilePath } from "@/components/design/design-open-file";
import {
  externalFilesFromDataTransfer,
  FILE_DRAG_TYPE,
  isExternalFileDrag,
  isWorkspaceFileDrag,
  workspaceParentDirectory,
} from "./FileTreeNode";
import { FileTreeList } from "./FileTreeList";
import { CreateFileDialog } from "./CreateFileDialog";
import { CreateFolderDialog } from "./CreateFolderDialog";
import { RenameFileDialog } from "./RenameFileDialog";
import { FilePlus, Loader2, Folder, FolderPlus, FolderTree } from "lucide-react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useFileSearch } from "@/hooks/useFileSearch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { FileNode } from "@/lib/backend";
import { cn } from "@/lib/utils";
import { mergeFileSubtrees } from "@/lib/file-subtrees";
import { BoundedPathList } from "./BoundedPathList";
import {
  collectAllFilePaths,
  collectVisibleFilePaths,
  decodeWorkspaceFileDrag,
  resolveFileSelection,
} from "./file-selection";

function collectDirectories(nodes: FileNode[]): FileNode[] {
  return nodes.flatMap((node) =>
    node.isDirectory ? [node, ...collectDirectories(node.children ?? [])] : [],
  );
}

interface AllFilesViewProps {
  onReveal?: (path: string) => void;
  onRevert?: (path: string) => void;
  onDelete?: (paths: string[]) => void;
  onDeleteFolder?: (path: string) => void;
  onMove?: (sourcePaths: string[], destinationDirectory: string) => void;
  /** Copies files and whole folders dropped from the operating system. */
  onCopyFiles?: (drop: ExternalFileDrop, destinationDirectory: string) => void;
  onCreateFolder?: (parentDirectory: string, folderName: string) => Promise<string>;
  /** Creates an empty file and resolves to its workspace path; refuses an existing name. */
  onCreateFile?: (parentDirectory: string, fileName: string) => Promise<string>;
  onRename?: (
    path: string,
    newName: string,
    options?: { target?: "file" | "folder" },
  ) => Promise<string>;
  movePending?: boolean;
  /** Opens a file when no environment panes are mounted (the project root). */
  onOpenFile?: (path: string, options?: CreateFileTabOptions) => void;
  /**
   * The workspace the tree shows. The Move to list reads its whole tree when
   * it opens: the panel's own tree carries only the expanded folders.
   */
  workspace?: { containerId?: string | null; worktreePath?: string | null };
}

/**
 * The small sign that a kept tree is being read again: no height of its own,
 * so the rows below never move when it comes and goes.
 */
function RefreshingTree() {
  return (
    <div
      role="status"
      className="pointer-events-none sticky top-0 z-10 flex h-0 items-start justify-end"
      data-testid="files-tree-refreshing"
    >
      <span className="mr-1 flex items-center gap-1 rounded-full border border-border/60 bg-background/90 px-1.5 py-0.5 text-[10px] text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        Refreshing
      </span>
    </div>
  );
}

/** The workspace root's own menu: what can be created at the root. */
function WorkspaceCreateMenu({
  disabled,
  onRequestFile,
  onRequestFolder,
  children,
}: {
  disabled: boolean;
  onRequestFile?: (parentDirectory: string) => void;
  onRequestFolder?: (parentDirectory: string) => void;
  children: ReactNode;
}) {
  if (!onRequestFile && !onRequestFolder) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {onRequestFile && (
          <ContextMenuItem disabled={disabled} onSelect={() => onRequestFile(".")}>
            <FilePlus />
            New file
          </ContextMenuItem>
        )}
        {onRequestFolder && (
          <ContextMenuItem disabled={disabled} onSelect={() => onRequestFolder(".")}>
            <FolderPlus />
            New folder
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function AllFilesView({
  onReveal,
  onRevert,
  onDelete,
  onDeleteFolder,
  onMove,
  onCopyFiles,
  onCreateFolder,
  onCreateFile,
  onRename,
  movePending = false,
  onOpenFile,
  workspace,
}: AllFilesViewProps = {}) {
  const boundedTree = useFilesPanelStore((state) => state.fileTree);
  const fileSubtrees = useFilesPanelStore((state) => state.fileSubtrees);
  // A delete the user confirmed hides its entries at once (ui-performance
  // 2006, FB-10c); they return if it fails.
  const removed = useFilesPanelStore(
    useShallow((state) => optimisticallyRemovedPaths(state, "tree")),
  );
  // Directories the bounded tree truncated are read when expanded.
  const fileTree = useMemo(
    () => withoutRemovedNodes(mergeFileSubtrees(boundedTree, fileSubtrees), removed),
    [boundedTree, fileSubtrees, removed],
  );
  const changes = useFilesPanelStore((state) => state.changes);
  const isLoadingTree = useFilesPanelStore((state) => state.isLoadingTree);
  // A tree kept for this environment is drawn while the read runs behind it.
  const hasFileTree = useFilesPanelStore((state) => state.hasFileTree);
  const treeLoadFailed = useFilesPanelStore((state) => state.treeLoadFailed);
  const expandedFolders = useFilesPanelStore((state) => state.expandedFolders);
  const closePanel = useFilesPanelChromeStore((state) => state.closePanel);
  const setFolderExpanded = useFilesPanelStore((state) => state.setFolderExpanded);
  const { createFileTab, openFilePaths } = useTerminalContext();
  const isMobile = useMediaQuery("(max-width: 767px)");
  const [moveSourcePaths, setMoveSourcePaths] = useState<string[] | null>(null);
  const [createParentDirectory, setCreateParentDirectory] = useState<string | null>(null);
  const [createFileParentDirectory, setCreateFileParentDirectory] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ path: string; isFolder: boolean } | null>(
    null,
  );
  const [isRootDragOver, setIsRootDragOver] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [anchorPath, setAnchorPath] = useState<string | null>(null);
  // An entry just created or renamed, to show once the tree lists it.
  const [revealPath, setRevealPath] = useState<string | null>(null);
  const changedPaths = useMemo(() => new Set(changes.map((change) => change.path)), [changes]);
  const directories = useMemo(() => collectDirectories(fileTree), [fileTree]);
  // Every folder for the Move to list, read only while it is open; the
  // panel's folders stand in until the read lands.
  const { flatFiles: wholeTree } = useFileSearch(
    workspace?.containerId ?? undefined,
    workspace?.worktreePath ?? undefined,
    moveSourcePaths !== null,
  );
  const moveDestinations = useMemo(
    () => [
      ...new Set([
        ...wholeTree.filter((entry) => entry.isDirectory).map((entry) => entry.relativePath),
        ...directories.map((directory) => directory.path),
      ]),
    ],
    [wholeTree, directories],
  );
  const visibleFilePaths = useMemo(
    () => collectVisibleFilePaths(fileTree, expandedFolders),
    [fileTree, expandedFolders],
  );
  const existingPaths = useMemo(() => new Set(collectAllFilePaths(fileTree)), [fileTree]);
  // Keep unresolved paths out of actions until their rows are available again.
  const selectedPathSet = useMemo(
    () => new Set(selectedPaths.filter((path) => existingPaths.has(path))),
    [selectedPaths, existingPaths],
  );

  // A missing file may still be in a truncated subtree. In particular, a
  // renamed branch can publish several partial trees before its files return.
  const [selectionTree, setSelectionTree] = useState(fileTree);
  if (fileTree !== selectionTree) {
    setSelectionTree(fileTree);
    const directoriesByPath = new Map(directories.map((node) => [node.path, node]));
    const mayExist = (path: string) => {
      if (existingPaths.has(path)) return true;
      if (directoriesByPath.has(path)) return false;
      for (
        let parent = workspaceParentDirectory(path);
        parent !== ".";
        parent = workspaceParentDirectory(parent)
      ) {
        const directory = directoriesByPath.get(parent);
        if (directory) return directory.truncated === true;
        if (existingPaths.has(parent)) return false;
      }
      return false;
    };
    const kept = selectedPaths.filter(mayExist);
    if (kept.length !== selectedPaths.length) setSelectedPaths(kept);
    if (anchorPath && !mayExist(anchorPath)) setAnchorPath(null);
  }

  const handleFileClick = (path: string, event: MouseEvent<HTMLButtonElement>) => {
    setRevealPath(null);
    const result = resolveFileSelection(
      path,
      {
        shiftKey: event.shiftKey,
        metaKey: event.metaKey || event.ctrlKey,
      },
      visibleFilePaths,
      anchorPath,
      selectedPaths,
    );

    if (result.type === "range") {
      event.preventDefault();
      setSelectedPaths(result.paths);
      if (!anchorPath) setAnchorPath(path);
      return;
    }

    if (result.type === "add") {
      event.preventDefault();
      setSelectedPaths((current) => (current.includes(path) ? current : [...current, path]));
      if (!anchorPath) setAnchorPath(path);
      return;
    }

    if (result.type === "remove") {
      event.preventDefault();
      setSelectedPaths((current) => current.filter((selected) => selected !== path));
      setAnchorPath((current) => (current === path ? null : current));
      return;
    }

    setSelectedPaths([path]);
    setAnchorPath(path);
    const openFile = createFileTab ?? onOpenFile;
    if (!openFile) return;
    openFile(path);
    if (isMobile) closePanel();
  };

  const handleContextSelect = (path: string) => {
    if (selectedPathSet.has(path)) return;
    setSelectedPaths([path]);
    setAnchorPath(path);
  };

  /*
   * Every row of the tree is memoised. The click and context-select handlers
   * close over the selection, so the rows receive stable wrappers that call
   * the latest handler: expanding one folder then re-renders only that folder.
   */
  const treeHandlersRef = useRef({ handleFileClick, handleContextSelect });
  useLayoutEffect(() => {
    treeHandlersRef.current = { handleFileClick, handleContextSelect };
  });
  const stableFileClick = useCallback(
    (path: string, event: MouseEvent<HTMLButtonElement>) =>
      treeHandlersRef.current.handleFileClick(path, event),
    [],
  );
  const stableContextSelect = useCallback(
    (path: string) => treeHandlersRef.current.handleContextSelect(path),
    [],
  );
  const requestRename = useCallback(
    (path: string, isFolder: boolean) => setRenameTarget({ path, isFolder }),
    [],
  );

  const clearReveal = useCallback(() => setRevealPath(null), []);

  const requestCreateFolder = onCreateFolder ? setCreateParentDirectory : undefined;

  const handleCreateFolder = async (parentDirectory: string, folderName: string) => {
    if (!onCreateFolder) return;
    const created = await onCreateFolder(parentDirectory, folderName);
    if (parentDirectory !== ".") {
      setFolderExpanded(parentDirectory, true);
    }
    setRevealPath(created);
    setCreateParentDirectory(null);
  };

  const requestCreateFile = onCreateFile ? setCreateFileParentDirectory : undefined;

  const handleCreateFile = async (parentDirectory: string, fileName: string) => {
    if (!onCreateFile) return;
    const created = await onCreateFile(parentDirectory, fileName);
    if (parentDirectory !== ".") {
      setFolderExpanded(parentDirectory, true);
    }
    setCreateFileParentDirectory(null);
    // An empty design export cannot be imported. Keep its row selected.
    setSelectedPaths([created]);
    setAnchorPath(created);
    setRevealPath(created);
    if (isDesignFilePath(created)) return;
    const openFile = createFileTab ?? onOpenFile;
    if (!openFile) return;
    openFile(created);
    if (isMobile) closePanel();
  };

  const handleRename = async (path: string, newName: string) => {
    if (!onRename) return;
    const isFolder = renameTarget?.path === path && renameTarget.isFolder;
    // A renamed folder carries its selected files with it.
    const isAffected = (candidate: string) =>
      candidate === path || (isFolder && candidate.startsWith(`${path}/`));
    // The refreshed tree can prune the old paths before onRename resolves.
    const previouslySelected = selectedPaths.filter(isAffected);
    const previousAnchor = anchorPath;
    const renamed = await onRename(path, newName, { target: isFolder ? "folder" : "file" });
    const remap = (candidate: string) =>
      isAffected(candidate) ? `${renamed}${candidate.slice(path.length)}` : candidate;
    const restored = previouslySelected.map(remap);
    setSelectedPaths((current) => {
      const next = current.map(remap);
      return [...next, ...restored.filter((selected) => !next.includes(selected))];
    });
    setAnchorPath((current) => {
      const anchor =
        previousAnchor !== null && isAffected(previousAnchor) ? previousAnchor : current;
      return anchor === null ? null : remap(anchor);
    });
    setRevealPath(renamed);
    setRenameTarget(null);
  };

  const moveTo = (destinationDirectory: string) => {
    const sourcePaths = (moveSourcePaths ?? []).filter(
      (sourcePath) => workspaceParentDirectory(sourcePath) !== destinationDirectory,
    );
    setMoveSourcePaths(null);
    if (sourcePaths.length === 0 || !onMove) {
      return;
    }
    onMove(sourcePaths, destinationDirectory);
  };

  const handleRootDrop = (event: DragEvent<HTMLDivElement>) => {
    setIsRootDragOver(false);
    if (movePending) return;
    if (onMove && isWorkspaceFileDrag(event)) {
      const sourcePaths = decodeWorkspaceFileDrag(
        event.dataTransfer.getData(FILE_DRAG_TYPE),
      ).filter((sourcePath) => workspaceParentDirectory(sourcePath) !== ".");
      if (sourcePaths.length === 0) return;
      event.preventDefault();
      onMove(sourcePaths, ".");
      return;
    }
    if (onCopyFiles && isExternalFileDrag(event)) {
      const drop = externalFilesFromDataTransfer(event.dataTransfer);
      if (drop.files.length === 0 && drop.folders.length === 0) return;
      event.preventDefault();
      onCopyFiles(drop, ".");
    }
  };

  const destinationDisabled = (destinationDirectory: string) =>
    !moveSourcePaths?.some(
      (sourcePath) => workspaceParentDirectory(sourcePath) !== destinationDirectory,
    );

  if (isLoadingTree && !hasFileTree) {
    return (
      <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
        <Loader2 className="mb-2 h-6 w-6 animate-spin" />
        <p className="text-sm">Loading files...</p>
      </div>
    );
  }

  if (fileTree.length === 0) {
    return (
      <>
        {isLoadingTree && <RefreshingTree />}
        <WorkspaceCreateMenu
          disabled={movePending}
          onRequestFile={requestCreateFile}
          onRequestFolder={requestCreateFolder}
        >
          <div
            aria-label={onCopyFiles ? "Workspace root drop target" : undefined}
            onDragEnter={(event) => {
              if (movePending || !onCopyFiles || !isExternalFileDrag(event)) return;
              event.preventDefault();
              setIsRootDragOver(true);
            }}
            onDragOver={(event) => {
              if (movePending || !onCopyFiles || !isExternalFileDrag(event)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setIsRootDragOver(true);
            }}
            onDragLeave={() => setIsRootDragOver(false)}
            onDrop={handleRootDrop}
            className={cn(
              "flex min-h-full flex-col items-center justify-center py-8 text-muted-foreground",
              isRootDragOver && "bg-primary/15 ring-1 ring-inset ring-primary/60",
            )}
          >
            <FolderTree className="mb-2 h-8 w-8 opacity-50" />
            <p className="text-sm">{treeLoadFailed ? "Could not load files" : "No files found"}</p>
          </div>
        </WorkspaceCreateMenu>
        <CreateFolderDialog
          parentDirectory={createParentDirectory}
          isPending={movePending}
          onCancel={() => setCreateParentDirectory(null)}
          onCreate={handleCreateFolder}
        />
        <CreateFileDialog
          parentDirectory={createFileParentDirectory}
          isPending={movePending}
          onCancel={() => setCreateFileParentDirectory(null)}
          onCreate={handleCreateFile}
        />
      </>
    );
  }

  const moveCount = moveSourcePaths?.length ?? 0;
  const moveSubject =
    moveCount === 1 ? moveSourcePaths?.[0]?.split("/").at(-1) : `${moveCount} files`;

  const workspaceRootTarget =
    onMove || onCopyFiles ? (
      <div
        aria-label="Workspace root drop target"
        onDragEnter={(event) => {
          const workspaceDrag = Boolean(onMove) && isWorkspaceFileDrag(event);
          const externalDrag = Boolean(onCopyFiles) && isExternalFileDrag(event);
          if (movePending || (!workspaceDrag && !externalDrag)) return;
          event.preventDefault();
          setIsRootDragOver(true);
        }}
        onDragOver={(event) => {
          const workspaceDrag = Boolean(onMove) && isWorkspaceFileDrag(event);
          const externalDrag = Boolean(onCopyFiles) && isExternalFileDrag(event);
          if (movePending || (!workspaceDrag && !externalDrag)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = externalDrag ? "copy" : "move";
          setIsRootDragOver(true);
        }}
        onDragLeave={() => setIsRootDragOver(false)}
        onDrop={handleRootDrop}
        className={cn(
          "mb-1 flex items-center gap-1.5 rounded-sm px-2 py-1 text-xs text-muted-foreground",
          isRootDragOver && "bg-primary/15 ring-1 ring-inset ring-primary/60",
        )}
      >
        <Folder className="h-3.5 w-3.5" />
        Workspace root
      </div>
    ) : null;

  return (
    <>
      {/* Fills the scrolling pane, so the empty space below the last row
          reaches the pane's bottom edge and opens the workspace menu. The
          list holds the view still itself when rows above it change. */}
      <div className="flex min-h-full select-none flex-col px-2 pt-2 [overflow-anchor:none]">
        {isLoadingTree && <RefreshingTree />}
        {workspaceRootTarget && (
          <WorkspaceCreateMenu
            disabled={movePending}
            onRequestFile={requestCreateFile}
            onRequestFolder={requestCreateFolder}
          >
            {workspaceRootTarget}
          </WorkspaceCreateMenu>
        )}
        <FileTreeList
          nodes={fileTree}
          selectedPath={anchorPath ?? selectedPaths.at(-1)}
          openPaths={openFilePaths}
          revealPath={revealPath}
          onRevealed={clearReveal}
          onFileClick={stableFileClick}
          onReveal={onReveal}
          changedPaths={changedPaths}
          selectedPaths={selectedPathSet}
          onContextSelect={stableContextSelect}
          onRevert={onRevert}
          onDelete={onDelete}
          onDeleteFolder={onDeleteFolder}
          onMove={onMove}
          onCopyFiles={onCopyFiles}
          onRequestMove={onMove ? setMoveSourcePaths : undefined}
          onRequestRename={onRename ? requestRename : undefined}
          onCreateFolder={requestCreateFolder}
          onCreateFile={requestCreateFile}
          movePending={movePending}
        />
        {(requestCreateFile || requestCreateFolder) && (
          <WorkspaceCreateMenu
            disabled={movePending}
            onRequestFile={requestCreateFile}
            onRequestFolder={requestCreateFolder}
          >
            <div className="-mx-2 min-h-16 flex-1" aria-label="Workspace empty space" />
          </WorkspaceCreateMenu>
        )}
      </div>
      <CreateFolderDialog
        parentDirectory={createParentDirectory}
        isPending={movePending}
        onCancel={() => setCreateParentDirectory(null)}
        onCreate={handleCreateFolder}
      />
      <CreateFileDialog
        parentDirectory={createFileParentDirectory}
        isPending={movePending}
        onCancel={() => setCreateFileParentDirectory(null)}
        onCreate={handleCreateFile}
      />
      <RenameFileDialog
        filePath={renameTarget?.path ?? null}
        isFolder={renameTarget?.isFolder ?? false}
        isPending={movePending}
        onCancel={() => setRenameTarget(null)}
        onRename={handleRename}
      />
      <Dialog
        open={moveSourcePaths !== null}
        onOpenChange={(open) => !open && setMoveSourcePaths(null)}
      >
        <DialogContent size="md" className="max-h-[min(32rem,calc(100vh-2rem))]">
          <DialogHeader>
            <DialogTitle>{moveCount > 1 ? "Move files" : "Move file"}</DialogTitle>
            <DialogDescription>
              Choose a destination for {moveSubject}.
              {moveCount > 1 && <BoundedPathList paths={moveSourcePaths ?? []} />}
            </DialogDescription>
          </DialogHeader>
          <div
            className="max-h-80 space-y-1 overflow-y-auto"
            role="listbox"
            aria-label="Destination folder"
          >
            <button
              type="button"
              role="option"
              aria-selected="false"
              disabled={destinationDisabled(".")}
              onClick={() => moveTo(".")}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-40"
            >
              <Folder className="h-4 w-4" />
              Workspace root
            </button>
            {moveDestinations.map((directory) => (
              <button
                key={directory}
                type="button"
                role="option"
                aria-selected="false"
                disabled={destinationDisabled(directory)}
                onClick={() => moveTo(directory)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-40"
              >
                <Folder className="h-4 w-4" />
                {directory}
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
