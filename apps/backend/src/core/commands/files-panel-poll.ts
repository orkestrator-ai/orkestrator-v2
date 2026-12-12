/**
 * `get_files_panel_snapshot` (network-bytes 2014): the Files panel's All files
 * poll as one request. It reads what the panel's three kinds of separate read
 * read (the tree for the expanded directories, the git status, each grafted
 * directory) with the same owners and the same digests, and answers
 * `unchanged` when the panel already holds all of them
 * (`@orkestrator/protocol/files-panel-poll`).
 *
 * Two process-lifetime caches keep the request small, both bounded by count
 * and bytes, oldest first out:
 *
 * - views, by view digest: the expanded directories and the directories read
 *   separately, so a tick sends the digest alone. A view the cache no longer
 *   has is answered `view-unknown` and the panel resends it.
 * - answers, by known digest: the part digests a known digest stands for, so
 *   a change answers only the parts that differ. Without an entry every part
 *   is sent, as a first read would be.
 *
 * Both are keyed by digests the backend computed from the content itself, so
 * one client cannot put words in another's mouth.
 */
import { createHash } from "node:crypto";
import {
  filesPanelKnownDigest,
  filesPanelViewDigest,
} from "@orkestrator/protocol/files-panel-poll";
import { getFilesPanelSnapshotCommand } from "@orkestrator/protocol/contract/domains/files";
import type { FileTreeNode } from "@orkestrator/protocol/contract/domains/files";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import { recurringWorkMetrics } from "../recurring/index.js";
import type { CommandContext } from "./context.js";
import {
  buildFileSubtree,
  CONTAINER_FILE_TREE_LISTER,
  dockerExec,
  MAX_FILE_TREE_NODES,
  parseContainerFileSubtree,
  pruneFileTreeToExpanded,
  quoteShell,
  validateFileTreeDirectory,
  validateGitRefName,
} from "./helpers.js";
import { ASYNC_HANDLER } from "./registry-async-decode.js";
import type { CommandRegistrar } from "./registry-types.js";

type Args = ArgsOf<typeof getFilesPanelSnapshotCommand>;
type Answer = ResultOf<typeof getFilesPanelSnapshotCommand>;
type ChangedAnswer = Extract<Answer, { status: "changed" }>;

/** Directory reads one poll runs at once, as the panel's own subtree reads were. */
const DIRECTORY_READ_CONCURRENCY = 4;

/** A bounded map, oldest-inserted first out, by entry count and by bytes. */
export class BoundedDigestCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private bytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Touch: a key in use stays.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Keeps `value` unless it alone is over a quarter of the byte bound. */
  set(key: string, value: T, bytes: number): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.bytes -= previous.bytes;
    }
    if (bytes > this.maxBytes / 4) return;
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}

interface PanelView {
  expandedPaths: readonly string[];
  directories: readonly string[];
}

interface AnsweredParts {
  tree: string;
  changes: string;
  directories: ReadonlyArray<string | undefined>;
}

const views = new BoundedDigestCache<PanelView>(256, 8 * 1024 * 1024);
const answers = new BoundedDigestCache<AnsweredParts>(512, 4 * 1024 * 1024);

/** Both caches, emptied (tests). */
export function resetFilesPanelPollCaches(): void {
  views.clear();
  answers.clear();
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await read(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Answers one poll; exported for the tests. */
export async function answerFilesPanelPoll(args: Args, context: CommandContext): Promise<Answer> {
  const { containerId, worktreePath } = args;
  if ((containerId === undefined) === (worktreePath === undefined)) {
    throw new Error("Expected exactly one of containerId and worktreePath");
  }
  const lookup = containerId !== undefined ? { containerId } : { worktreePath: worktreePath! };
  const comparisonRef =
    containerId !== undefined
      ? validateGitRefName(args.targetBranch, "target branch")
      : args.targetBranch;

  let viewDigest = args.viewDigest;
  let view: PanelView | undefined;
  if (args.expandedPaths !== undefined || args.directories !== undefined) {
    // Kept as sent: they are the panel's keys and the digest's input. Each
    // directory is validated when it is read; an invalid one reads as failed.
    view = {
      expandedPaths: [...(args.expandedPaths ?? [])],
      directories: [...(args.directories ?? [])],
    };
    // The backend's own digest keys the cache, whatever the request claimed.
    viewDigest = filesPanelViewDigest(view.expandedPaths, view.directories);
    const bytes = JSON.stringify(view).length * 2;
    views.set(viewDigest, view, bytes);
  } else {
    view = views.get(viewDigest);
    if (!view) return { status: "view-unknown" };
  }

  const service = context.runtime.diffStats.service;
  const readDirectory = async (directory: string) => {
    try {
      const target = validateFileTreeDirectory(directory);
      const value =
        containerId !== undefined
          ? parseContainerFileSubtree(
              await dockerExec(
                containerId,
                `node -e ${quoteShell(CONTAINER_FILE_TREE_LISTER)} -- /workspace ${MAX_FILE_TREE_NODES} ${quoteShell(target)} '[]' direct`,
              ),
              target,
            )
          : await buildFileSubtree(worktreePath!, target, undefined, true);
      return { directory, value, digest: sha256(value) };
    } catch {
      return { directory, value: undefined, digest: undefined };
    }
  };
  const [treeRead, listRead, directories] = await Promise.all([
    service.readTree({ lookup, refresh: false }),
    service.readFileList({ lookup, comparisonRef, includeUncommitted: true, refresh: false }),
    mapBounded(view.directories, DIRECTORY_READ_CONCURRENCY, readDirectory),
  ]);
  // The tree for the expanded directories under its own digest, exactly as
  // `get_file_tree` with `expandedPaths` answers it.
  const tree = pruneFileTreeToExpanded(
    treeRead.tree as readonly FileTreeNode[],
    new Set(view.expandedPaths),
  );
  const treeDigest = sha256(tree);
  const digest = filesPanelKnownDigest({
    viewDigest,
    tree: treeDigest,
    status: listRead.digest,
    directories: directories.map((read) => read.digest),
  });
  const views_ = {
    ...(treeRead.view ? { treeView: treeRead.view } : {}),
    ...(listRead.view ? { changesView: listRead.view } : {}),
  };
  if (args.knownDigest === digest) {
    recurringWorkMetrics.outcome("file-tree-read", "unchanged");
    recurringWorkMetrics.outcome("file-list-read", "unchanged");
    return { status: "unchanged", digest, ...views_ };
  }

  const held = args.knownDigest === undefined ? undefined : answers.get(args.knownDigest);
  answers.set(
    digest,
    {
      tree: treeDigest,
      changes: listRead.digest,
      directories: directories.map((read) => read.digest),
    },
    // Two hex digests and one per directory, as UTF-16.
    (2 + directories.length) * 64 * 2,
  );
  const sendTree = held?.tree !== treeDigest;
  const sendChanges = held?.changes !== listRead.digest;
  recurringWorkMetrics.outcome("file-tree-read", sendTree ? "changed" : "unchanged");
  recurringWorkMetrics.outcome("file-list-read", sendChanges ? "changed" : "unchanged");
  const subtrees: NonNullable<ChangedAnswer["subtrees"]>[number][] = [];
  const failedDirectories: string[] = [];
  directories.forEach((read, index) => {
    if (read.value === undefined || read.digest === undefined) {
      failedDirectories.push(read.directory);
      return;
    }
    // A directory at another index of the held view is not comparable: the
    // known digest names this view, so its indexes are this view's.
    if (held?.directories[index] === read.digest) return;
    subtrees.push({ directory: read.directory, digest: read.digest, value: read.value });
  });
  return {
    status: "changed",
    digest,
    ...views_,
    ...(sendTree ? { tree: { digest: treeDigest, value: tree } } : {}),
    ...(sendChanges
      ? {
          changes: {
            digest: listRead.digest,
            value: listRead.changes as Extract<
              NonNullable<ChangedAnswer["changes"]>,
              object
            >["value"],
          },
        }
      : {}),
    ...(subtrees.length > 0 ? { subtrees } : {}),
    ...(failedDirectories.length > 0 ? { failedDirectories } : {}),
  };
}

export function registerFilesPanelPoll(register: CommandRegistrar): void {
  register(
    getFilesPanelSnapshotCommand,
    (args, context) => answerFilesPanelPoll(args, context),
    ASYNC_HANDLER,
  );
}
