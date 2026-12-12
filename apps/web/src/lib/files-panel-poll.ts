import {
  filesPanelKnownDigest,
  filesPanelViewDigest,
  MAX_FILES_PANEL_DIRECTORIES,
} from "@orkestrator/protocol/files-panel-poll";
import type { WorktreeReadStamp } from "@orkestrator/protocol/worktree-snapshots";
import type { FileNode, FileSubtree, GitFileChange } from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import {
  expandedDirectories,
  expandedTreeReadPaths,
  listsDirectoryInFull,
  mergeFileSubtrees,
} from "@/lib/file-subtrees";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import { filesPanelStore } from "@/stores/filesPanelStore";

/**
 * The Files panel's All files poll as one request (network-bytes 2014,
 * `get_files_panel_snapshot`): the tree, the git status and every grafted
 * directory, answered `unchanged` when the panel already holds all of them.
 * The view (the expanded and separately read directories) travels as a
 * digest; its lists go only when this node has not been sent that view.
 */

/** How many targets' last-sent view digests a node keeps. */
const MAX_SENT_VIEWS = 64;

interface FilesPanelPollState {
  /** The node answered `unknown-command`: poll with the separate reads. */
  unsupported: boolean;
  /** The view digest last sent with its lists, per target key. */
  readonly sentViews: Map<string, string>;
}

const pollState = defineScopedSlot<FilesPanelPollState>("files-panel-poll", () => ({
  unsupported: false,
  sentViews: new Map(),
}));

/** Forgets the node's poll state (tests). */
export function resetFilesPanelPollForTests(scope: NodeScope): void {
  const state = pollState(scope);
  state.unsupported = false;
  state.sentViews.clear();
}

export interface FilesPanelPollTarget {
  key: string;
  containerId: string | null;
  worktreePath: string | null;
  comparisonRef: string;
}

export interface FilesPanelPollSinks {
  knownTreeDigest: (key: string) => string | undefined;
  knownChangesDigest: (key: string) => string | undefined;
  isCurrent: () => boolean;
  recordView: (view: "changes" | "tree", key: string, stamp: WorktreeReadStamp | undefined) => void;
  publishFileTree: (key: string, tree: FileNode[], digest: string) => void;
  publishChanges: (key: string, changes: GitFileChange[], digest: string) => void;
}

/**
 * The directories the separate poll re-read (`reloadFolders`): every loaded,
 * failed or pending directory still on screen that the tree does not list in
 * full.
 */
export function filesPanelPollDirectories(state: {
  fileTree: FileNode[];
  fileSubtrees: Readonly<Record<string, FileSubtree>>;
  expandedFolders: readonly string[];
  failedFolders: Iterable<string>;
  loadingFolders: Iterable<string>;
}): string[] {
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
  return [...directories].filter((path) => visible.has(path)).sort();
}

/**
 * Runs one combined poll. Resolves `false` when it could not (an older node,
 * no target, or a view the node keeps forgetting), and the caller polls with
 * the separate reads instead.
 */
export async function pollFilesPanel(
  scope: NodeScope,
  target: FilesPanelPollTarget,
  sinks: FilesPanelPollSinks,
): Promise<boolean> {
  const state = pollState(scope);
  if (state.unsupported) return false;
  if ((target.containerId === null) === (target.worktreePath === null)) return false;
  const store = scope.store(filesPanelStore);
  const panel = store.getState();
  if (panel.fileSubtreeKey !== target.key) return false;

  const expandedPaths = expandedTreeReadPaths(panel.expandedFolders);
  const directories = filesPanelPollDirectories(panel);
  if (directories.length > MAX_FILES_PANEL_DIRECTORIES) return false;

  const viewDigest = filesPanelViewDigest(expandedPaths, directories);
  const knownDigest = filesPanelKnownDigest({
    viewDigest,
    tree: sinks.knownTreeDigest(target.key),
    status: sinks.knownChangesDigest(target.key),
    directories: directories.map((directory) =>
      Object.hasOwn(panel.fileSubtrees, directory)
        ? panel.fileSubtreeDigests[directory]
        : undefined,
    ),
  });
  const request = (withView: boolean) =>
    backendForScope(scope).getFilesPanelSnapshot({
      ...(target.containerId !== null
        ? { containerId: target.containerId }
        : { worktreePath: target.worktreePath! }),
      targetBranch: target.comparisonRef,
      viewDigest,
      knownDigest,
      ...(withView ? { expandedPaths, directories } : {}),
    });
  const sendView = state.sentViews.get(target.key) !== viewDigest;
  // A direct read may start and finish before the reply arrives. Observe token
  // changes during the request, including invalidation by a collapse or reset.
  const eligible = new Set(directories.filter((path) => !panel.folderLoadTokens.has(path)));
  const unsubscribe = store.subscribe((next, previous) => {
    if (next.fileSubtreeKey !== previous.fileSubtreeKey) {
      eligible.clear();
      return;
    }
    if (next.expandedFolders !== previous.expandedFolders) {
      const expanded = new Set(next.expandedFolders);
      for (const path of Array.from(eligible)) {
        if (!expanded.has(path)) eligible.delete(path);
      }
    }
    if (next.folderLoadTokens !== previous.folderLoadTokens) {
      for (const path of next.folderLoadTokens.keys()) eligible.delete(path);
    }
  });
  let answer: Awaited<ReturnType<typeof request>>;
  try {
    answer = await request(sendView);
    if (answer !== "unsupported" && answer.status === "view-unknown" && !sendView) {
      answer = await request(true);
    }
  } finally {
    unsubscribe();
  }
  if (answer === "unsupported") {
    state.unsupported = true;
    return false;
  }
  if (answer.status === "view-unknown") return false;
  state.sentViews.delete(target.key);
  state.sentViews.set(target.key, viewDigest);
  while (state.sentViews.size > MAX_SENT_VIEWS) {
    state.sentViews.delete(state.sentViews.keys().next().value!);
  }

  if (!sinks.isCurrent()) return true;
  sinks.recordView("tree", target.key, answer.treeView as WorktreeReadStamp | undefined);
  sinks.recordView("changes", target.key, answer.changesView as WorktreeReadStamp | undefined);
  if (answer.status === "unchanged") return true;
  if (answer.tree) {
    sinks.publishFileTree(target.key, answer.tree.value as FileNode[], answer.tree.digest);
  }
  if (answer.changes) {
    sinks.publishChanges(target.key, answer.changes.value, answer.changes.digest);
  }
  // Install observations immediately. A captured value must never queue
  // behind a direct read and then acquire a fresh write token.
  const install = (directory: string, value: FileSubtree | null, digest?: string) => {
    if (!eligible.has(directory)) return;
    const panel = store.getState();
    if (!panel.expandedFolders.includes(directory)) return;
    const token = panel.beginFolderLoad(target.key, directory, true);
    if (token) panel.finishFolderLoad(target.key, directory, token, value, digest);
  };
  for (const subtree of answer.subtrees ?? []) {
    install(subtree.directory, subtree.value as FileSubtree, subtree.digest);
  }
  for (const directory of answer.failedDirectories ?? []) install(directory, null);
  return true;
}
