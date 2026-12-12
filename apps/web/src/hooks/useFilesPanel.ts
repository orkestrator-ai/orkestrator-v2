import { createLogger, formatLogError } from "@/lib/logger";
import { useEffect, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { toast } from "sonner";
import { useFilesPanelStore } from "@/stores/filesPanelStore";
import { useConfigStore } from "@/stores/configStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { projectStore, useProjectStore } from "@/stores/projectStore";
import { useUIStore } from "@/stores/uiStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import {
  filesPanelStore,
  isFilesPanelFileTab,
  projectRootFilesTargetId,
} from "@/stores/filesPanelStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import { ensureProjectHomeInStore } from "@/lib/project-home-ensures";
import * as backend from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import {
  expandedDirectories,
  expandedTreeReadPaths,
  expandedTruncatedDirectories,
  listsDirectoryInFull,
  mergeFileSubtrees,
} from "@/lib/file-subtrees";
import { loadFileSubtree } from "@/lib/file-subtree-loads";
import { pollFilesPanel } from "@/lib/files-panel-poll";
import { environmentBaselineCommit, resolveComparisonRef } from "@/lib/diff-baseline";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import { useWorktreeSnapshotRevisions } from "@/hooks/useWorktreeSnapshotRevisions";
import { useWorktreeSnapshotStore } from "@/stores/worktreeSnapshotStore";
import { changeProjectionStore } from "@/stores/changeProjectionStore";
import { useEnvironmentChangeProjection } from "@/hooks/useChangeProjection";
import { isChangeProjection } from "@orkestrator/protocol/change-resources";
import type { WorktreeReadStamp } from "@orkestrator/protocol/worktree-snapshots";
import {
  FILES_PANEL_DATA_SAVING_BACKOFF_MS,
  FILES_PANEL_DATA_SAVING_UNWATCHED_BACKOFF_MS,
} from "@/lib/data-saving-policy";
import { filesPanelPollIntervalMs } from "@/lib/agent-test-timing";
import {
  dropParentPath,
  duplicateDropPaths,
  ExternalDropLimitError,
  planExternalFolderCopy,
  skipLooseDropFile,
  workspacePathInDropTarget,
  type DroppedDirectoryEntry,
  type ExternalFolderCopyPlan,
} from "@/lib/external-file-drop";

import { executeExternalFolderDrop } from "@/lib/execute-external-folder-drop";

const log = createLogger("web.files");

// Auto-refresh interval: 5 s, shorter only in an agent-test renderer that
// asked for it (`lib/agent-test-timing.ts`).
const AUTO_REFRESH_INTERVAL = filesPanelPollIntervalMs();
/** How long a reverted or deleted row waits for the change projection to drop it. */
const OPTIMISTIC_REMOVAL_PROJECTION_WAIT_MS = 10_000;
export const MAX_EXTERNAL_FILE_DROP_BYTES = 8 * 1024 * 1024;
export const MAX_EXTERNAL_FILE_DROP_COUNT = 20;

/** What the panel last applied for one view, per environment snapshot key. */
type AppliedView = { key: string; stamp: WorktreeReadStamp };

/**
 * Whether the backend has announced a newer file list or tree than the one
 * the panel holds. Only comparable when the panel's last read was served by
 * the same owner generation; otherwise polling remains the only trigger.
 */
export function isAnnouncedNewer(
  announced: { targetGeneration: number; revision: number },
  ownerGeneration: string | null,
  applied: WorktreeReadStamp | undefined,
): boolean {
  if (!applied || !ownerGeneration) return false;
  if (applied.generation !== ownerGeneration) return true;
  if (applied.targetGeneration !== announced.targetGeneration) return true;
  return announced.revision > applied.revision;
}

function sameStamp(a: WorktreeReadStamp | undefined, b: WorktreeReadStamp): boolean {
  return (
    a !== undefined &&
    a.generation === b.generation &&
    a.environmentId === b.environmentId &&
    a.targetGeneration === b.targetGeneration &&
    a.revision === b.revision &&
    a.freshness === b.freshness &&
    a.watched === b.watched
  );
}

/** Omits the options argument entirely for an ordinary read (older call shape). */
function readOptionArgs(
  options: backend.SnapshotReadOptions | undefined,
): [] | [backend.SnapshotReadOptions] {
  return options?.refresh ? [options] : [];
}

/** What decides which truncated directories the tree reads on demand. */
type FilesPanelTreeInputs = {
  fileTree: backend.FileNode[];
  fileSubtrees: Record<string, backend.FileSubtree>;
  expandedFolders: string[];
  failedFolders: string[];
};

function sameTreeInputs(a: FilesPanelTreeInputs, b: FilesPanelTreeInputs): boolean {
  return (
    a.fileTree === b.fileTree &&
    a.fileSubtrees === b.fileSubtrees &&
    a.expandedFolders === b.expandedFolders &&
    a.failedFolders === b.failedFolders
  );
}

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function encodeBytesAsBase64(bytes: Uint8Array): string {
  const chunkSize = 32 * 1024;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/**
 * Raised when a batch file action could only be applied to part of its inputs.
 * `remainingPaths` are the paths that still need to be retried; callers use
 * them to narrow the pending action instead of re-running already-applied work.
 */
export class FileBatchActionError extends Error {
  readonly remainingPaths: string[];
  readonly completedPaths: string[];

  constructor(message: string, options: { remainingPaths: string[]; completedPaths: string[] }) {
    super(message);
    this.name = "FileBatchActionError";
    this.remainingPaths = options.remainingPaths;
    this.completedPaths = options.completedPaths;
  }
}

function workspaceBasename(filePath: string): string {
  return filePath.split("/").at(-1) ?? filePath;
}

/**
 * Mirror the backend's `resolveWorkspaceFileMove`
 * (`path.posix.join(directory, basename(source))`) so a batch that maps two
 * sources onto one destination fails closed before the first backend call. The
 * backend renames with RENAME_NOREPLACE, so the first move would otherwise
 * succeed and leave the user with a half-applied selection.
 */
export function findWorkspaceMoveConflicts(
  sourcePaths: readonly string[],
  destinationDirectory: string,
): string[] {
  const prefix = destinationDirectory === "." ? "" : `${destinationDirectory.replace(/\/+$/, "")}/`;
  const sourceSet = new Set(sourcePaths);
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  for (const source of sourcePaths) {
    const destination = `${prefix}${workspaceBasename(source)}`;
    if (seen.has(destination) || (sourceSet.has(destination) && destination !== source)) {
      conflicts.add(destination);
    }
    seen.add(destination);
  }
  return [...conflicts];
}

export { projectRootFilesTargetId };

// The project home ensures are per node (`lib/project-home-ensures.ts`).
export {
  drainProjectHomeEnsures,
  ensureProjectHomeInStore,
  isProjectHomeDeletionInProgress,
} from "@/lib/project-home-ensures";

function formatBatchFailure(completed: number, total: number, message: string): string {
  if (completed <= 0) return message;
  return `${completed} of ${total} files were changed before the failure: ${message}`;
}

function externalCopyFailureTitle(fileCount: number, folderCount: number): string {
  if (folderCount === 0) return fileCount === 1 ? "Failed to copy file" : "Failed to copy files";
  if (fileCount === 0)
    return folderCount === 1 ? "Failed to copy folder" : "Failed to copy folders";
  return "Failed to copy files and folders";
}

function externalCopySuccessTitle(fileCount: number, folderCount: number): string {
  if (fileCount === 0) return folderCount === 1 ? "Folder copied" : "Folders copied";
  return "Files and folders copied";
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** e.g. "temp: 12 files", or "3 folders, 40 files", plus what the walk left out. */
function externalFolderCopySummary(
  destinationDirectory: string,
  plan: ExternalFolderCopyPlan,
  looseFileCount: number,
  copiedFileCount: number,
): string {
  const topLevel = plan.folders.filter((folder) => dropParentPath(folder) === "");
  const files = countLabel(copiedFileCount, "file", "files");
  const summary =
    topLevel.length === 1 && looseFileCount === 0
      ? `${workspacePathInDropTarget(destinationDirectory, topLevel[0]!)}: ${files}`
      : topLevel.length > 0
        ? `${countLabel(topLevel.length, "folder", "folders")}, ${files}`
        : files;
  if (plan.skipped.length === 0) return summary;
  return `${summary} (skipped ${countLabel(plan.skipped.length, "Git or .DS_Store entry", "Git and .DS_Store entries")})`;
}

/**
 * Hook for managing files panel data loading.
 * Loads git changes and file tree data from the active environment.
 * Supports both containerized (Docker) and local (worktree) environments.
 *
 * With a project selected and no environment (the project board, e.g.
 * Coordinator), the panel targets the project's own checkout. Reads go
 * straight to `Project.localPath`; mutations (drops, moves, reverts, deletes,
 * new folders) are applied through the project home environment, which is
 * created on the first mutation, so a dropped file lands in the root checkout
 * and is reported as a change like any other edit.
 * Auto-refreshes every 5 seconds when the panel is open and the document is
 * visible (scheduled by the shared read coordinator).
 *
 * On a current backend the panel also subscribes to the worktree snapshot
 * revisions (subscribe before hydrating, bounded; see
 * `useWorktreeSnapshotRevisions`) and re-reads the file list or tree as soon
 * as the backend announces a revision newer than the one it shows — including
 * list changes that leave the diff counts identical. The 5 s poll stays: it is
 * the only trigger for legacy backends and unwatched targets (containers), and
 * the backend answers it for a quiet watched worktree from valid watched state
 * without rescanning.
 *
 * On a backend with change tracking the Changes tab shows the environment's
 * `environment-net` projection instead (`ChangesView`; the same measurement as
 * the sidebar badge). The projection is event driven, so while it owns the
 * Changes tab the legacy change list is neither polled nor re-read on
 * announcements; an explicit refresh asks the backend for a fenced
 * `changes_refresh`. The file tree (and the change list it highlights from)
 * keeps the behaviour above.
 */
export function useFilesPanel() {
  const selectedEnvironmentId = useUIStore((state) => state.selectedEnvironmentId);
  const selectedProjectId = useUIStore((state) => state.selectedProjectId);
  // The node the panel's target belongs to: its panel state, directory reads
  // and project home ensures are that node's.
  const scope = useNodeScope();
  const filesPanel = scope.store(filesPanelStore);
  // The panel is open for the whole window; its tab is this node's.
  const panelOpen = useFilesPanelChromeStore((state) => state.isOpen);
  const { showsFiles, activeTab } = useFilesPanelStore(
    useShallow((state) => ({
      // Pull request tabs read GitHub, not this target's files: while one is
      // shown the file views are treated as closed and nothing polls.
      showsFiles: isFilesPanelFileTab(state.activeTab),
      activeTab: state.activeTab === "all-files" ? ("all-files" as const) : ("changes" as const),
    })),
  );
  const isOpen = panelOpen && showsFiles;
  // Actions are stable references on the store.
  const { setChanges, setFileTree, setLoadingChanges, setLoadingTree, setTargetBranch } =
    useFilesPanelStore(
      useShallow((state) => ({
        setChanges: state.setChanges,
        setFileTree: state.setFileTree,
        setLoadingChanges: state.setLoadingChanges,
        setLoadingTree: state.setLoadingTree,
        setTargetBranch: state.setTargetBranch,
      })),
    );

  const selectedEnvironment = useEnvironmentStore(
    (state) =>
      (selectedEnvironmentId
        ? state.environments.find((e) => e.id === selectedEnvironmentId)
        : null) ?? null,
  );

  // Project scope: a project is selected without an environment, so the panel
  // shows that project's own checkout.
  const rootProject = useProjectStore((state) =>
    !selectedEnvironmentId && selectedProjectId
      ? (state.projects.find((project) => project.id === selectedProjectId) ?? null)
      : null,
  );
  const isProjectScope = !selectedEnvironmentId && !!rootProject;
  const projectHomeEnvironment = useEnvironmentStore((state) =>
    isProjectScope && rootProject
      ? (state.environments.find(
          (environment) =>
            environment.projectId === rootProject.id &&
            environment.projectHome === true &&
            !environment.deletionRequestedAt,
        ) ?? null)
      : null,
  );
  // The environment whose snapshots and tabs describe what the panel shows.
  const snapshotEnvironmentId = isProjectScope
    ? projectHomeEnvironment?.worktreePath === rootProject?.localPath?.trim()
      ? (projectHomeEnvironment?.id ?? null)
      : null
    : selectedEnvironmentId;
  // Identifies the panel's target even before a project home exists.
  const targetId = isProjectScope
    ? projectRootFilesTargetId(rootProject!.id)
    : selectedEnvironmentId;
  // The backend's change projection for the environment the panel shows.
  // `undefined` on an older backend: the legacy list stays in charge.
  const changeProjection = useEnvironmentChangeProjection(snapshotEnvironmentId);
  const changeResourceKey = changeProjection?.resourceKey ?? null;
  const projectionOwnsChanges = changeResourceKey !== null && activeTab === "changes";

  // Detect environment type and get appropriate identifiers
  const isLocalEnvironment = isProjectScope || selectedEnvironment?.environmentType === "local";
  const containerId = isProjectScope ? null : (selectedEnvironment?.containerId ?? null);
  // Always follow the configured checkout; cached home records may name an old path.
  const worktreePath = isProjectScope
    ? rootProject?.localPath?.trim() || null
    : (selectedEnvironment?.worktreePath ?? null);
  const projectId = isProjectScope ? rootProject!.id : (selectedEnvironment?.projectId ?? null);

  // Local environments are always "available" - they exist or don't exist
  // Container environments need to be running
  const isAvailable = isLocalEnvironment
    ? !!worktreePath
    : selectedEnvironment?.status === "running" && !!containerId;

  // The environment id that authorises a file mutation. In project scope the
  // project home is created on demand.
  const resolveMutationEnvironmentId = useCallback(async (): Promise<string> => {
    if (!isProjectScope) {
      if (!selectedEnvironmentId) throw new Error("The selected environment is not available");
      return selectedEnvironmentId;
    }
    const currentPath = scope
      .store(projectStore)
      .getState()
      .projects.find((project) => project.id === projectId)
      ?.localPath?.trim();
    if (!currentPath || currentPath !== worktreePath)
      throw new Error("The project checkout changed; try the file action again");
    return (await ensureProjectHomeInStore(projectId!, scope)).id;
  }, [isProjectScope, selectedEnvironmentId, projectId, worktreePath, scope]);

  // Prefer the environment's baseline commit: where its branch leaves the branch
  // it targets, else the commit captured when it was created. Older
  // environments fall back to the repository PR base branch, then its default
  // branch. Shared with the sidebar badge so both report the same numbers.
  // Selected narrowly: `config.repositories[id]` is a stored object with a
  // stable reference, so this only rerenders when that repo's config changes.
  const repoConfig = useConfigStore(
    (state) => (projectId ? state.config.repositories[projectId] : null) ?? null,
  );
  const comparisonRef = resolveComparisonRef(
    environmentBaselineCommit(isProjectScope ? projectHomeEnvironment : selectedEnvironment),
    repoConfig,
  );
  const environmentSnapshotKey = [
    targetId ?? "",
    containerId ?? "",
    worktreePath ?? "",
    comparisonRef,
  ].join("\0");

  // Track loading state for changes and tree separately to allow concurrent loads
  // of different data types while preventing duplicate requests of the same type
  const loadingChangesRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const loadingTreeRef = useRef<{
    key: string;
    token: symbol;
    promise: Promise<void>;
  } | null>(null);
  const activeSnapshotKeyRef = useRef(environmentSnapshotKey);
  // The tree the combined poll last published (network-bytes 2014).
  const polledTreeRef = useRef<backend.FileNode[] | null>(null);
  // Published at commit, before any effect below starts a read for the new key
  // and before the browser paints. The panel state holds one environment's
  // view at a time and keeps a few others (plan item 2003): showing a key
  // restores its last tree and changes, or nothing, so one environment's tree
  // is never drawn for another and a known tree is drawn without a spinner.
  // Only reads for the current key publish their result.
  useLayoutEffect(() => {
    activeSnapshotKeyRef.current = environmentSnapshotKey;
    const state = filesPanel.getState();
    state.showFilesView(environmentSnapshotKey);
    state.setLoadingChanges(false);
    state.setLoadingTree(false);
  }, [environmentSnapshotKey, filesPanel]);
  const [fileActionPending, setFileActionPending] = useState<string | null>(null);
  // Owner stamps of the list and tree the panel last applied (state, so an
  // announcement that raced an in-flight read is re-checked when it lands).
  const [appliedChangesView, setAppliedChangesView] = useState<AppliedView | null>(null);
  const [appliedTreeView, setAppliedTreeView] = useState<AppliedView | null>(null);
  const recordView = useCallback(
    (view: "changes" | "tree", key: string, stamp: WorktreeReadStamp | undefined) => {
      if (!stamp) return;
      const update = (previous: AppliedView | null) =>
        previous?.key === key && sameStamp(previous.stamp, stamp) ? previous : { key, stamp };
      if (view === "changes") setAppliedChangesView(update);
      else setAppliedTreeView(update);
    },
    [],
  );

  // Digest of the last snapshot written to the store, per data type, kept in
  // the store beside the value it describes (so it survives the panel closing
  // and an environment switch). The 5s auto-refresh nearly always returns
  // identical data; comparing a cheap digest lets those ticks skip the store
  // write (and the rerender it causes). The skip is only taken while the store
  // still holds exactly what was written with it, so an outside write to the
  // store can never be masked by a stale digest.
  const knownChangesDigest = useCallback(
    (key: string): string | undefined => {
      const state = filesPanel.getState();
      return state.fileSubtreeKey === key && state.changesDigest?.of === state.changes
        ? state.changesDigest.value
        : undefined;
    },
    [filesPanel],
  );
  const knownTreeDigest = useCallback(
    (key: string): string | undefined => {
      const state = filesPanel.getState();
      return state.fileSubtreeKey === key && state.fileTreeDigest?.of === state.fileTree
        ? state.fileTreeDigest.value
        : undefined;
    },
    [filesPanel],
  );

  const publishChanges = useCallback(
    (key: string, changes: backend.GitFileChange[], serverDigest?: string) => {
      // Another key's view is shown: this answer has nowhere to go.
      if (filesPanel.getState().fileSubtreeKey !== key) return;
      const digest = serverDigest ?? JSON.stringify(changes);
      if (knownChangesDigest(key) === digest) return;
      setChanges(changes, digest);
    },
    [filesPanel, knownChangesDigest, setChanges],
  );

  const publishFileTree = useCallback(
    (key: string, tree: backend.FileNode[], serverDigest?: string) => {
      if (filesPanel.getState().fileSubtreeKey !== key) return;
      const digest = serverDigest ?? JSON.stringify(tree);
      if (knownTreeDigest(key) === digest) return;
      setFileTree(tree, digest);
    },
    [filesPanel, knownTreeDigest, setFileTree],
  );

  // Store the target branch so other components can access it
  useEffect(() => {
    setTargetBranch(comparisonRef);
  }, [comparisonRef, setTargetBranch]);

  // Load git changes from environment (silent mode for auto-refresh)
  const loadChanges = useCallback(
    (silent = false, options?: backend.SnapshotReadOptions): Promise<void> => {
      if (!isAvailable) {
        filesPanel.getState().forgetFilesView(environmentSnapshotKey);
        return Promise.resolve();
      }

      // Reuse an in-flight snapshot request instead of overlapping it.
      if (loadingChangesRef.current?.key === environmentSnapshotKey) {
        return loadingChangesRef.current.promise;
      }

      // Only show loading indicator on manual refresh, not auto-refresh
      if (!silent) {
        setLoadingChanges(true);
      }

      const request = (async () => {
        try {
          // Compare against the environment creation commit when available.
          let snapshot: backend.ConditionalSnapshot<backend.GitFileChange[]> = {
            unchanged: false,
            digest: "",
            value: [],
          };
          const knownDigest = knownChangesDigest(environmentSnapshotKey);
          if (isLocalEnvironment && worktreePath) {
            snapshot = await backendForScope(scope).getLocalGitStatusSnapshot(
              worktreePath,
              comparisonRef,
              knownDigest,
              ...readOptionArgs(options),
            );
          } else if (containerId) {
            snapshot = await backendForScope(scope).getGitStatusSnapshot(
              containerId,
              comparisonRef,
              knownDigest,
              ...readOptionArgs(options),
            );
          }
          if (activeSnapshotKeyRef.current === environmentSnapshotKey) {
            recordView("changes", environmentSnapshotKey, snapshot.view);
          }
          if (
            !snapshot.unchanged &&
            snapshot.value &&
            activeSnapshotKeyRef.current === environmentSnapshotKey
          ) {
            publishChanges(environmentSnapshotKey, snapshot.value, snapshot.digest);
          }
        } catch (err) {
          log.error("git-changes.load-failed", { error: formatLogError(err) });
          // Only clear on non-silent (manual) refresh to avoid flickering
          if (!silent && activeSnapshotKeyRef.current === environmentSnapshotKey) {
            publishChanges(environmentSnapshotKey, []);
          }
        } finally {
          if (!silent && activeSnapshotKeyRef.current === environmentSnapshotKey) {
            setLoadingChanges(false);
          }
        }
      })();
      const inFlight = { key: environmentSnapshotKey, promise: request };
      loadingChangesRef.current = inFlight;
      void request.finally(() => {
        if (loadingChangesRef.current === inFlight) {
          loadingChangesRef.current = null;
        }
      });
      return request;
    },
    [
      scope,
      filesPanel,
      isAvailable,
      isLocalEnvironment,
      worktreePath,
      containerId,
      comparisonRef,
      environmentSnapshotKey,
      knownChangesDigest,
      publishChanges,
      recordView,
      setLoadingChanges,
    ],
  );

  // Load file tree from environment (silent mode for auto-refresh)
  const loadFileTree = useCallback(
    (silent = false, options?: backend.SnapshotReadOptions): Promise<void> => {
      if (!isAvailable) {
        filesPanel.getState().forgetFilesView(environmentSnapshotKey);
        return Promise.resolve();
      }

      // Reuse an in-flight snapshot request instead of overlapping it.
      if (!silent) setLoadingTree(true);
      const pending = loadingTreeRef.current;
      if (pending?.key === environmentSnapshotKey) return pending.promise;

      const token = Symbol();
      const request = (async () => {
        let snapshot: backend.ConditionalSnapshot<backend.FileNode[]>;
        const knownDigest = knownTreeDigest(environmentSnapshotKey);
        // The root and the expanded directories only (PL-6c): any other
        // directory comes back unloaded and is read when it is expanded.
        const treeOptions: backend.FileTreeReadOptions = {
          ...options,
          expandedPaths: expandedTreeReadPaths(filesPanel.getState().expandedFolders),
        };
        if (isLocalEnvironment && worktreePath) {
          snapshot = await backendForScope(scope).getLocalFileTreeSnapshot(
            worktreePath,
            knownDigest,
            treeOptions,
          );
        } else if (containerId) {
          snapshot = await backendForScope(scope).getFileTreeSnapshot(
            containerId,
            knownDigest,
            treeOptions,
          );
        } else {
          return;
        }
        if (
          loadingTreeRef.current?.token !== token ||
          activeSnapshotKeyRef.current !== environmentSnapshotKey
        )
          return;
        recordView("tree", environmentSnapshotKey, snapshot.view);
        if (!snapshot.unchanged && snapshot.value) {
          publishFileTree(environmentSnapshotKey, snapshot.value, snapshot.digest);
        }
      })().catch((err: unknown) => {
        log.error("file-tree.load-failed", { error: formatLogError(err) });
        if (
          loadingTreeRef.current?.token === token &&
          activeSnapshotKeyRef.current === environmentSnapshotKey
        ) {
          const state = filesPanel.getState();
          if (!state.hasFileTree) state.setTreeLoadFailed(true);
        }
      });
      const inFlight = { key: environmentSnapshotKey, token, promise: request };
      loadingTreeRef.current = inFlight;
      void request.finally(() => {
        if (loadingTreeRef.current === inFlight) {
          loadingTreeRef.current = null;
          if (activeSnapshotKeyRef.current === environmentSnapshotKey) setLoadingTree(false);
        }
      });
      return request;
    },
    [
      scope,
      filesPanel,
      isAvailable,
      isLocalEnvironment,
      worktreePath,
      containerId,
      environmentSnapshotKey,
      knownTreeDigest,
      publishFileTree,
      recordView,
      setLoadingTree,
    ],
  );

  const loadFolder = useCallback(
    (directory: string, reload: boolean): Promise<void> =>
      loadFileSubtree(scope, environmentSnapshotKey, directory, reload, async (knownDigest) => {
        if (isLocalEnvironment && worktreePath) {
          return backendForScope(scope).getLocalFileSubtreeSnapshot(
            worktreePath,
            directory,
            knownDigest,
            true,
          );
        }
        return containerId
          ? backendForScope(scope).getFileSubtreeSnapshot(containerId, directory, knownDigest, true)
          : null;
      }),
    [scope, isLocalEnvironment, worktreePath, containerId, environmentSnapshotKey],
  );

  // Subtrees are outside the bounded snapshot's digest. Refresh every visible
  // loaded, failed or pending directory, even when that digest is unchanged.
  // Each read carries its own directory's digest, so an unchanged one returns
  // no contents and leaves the merged tree alone. A loaded directory the tree
  // now lists in full (expanded since, so the tree read carries it) is
  // skipped: its subtree is no longer grafted.
  const reloadFolders = useCallback(async () => {
    const state = filesPanel.getState();
    if (state.fileSubtreeKey !== environmentSnapshotKey) return;
    const visible = new Set(
      expandedDirectories(
        mergeFileSubtrees(state.fileTree, state.fileSubtrees),
        new Set(state.expandedFolders),
      ),
    );
    const directories = new Set([
      ...Object.keys(state.fileSubtrees).filter(
        (path) => !listsDirectoryInFull(state.fileTree, path),
      ),
      ...state.failedFolders,
      ...state.loadingFolders,
    ]);
    await Promise.all(
      [...directories].filter((path) => visible.has(path)).map((path) => loadFolder(path, true)),
    );
  }, [environmentSnapshotKey, filesPanel, loadFolder]);

  // While the tree is shown, read every expanded directory the bounded tree
  // left truncated, including ones expanded in an earlier session or revealed
  // by another directory read. A new tree re-reads the directories read so far.
  const showsTree = isOpen && isAvailable && activeTab === "all-files";
  useEffect(() => {
    if (!showsTree) return;
    let seen: FilesPanelTreeInputs | null = null;
    const sync = () => {
      const state = filesPanel.getState();
      const inputs: FilesPanelTreeInputs = {
        fileTree: state.fileTree,
        fileSubtrees: state.fileSubtrees,
        expandedFolders: state.expandedFolders,
        failedFolders: state.failedFolders,
      };
      if (seen && sameTreeInputs(seen, inputs)) return;
      const treeChanged = seen !== null && seen.fileTree !== inputs.fileTree;
      seen = inputs;
      if (treeChanged && inputs.fileTree !== polledTreeRef.current) void reloadFolders();
      const tree = mergeFileSubtrees(state.fileTree, state.fileSubtrees);
      for (const directory of expandedTruncatedDirectories(tree, new Set(state.expandedFolders))) {
        void loadFolder(directory, false);
      }
    };
    sync();
    return filesPanel.subscribe(sync);
  }, [showsTree, filesPanel, loadFolder, reloadFolders]);

  // Asks the backend for a fenced refresh of the environment projection; the
  // settled projection (or the later event) updates every view of it.
  const refreshChangeProjection = useCallback(
    async (showLoading: boolean): Promise<boolean> => {
      if (!changeResourceKey) return false;
      if (showLoading) setLoadingChanges(true);
      try {
        const projections = scope.store(changeProjectionStore);
        const result = await backendForScope(scope).refreshChanges(changeResourceKey);
        if (result.kind === "settled" && isChangeProjection(result.projection)) {
          projections.getState().applyProjection(result.projection);
          return true;
        }
      } catch (err) {
        log.error("changes.refresh-failed", { error: formatLogError(err) });
      } finally {
        if (showLoading && activeSnapshotKeyRef.current === environmentSnapshotKey) {
          setLoadingChanges(false);
        }
      }
      return false;
    },
    [changeResourceKey, environmentSnapshotKey, scope, setLoadingChanges],
  );

  // Load data for the active tab, showing the loading indicator. Joins an
  // equivalent snapshot request already in flight.
  const loadVisible = useCallback(
    (options?: backend.SnapshotReadOptions) => {
      if (projectionOwnsChanges) {
        // The projection subscription keeps the rows current; only an
        // explicit refresh asks the backend for a new pass.
        return options?.refresh ? refreshChangeProjection(true) : Promise.resolve();
      }
      if (activeTab === "changes") {
        return loadChanges(false, options);
      } else {
        return Promise.all([loadFileTree(false, options), loadChanges(false, options)]).then(
          () => undefined,
        );
      }
    },
    [activeTab, loadChanges, loadFileTree, projectionOwnsChanges, refreshChangeProjection],
  );

  // The All files tick as one request (network-bytes 2014): the tree, the
  // status and every grafted directory, `unchanged` when nothing moved. It
  // holds both read slots while it runs, so a read started meanwhile joins it
  // and an explicit refresh waits for it before observing afresh. Resolves
  // false when the node cannot answer it; the tick then reads separately.
  const pollAllFiles = useCallback(async (): Promise<boolean> => {
    if (!isAvailable || loadingTreeRef.current || loadingChangesRef.current) return false;
    const key = environmentSnapshotKey;
    const token = Symbol();
    const poll = pollFilesPanel(
      scope,
      {
        key,
        containerId: isLocalEnvironment ? null : containerId,
        worktreePath: isLocalEnvironment ? worktreePath : null,
        comparisonRef,
      },
      {
        knownTreeDigest,
        knownChangesDigest,
        isCurrent: () =>
          activeSnapshotKeyRef.current === key && loadingTreeRef.current?.token === token,
        recordView,
        publishFileTree: (treeKey, tree, digest) => {
          // Its directories came in the same answer: no separate re-read.
          polledTreeRef.current = tree;
          publishFileTree(treeKey, tree, digest);
        },
        publishChanges,
      },
    ).catch((err: unknown) => {
      log.error("files-panel.poll-failed", { error: formatLogError(err) });
      return false;
    });
    const promise = poll.then(() => undefined);
    loadingTreeRef.current = { key, token, promise };
    loadingChangesRef.current = { key, promise };
    try {
      const handled = await poll;
      // A failed poll from a previous target must not start separate reads
      // through callbacks that still refer to that target.
      return handled || activeSnapshotKeyRef.current !== key;
    } finally {
      if (loadingTreeRef.current?.token === token) {
        loadingTreeRef.current = null;
        if (activeSnapshotKeyRef.current === key) setLoadingTree(false);
      }
      if (loadingChangesRef.current?.promise === promise) loadingChangesRef.current = null;
    }
  }, [
    scope,
    isAvailable,
    environmentSnapshotKey,
    isLocalEnvironment,
    containerId,
    worktreePath,
    comparisonRef,
    knownTreeDigest,
    knownChangesDigest,
    recordView,
    publishFileTree,
    publishChanges,
    setLoadingTree,
  ]);

  // Silent refresh for auto-refresh (no loading indicator)
  const silentRefresh = useCallback(async () => {
    if (projectionOwnsChanges) return;
    if (activeTab === "changes") {
      await loadChanges(true);
      return;
    }
    if (await pollAllFiles()) return;
    await Promise.all([loadFileTree(true), loadChanges(true)]).then(reloadFolders);
  }, [activeTab, loadChanges, loadFileTree, pollAllFiles, projectionOwnsChanges, reloadFolders]);

  // The 5 s auto-refresh is owned by the shared read coordinator: one timer
  // per environment/tab key, paused while the document is hidden,
  // reconciled once on return. The store is global, so equivalent mounts
  // share one read. The open/tab/target read below and post-mutation reads
  // stay direct.
  const targetWatched = useWorktreeSnapshotStore((state) =>
    snapshotEnvironmentId ? state.entries.get(snapshotEnvironmentId)?.watched === true : false,
  );
  const filesRead = useCoordinatedRead({
    key: { resource: "files-panel", target: environmentSnapshotKey, options: activeTab },
    enabled: isAvailable,
    readOnSubscribe: false,
    // Not while the event-driven projection owns the Changes tab.
    demand: {
      active: isOpen && isAvailable && !projectionOwnsChanges,
      intervalMs: AUTO_REFRESH_INTERVAL,
      // With data saving on: a watched worktree announces every revision, so
      // its poll only backstops; an unwatched target has only the poll.
      dataSaving: {
        quietBackoffMs: targetWatched
          ? FILES_PANEL_DATA_SAVING_BACKOFF_MS
          : FILES_PANEL_DATA_SAVING_UNWATCHED_BACKOFF_MS,
      },
    },
    read: async (context) => {
      if (!context.explicit) return silentRefresh();
      // An explicit refresh needs a post-click observation, so it must not
      // join a snapshot request that started earlier — here or in the
      // backend, which the refresh flag asks for a scan after the click.
      await Promise.all([loadingChangesRef.current?.promise, loadingTreeRef.current?.promise]);
      await loadVisible({ refresh: true });
      if (activeTab === "all-files") await reloadFolders();
    },
  });
  const refreshExplicitly = filesRead.refresh;
  const noteFilesActivity = filesRead.noteActivity;
  // Manual refresh shows the loading indicator and always reads afresh.
  const refresh = useCallback(async () => {
    await refreshExplicitly();
  }, [refreshExplicitly]);

  const refreshAllFilesData = useCallback(
    async (removal?: number) => {
      // First drain snapshot requests that could predate the mutation.
      if (activeSnapshotKeyRef.current === environmentSnapshotKey) {
        noteFilesActivity();
        await Promise.all([loadChanges(true), loadFileTree(true)]);
      }
      const active = activeSnapshotKeyRef.current === environmentSnapshotKey;
      if (!active && removal === undefined) return;

      // A fenced observation can settle a removal even after switching away.
      // Arbitrary projection events, including failed scans, cannot release it.
      const observation = refreshChangeProjection(false);
      if (active) await Promise.all([loadChanges(true), loadFileTree(true), reloadFolders()]);
      if (removal === undefined) return;
      const release = () => filesPanel.getState().releaseOptimisticRemoval(removal);
      if (!changeResourceKey) {
        release();
        return;
      }
      const timer = setTimeout(release, OPTIMISTIC_REMOVAL_PROJECTION_WAIT_MS);
      void observation.then((settled) => {
        if (!settled) return;
        clearTimeout(timer);
        release();
      });
    },
    [
      changeResourceKey,
      environmentSnapshotKey,
      filesPanel,
      loadChanges,
      loadFileTree,
      noteFilesActivity,
      refreshChangeProjection,
      reloadFolders,
    ],
  );

  const revertFile = useCallback(
    async (filePath: string) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      setFileActionPending(filePath);
      // The confirmed row leaves the list at once (ui-performance 2006,
      // FB-10c); the revert itself stays the backend's, and a failure brings
      // the row back.
      const removal = filesPanel.getState().hideFilesOptimistically({
        key: environmentSnapshotKey,
        paths: [filePath],
        fromTree: false,
      });
      try {
        const environmentId = await resolveMutationEnvironmentId();
        if (isLocalEnvironment && worktreePath) {
          await backendForScope(scope).revertLocalFile(environmentId, filePath, comparisonRef);
        } else if (containerId) {
          await backendForScope(scope).revertContainerFile(environmentId, filePath, comparisonRef);
        }
        await refreshAllFilesData(removal);
        toast.success("File reverted", { description: filePath });
      } catch (error) {
        filesPanel.getState().releaseOptimisticRemoval(removal);
        const message = error instanceof Error ? error.message : String(error);
        toast.error("Failed to revert file", { description: message });
        throw error;
      } finally {
        setFileActionPending(null);
      }
    },
    [
      scope,
      filesPanel,
      environmentSnapshotKey,
      isAvailable,
      targetId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      containerId,
      comparisonRef,
      refreshAllFilesData,
    ],
  );

  const deleteFile = useCallback(
    async (filePath: string | string[], options: { target?: "file" | "folder" } = {}) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      const paths = Array.isArray(filePath) ? [...new Set(filePath)] : [filePath];
      if (paths.length === 0) return;
      // The backend removes a folder recursively through the same command;
      // only the wording and the tree state it leaves behind differ.
      const noun = options.target === "folder" ? "folder" : "file";
      const failureTitle =
        paths.length === 1 ? `Failed to delete ${noun}` : `Failed to delete ${noun}s`;

      setFileActionPending(paths[0]!);
      // As for a revert: the rows leave the views at once, and whichever
      // deletes fail come back (FB-10c).
      const removal = filesPanel.getState().hideFilesOptimistically({
        key: environmentSnapshotKey,
        paths,
        fromTree: true,
      });
      let releasedOnSuccess = false;
      const completedPaths: string[] = [];
      const failures: Array<{ path: string; message: string }> = [];
      try {
        const environmentId = await resolveMutationEnvironmentId().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          toast.error(failureTitle, { description: message });
          throw error;
        });
        // Attempt every path even if one fails, so a single collision cannot
        // abandon the rest of the selection and a retry only has to target the
        // paths that actually failed.
        for (const path of paths) {
          try {
            if (isLocalEnvironment && worktreePath) {
              await backendForScope(scope).deleteLocalFile(environmentId, path);
            } else if (containerId) {
              await backendForScope(scope).deleteContainerFile(environmentId, path);
            }
            completedPaths.push(path);
          } catch (error) {
            failures.push({
              path,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (completedPaths.length > 0 || options.target === "folder") {
          if (
            options.target === "folder" &&
            activeSnapshotKeyRef.current === environmentSnapshotKey &&
            filesPanel.getState().fileSubtreeKey === environmentSnapshotKey
          ) {
            // Forget the deleted branch's expanded subtrees so a stale read of
            // it cannot be merged back into the refreshed tree.
            const { setFolderExpanded } = filesPanel.getState();
            for (const path of completedPaths) setFolderExpanded(path, false);
          }
          // A rejected recursive operation may already have changed the tree
          // or index (for example an I/O failure after git rm).
          await refreshAllFilesData(failures.length === 0 ? removal : undefined);
        }

        if (failures.length === 0) {
          releasedOnSuccess = true;
          if (paths.length === 1) {
            toast.success(noun === "folder" ? "Folder deleted" : "File deleted", {
              description: paths[0],
            });
          } else {
            toast.success(`${noun === "folder" ? "Folders" : "Files"} deleted`, {
              description: `${paths.length} ${noun}s`,
            });
          }
          return;
        }

        const message = formatBatchFailure(
          completedPaths.length,
          paths.length,
          failures[0]!.message,
        );
        toast.error(failureTitle, { description: message });
        throw new FileBatchActionError(message, {
          remainingPaths: failures.map((failure) => failure.path),
          completedPaths,
        });
      } finally {
        // A delete that fully succeeded is released above; otherwise this
        // brings back whatever failed (the refresh already holds the survivors).
        if (!releasedOnSuccess) filesPanel.getState().releaseOptimisticRemoval(removal);
        setFileActionPending(null);
      }
    },
    [
      scope,
      isAvailable,
      targetId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      containerId,
      refreshAllFilesData,
      environmentSnapshotKey,
      filesPanel,
    ],
  );

  const moveFile = useCallback(
    async (sourcePath: string | string[], destinationDirectory: string) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      const sourcePaths = Array.isArray(sourcePath) ? [...new Set(sourcePath)] : [sourcePath];
      if (sourcePaths.length === 0) return;

      const openTabs = snapshotEnvironmentId
        ? scope.store(paneLayoutStore).getState().getAllTabs(snapshotEnvironmentId)
        : [];
      const openPaths = sourcePaths.filter((path) =>
        openTabs.some((tab) => tab.type === "file" && tab.fileData?.filePath === path),
      );
      if (openPaths.length > 0) {
        const error = new Error(
          openPaths.length === 1
            ? "Close the file's editor tab before moving it"
            : "Close the selected files' editor tabs before moving them",
        );
        toast.error(
          openPaths.length === 1 ? "Cannot move an open file" : "Cannot move open files",
          {
            description: error.message,
          },
        );
        throw error;
      }

      const conflicts = findWorkspaceMoveConflicts(sourcePaths, destinationDirectory);
      if (conflicts.length > 0) {
        const error = new Error(
          `Two or more selected files would be moved to ${conflicts.join(", ")}. Rename or deselect one before moving.`,
        );
        toast.error("Cannot move files", { description: error.message });
        throw error;
      }

      setFileActionPending(sourcePaths[0]!);
      const destinations: string[] = [];
      const completedPaths: string[] = [];
      const failures: Array<{ path: string; message: string }> = [];
      try {
        const environmentId = await resolveMutationEnvironmentId().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          toast.error(sourcePaths.length === 1 ? "Failed to move file" : "Failed to move files", {
            description: message,
          });
          throw error;
        });
        // Attempt every path even if one fails so a retry targets only the
        // paths that did not move.
        for (const path of sourcePaths) {
          try {
            const destination =
              isLocalEnvironment && worktreePath
                ? await backendForScope(scope).moveLocalFile(
                    environmentId,
                    path,
                    destinationDirectory,
                  )
                : await backendForScope(scope).moveContainerFile(
                    environmentId,
                    path,
                    destinationDirectory,
                  );
            destinations.push(destination);
            completedPaths.push(path);
          } catch (error) {
            failures.push({
              path,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (completedPaths.length > 0) {
          await refreshAllFilesData();
        }

        if (failures.length === 0) {
          if (sourcePaths.length === 1) {
            toast.success("File moved", { description: destinations[0] });
          } else {
            toast.success("Files moved", { description: `${sourcePaths.length} files` });
          }
          return;
        }

        const message = formatBatchFailure(
          completedPaths.length,
          sourcePaths.length,
          failures[0]!.message,
        );
        toast.error(sourcePaths.length === 1 ? "Failed to move file" : "Failed to move files", {
          description: message,
        });
        throw new FileBatchActionError(message, {
          remainingPaths: failures.map((failure) => failure.path),
          completedPaths,
        });
      } finally {
        setFileActionPending(null);
      }
    },
    [
      isAvailable,
      targetId,
      scope,
      snapshotEnvironmentId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      refreshAllFilesData,
    ],
  );

  const renameFile = useCallback(
    async (filePath: string, newName: string, options: { target?: "file" | "folder" } = {}) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      // The backend renames a folder through the same command; only the
      // open-tab guard, the expanded tree state and the wording differ.
      const isFolder = options.target === "folder";
      const noun = isFolder ? "folder" : "file";
      const inRenamedBranch = (candidate: string) =>
        candidate === filePath || (isFolder && candidate.startsWith(`${filePath}/`));

      setFileActionPending(filePath);
      try {
        const openTabs = snapshotEnvironmentId
          ? scope.store(paneLayoutStore).getState().getAllTabs(snapshotEnvironmentId)
          : [];
        if (
          openTabs.some(
            (tab) =>
              tab.type === "file" &&
              tab.fileData?.filePath !== undefined &&
              inRenamedBranch(tab.fileData.filePath),
          )
        ) {
          throw new Error(
            isFolder
              ? "Close the editor tabs of files in this folder before renaming it"
              : "Close the file's editor tab before renaming it",
          );
        }
        const environmentId = await resolveMutationEnvironmentId();
        let renamed: string;
        try {
          renamed =
            isLocalEnvironment && worktreePath
              ? await backendForScope(scope).renameLocalFile(environmentId, filePath, newName, noun)
              : await backendForScope(scope).renameContainerFile(
                  environmentId,
                  filePath,
                  newName,
                  noun,
                );
        } catch (error) {
          // A case-only rename may have staged the file before failing. Refresh
          // both snapshots even on failure so any recovery file is visible.
          // A refresh failure must not hide the mutation's recovery message.
          await refreshAllFilesData().catch(() => undefined);
          throw error;
        }
        if (
          isFolder &&
          activeSnapshotKeyRef.current === environmentSnapshotKey &&
          filesPanel.getState().fileSubtreeKey === environmentSnapshotKey
        ) {
          // Keep the renamed branch open the way it was, and forget the old
          // branch's subtrees so a stale read cannot be merged back.
          const { expandedFolders, setFolderExpanded } = filesPanel.getState();
          const expandedInBranch = expandedFolders.filter(inRenamedBranch);
          for (const path of expandedInBranch) setFolderExpanded(path, false);
          for (const path of expandedInBranch) {
            setFolderExpanded(`${renamed}${path.slice(filePath.length)}`, true);
          }
        }
        await refreshAllFilesData();
        toast.success(isFolder ? "Folder renamed" : "File renamed", { description: renamed });
        return renamed;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error(`Failed to rename ${noun}`, { description: message });
        throw error;
      } finally {
        setFileActionPending(null);
      }
    },
    [
      isAvailable,
      targetId,
      scope,
      snapshotEnvironmentId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      refreshAllFilesData,
      environmentSnapshotKey,
      filesPanel,
    ],
  );

  const createFolder = useCallback(
    async (parentDirectory: string, folderName: string) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      const pendingKey = `${parentDirectory}\0${folderName}`;
      setFileActionPending(pendingKey);
      try {
        const environmentId = await resolveMutationEnvironmentId();
        const created =
          isLocalEnvironment && worktreePath
            ? await backendForScope(scope).createLocalFolder(
                environmentId,
                parentDirectory,
                folderName,
              )
            : await backendForScope(scope).createContainerFolder(
                environmentId,
                parentDirectory,
                folderName,
              );
        await refreshAllFilesData();
        toast.success("Folder created", { description: created });
        return created;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error("Failed to create folder", { description: message });
        throw error;
      } finally {
        setFileActionPending(null);
      }
    },
    [
      scope,
      isAvailable,
      targetId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      refreshAllFilesData,
    ],
  );

  const createFile = useCallback(
    async (parentDirectory: string, fileName: string) => {
      if (!isAvailable || !targetId) {
        throw new Error("The selected environment is not available");
      }

      const pendingKey = `${parentDirectory}\0${fileName}`;
      setFileActionPending(pendingKey);
      try {
        const environmentId = await resolveMutationEnvironmentId();
        const created =
          isLocalEnvironment && worktreePath
            ? await backendForScope(scope).createLocalFile(environmentId, parentDirectory, fileName)
            : await backendForScope(scope).createContainerFile(
                environmentId,
                parentDirectory,
                fileName,
              );
        await refreshAllFilesData();
        toast.success("File created", { description: created });
        return created;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error("Failed to create file", { description: message });
        throw error;
      } finally {
        setFileActionPending(null);
      }
    },
    [
      scope,
      isAvailable,
      targetId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      refreshAllFilesData,
    ],
  );

  const copyExternalFiles = useCallback(
    async (
      files: File[],
      destinationDirectory: string,
      folders: readonly DroppedDirectoryEntry[] = [],
    ) => {
      const failureTitle = externalCopyFailureTitle(files.length, folders.length);
      if (!isAvailable || !targetId) {
        const error = new Error("The selected environment is not available");
        toast.error(failureTitle, { description: error.message });
        throw error;
      }
      if (files.length === 0 && folders.length === 0) return;
      if (files.length > MAX_EXTERNAL_FILE_DROP_COUNT) {
        const error = new Error(`Drop up to ${MAX_EXTERNAL_FILE_DROP_COUNT} files at a time`);
        toast.error("Too many files", { description: error.message });
        throw error;
      }
      const oversized = files.find((file) => file.size > MAX_EXTERNAL_FILE_DROP_BYTES);
      if (oversized) {
        const error = new Error(`${oversized.name} exceeds the 8 MB file limit`);
        toast.error("File too large", { description: error.message });
        throw error;
      }

      setFileActionPending(`copy\0${destinationDirectory}`);
      let progressToastId: string | number | undefined;
      let failureReported = false;
      const encodeFile = async (file: File) =>
        encodeBytesAsBase64(new Uint8Array(await file.arrayBuffer()));
      const withProgressToast = <T extends object>(options: T) =>
        progressToastId === undefined ? options : { ...options, id: progressToastId };
      try {
        const api = backendForScope(scope);
        if (folders.length === 0) {
          const environmentId = await resolveMutationEnvironmentId();
          const completedPaths: string[] = [];
          const remainingPaths: string[] = [];
          let firstFailure = "";
          for (const file of files) {
            try {
              completedPaths.push(
                await api.copyExternalFile(
                  environmentId,
                  destinationDirectory,
                  file.name,
                  await encodeFile(file),
                ),
              );
            } catch (error) {
              remainingPaths.push(file.name);
              firstFailure ||= error instanceof Error ? error.message : String(error);
            }
          }
          if (completedPaths.length > 0) await refreshAllFilesData();
          if (remainingPaths.length > 0) {
            throw new FileBatchActionError(
              formatBatchFailure(completedPaths.length, files.length, firstFailure),
              { remainingPaths, completedPaths },
            );
          }
          toast.success(files.length === 1 ? "File copied" : "Files copied", {
            description: files.length === 1 ? completedPaths[0] : `${completedPaths.length} files`,
          });
          return;
        }

        const looseFiles = files.filter((file) => !skipLooseDropFile(file));
        const plan = await planExternalFolderCopy(folders, {
          initialEntries: files.length,
          initialBytes: looseFiles.reduce((bytes, file) => bytes + file.size, 0),
        });
        for (const file of files) {
          if (skipLooseDropFile(file)) plan.skipped.push(file.name);
        }
        const oversizedInFolder = plan.files.find(
          ({ file }) => file.size > MAX_EXTERNAL_FILE_DROP_BYTES,
        );
        if (oversizedInFolder) {
          const error = new Error(`${oversizedInFolder.path} exceeds the 8 MB file limit`);
          toast.error("File too large", { description: error.message });
          failureReported = true;
          throw error;
        }
        const duplicates = duplicateDropPaths([
          ...looseFiles.map((file) => file.name),
          ...plan.folders,
          ...plan.files.map(({ path }) => path),
        ]);
        if (duplicates.length > 0) {
          throw new Error(
            `Multiple dropped items have the same destination: ${duplicates.join(", ")}`,
          );
        }
        if (plan.folders.length === 0 && looseFiles.length === 0) {
          toast.info("No items copied", {
            description: `Skipped ${countLabel(plan.skipped.length, "Git or .DS_Store entry", "Git and .DS_Store entries")}`,
          });
          return;
        }
        const totalFiles = looseFiles.length + plan.files.length;
        const totalFolders = plan.folders.length;
        const topLevel = plan.folders.filter((folder) => dropParentPath(folder) === "");
        // An entirely unreadable drop is still a failure without provisioning a workspace.
        if (
          looseFiles.length === 0 &&
          topLevel.every((root) =>
            plan.failures.some(({ name }) => name === root || name.startsWith(`${root}/`)),
          )
        ) {
          const message = plan.failures.map(({ message }) => message).join("\n");
          throw new FileBatchActionError(message, {
            completedPaths: [],
            remainingPaths: [
              ...new Set([
                ...plan.folders,
                ...plan.files.map(({ path }) => path),
                ...plan.failures.map(({ name }) => name),
              ]),
            ],
          });
        }

        const environmentId = await resolveMutationEnvironmentId();
        const target = isLocalEnvironment
          ? { kind: "local" as const, identity: worktreePath! }
          : { kind: "container" as const, identity: containerId! };
        let preparedFiles = 0;
        const reportProgress = () => {
          progressToastId = toast.loading(
            folders.length === 1 ? "Copying folder…" : "Copying folders…",
            withProgressToast({ description: `${preparedFiles} of ${totalFiles} files prepared` }),
          );
        };
        reportProgress();
        const outcome = await executeExternalFolderDrop(
          plan,
          looseFiles,
          destinationDirectory,
          (action) => api.importExternalEntry({ environmentId, target, action }),
          encodeFile,
          () => {
            preparedFiles += 1;
            reportProgress();
          },
        );
        if (outcome.completedPaths.length > 0) await refreshAllFilesData();
        if (outcome.failures.length > 0) {
          const [first] = outcome.failures;
          const description = [
            `${outcome.copiedFiles} of ${totalFiles} files copied. ${outcome.copiedFolders} of ${totalFolders} folders copied.`,
            first,
            ...outcome.cleanupFailures,
            "Drop the remaining items again to retry.",
          ].join(" ");
          throw new FileBatchActionError(description, outcome);
        }
        const title = topLevel.length
          ? externalCopySuccessTitle(looseFiles.length, topLevel.length)
          : looseFiles.length === 1
            ? "File copied"
            : "Files copied";
        toast.success(
          title,
          withProgressToast({
            description: externalFolderCopySummary(
              destinationDirectory,
              plan,
              looseFiles.length,
              outcome.copiedFiles,
            ),
          }),
        );
      } catch (error) {
        if (!failureReported) {
          const message = error instanceof Error ? error.message : String(error);
          const title = error instanceof ExternalDropLimitError ? "Folder too large" : failureTitle;
          if (error instanceof FileBatchActionError) {
            toast.error(title, withProgressToast({ description: message }));
          } else {
            if (progressToastId !== undefined) toast.dismiss(progressToastId);
            toast.error(title, { description: message });
          }
        }
        throw error;
      } finally {
        setFileActionPending(null);
      }
    },
    [
      scope,
      isAvailable,
      targetId,
      resolveMutationEnvironmentId,
      isLocalEnvironment,
      worktreePath,
      containerId,
      refreshAllFilesData,
    ],
  );

  // Announced revisions: subscribe (and hydrate) only while the panel is open.
  useWorktreeSnapshotRevisions({ enabled: isOpen });
  const announced = useWorktreeSnapshotStore((state) =>
    snapshotEnvironmentId ? state.entries.get(snapshotEnvironmentId) : undefined,
  );
  const ownerGeneration = useWorktreeSnapshotStore((state) => state.generation);

  // Re-read exactly the view whose announced revision is newer than what the
  // panel shows. A hidden document skips this: the coordinator reconciles once
  // on return. Revisions for a different baseline are ignored until the
  // panel's own comparison ref catches up.
  useEffect(() => {
    if (!isOpen || !isAvailable || !announced || documentHidden()) return;
    if (announced.comparisonRef !== comparisonRef) return;
    const changesView =
      appliedChangesView?.key === environmentSnapshotKey ? appliedChangesView.stamp : undefined;
    if (
      !projectionOwnsChanges &&
      isAnnouncedNewer(
        { targetGeneration: announced.targetGeneration, revision: announced.fileListRevision },
        ownerGeneration,
        changesView,
      )
    ) {
      noteFilesActivity();
      void loadChanges(true);
    }
    if (activeTab === "changes") return;
    const treeView =
      appliedTreeView?.key === environmentSnapshotKey ? appliedTreeView.stamp : undefined;
    if (
      isAnnouncedNewer(
        { targetGeneration: announced.targetGeneration, revision: announced.treeRevision },
        ownerGeneration,
        treeView,
      )
    ) {
      noteFilesActivity();
      void loadFileTree(true).then(reloadFolders);
    }
  }, [
    announced,
    ownerGeneration,
    appliedChangesView,
    appliedTreeView,
    isOpen,
    isAvailable,
    activeTab,
    comparisonRef,
    environmentSnapshotKey,
    loadChanges,
    loadFileTree,
    noteFilesActivity,
    reloadFolders,
    projectionOwnsChanges,
  ]);

  // Load data when panel opens, tab changes, or environment changes
  useEffect(() => {
    if (isOpen && isAvailable) {
      void loadVisible();
      if (activeTab === "all-files") void reloadFolders();
    }
  }, [isOpen, activeTab, isAvailable, containerId, worktreePath, loadVisible, reloadFolders]);

  // Drop what is held when the environment becomes unavailable
  useEffect(() => {
    if (!isAvailable) filesPanel.getState().forgetFilesView(environmentSnapshotKey);
  }, [isAvailable, environmentSnapshotKey, filesPanel]);

  return {
    loadChanges,
    loadFileTree,
    refresh,
    isAvailable,
    containerId,
    worktreePath,
    isLocalEnvironment,
    /** Target identity: the selected environment, or the project root pseudo id. */
    environmentId: targetId,
    /** Set when the panel shows a project's root checkout instead of an environment. */
    projectScopeProjectId: isProjectScope ? projectId : null,
    /** Environment whose change projection the Changes tab shows (null: legacy list only). */
    changeEnvironmentId: snapshotEnvironmentId,
    revertFile,
    deleteFile,
    moveFile,
    renameFile,
    createFolder,
    createFile,
    copyExternalFiles,
    fileActionPending,
  };
}
