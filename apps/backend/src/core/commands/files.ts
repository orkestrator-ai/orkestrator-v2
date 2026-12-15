import {
  claudeLoginLookupOptions,
  getHostClaudeCredentials as readHostClaudeCredentials,
} from "../claude-host-credentials.js";
export { getClaudeOAuthAccessToken } from "../claude-host-credentials.js";
import {
  backgroundFetchRefspec,
  type GitFetchScheduler,
  type GitFileChange,
  HARDENED_GIT_CONFIG,
  isMissingRemoteRefFailure,
  neutralizeGitFilters,
  NO_TAGS,
  NO_WRITE_FETCH_HEAD,
  parseGitDiffSummary,
  parseGitFileChanges,
  parseGitNumstat,
  removeLegacyWorktreeFsmonitor,
  runRemoteGit,
  type GitHubTransferContext,
  splitNulTerminatedGitFields,
  withoutStatOnlyModifications,
} from "../git/index.js";
import {
  assertNoNestedRepositories,
  containerRemovalPreflightScript,
} from "../workspace-removal-preflight.js";
import { MissingRemoteBaseBranchError } from "./error-text.js";
import { reconcileProjectHomeEnvironment } from "../project-home-environment.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand, CommandFailedError, GitRemoteTimeoutError } from "../shell.js";
import {
  MAX_BINARY_FILE_BYTES,
  validateRelativeFilePath,
  writeConfinedFile,
  moveConfinedFile,
  createConfinedDirectory,
} from "../path-safety.js";
import { randomUUID } from "node:crypto";
import { INITIAL_PROMPT_STAGING_DIRECTORY } from "../prompt-attachments.js";
import type { Environment, AppConfig } from "../models.js";
import type { StorageService } from "../storage/index.js";
import {
  AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV,
  AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_EXPLICIT_ENV,
  CONTAINER_GITHUB_CREDENTIAL_FILE,
  CONTAINER_CLAUDE_CREDENTIAL_FILE,
  CONTAINER_CURSOR_API_KEY_FILE,
  CONTAINER_CURSOR_CREDENTIAL_DIR,
} from "../agent-credential-files.js";
import {
  CONTAINER_ROOT_USER_ARGS,
  CONTAINER_UNTRACKED_STATS_SCANNER,
} from "../containers/index.js";
import {
  CONTAINER_FETCH_STDERR_BYTES,
  CONTAINER_REPO_IDENTITY_SNIPPET,
  CONTAINER_REPO_MARKER,
  CONTAINER_REPO_PROBE_SCRIPT,
  type ContainerGitFetchPolicy,
  containerRepoId,
  parseContainerRepoProbe,
} from "../containers/git-fetch.js";
import type { WorkAdmissionPool } from "../work-admission.js";
import { worktreeTargetKey } from "../worktrees/index.js";
import {
  MAX_WORKSPACE_FILE_NAME_BYTES,
  MAX_WORKSPACE_FOLDER_NAME_BYTES,
  type WorkspaceRenameKind,
} from "@orkestrator/protocol/contract/domains/files";
import type { WorktreeRemoteFreshness } from "@orkestrator/protocol/worktree-snapshots";
import { UNTRACKED_SCAN_CONCURRENCY, UNTRACKED_SCAN_MAX_FILES } from "./validation.js";
import { quoteShell, validateGitRefName } from "./agent-support.js";
import { dockerExec } from "./container-exec.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import { statStamp } from "../stat-stamp.js";
import {
  countUntrackedFileLines,
  ensureLocalGitExcludeOnce,
  retainUntrackedCounts,
} from "../local-git-scan-caches.js";

export {
  parseGitDiffSummary,
  parseGitFileChanges,
  parseGitNumstat,
  splitNulTerminatedGitFields,
  type GitFileChange,
};
export {
  countLocalFileLines,
  countLocalFileLinesDetailed,
  dropLocalGitScanCaches,
} from "../local-git-scan-caches.js";

export const WORKSPACE_ARTIFACT_GIT_EXCLUDE_PATTERNS = [
  ".orkestrator",
  ".claude/settings.local.json",
] as const;

export const MAX_FILE_TREE_NODES = 5_000;

/**
 * Generated directories listed but never opened by a walk that starts above
 * them. A local Turborepo cache alone can outgrow the whole node budget, which
 * left every source directory below the third level unopened. They are marked
 * truncated, so expanding one reads it on demand ({@link buildFileSubtree}).
 */
export const DEFERRED_FILE_TREE_DIRECTORIES = [".turbo"] as const;

export type FileTreeNode = {
  name: string;
  path: string;
  isDirectory: boolean;
  children?: FileTreeNode[];
  /** Contents were omitted by the node cap or could not be read. */
  truncated?: boolean;
  extension?: string;
};

/** The contents of one directory, read on demand below a truncated tree node. */
export type FileSubtree = {
  children: FileTreeNode[];
  /** The directory's own entries were not all listed. */
  truncated: boolean;
};

function sortFileTreeLevel(nodes: FileTreeNode[]): FileTreeNode[] {
  return nodes.sort(
    (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name),
  );
}

function sortFileTree(nodes: FileTreeNode[]): FileTreeNode[] {
  for (const node of nodes) {
    if (node.children) sortFileTree(node.children);
  }
  return sortFileTreeLevel(nodes);
}

/**
 * The files panel's view of a bounded tree (`expandedPaths`, plan item 2005,
 * PL-6c): the root level, and the contents of each directory in `expanded`
 * whose ancestors are expanded too. Every other directory is listed with no
 * children and `truncated`, as the walk lists one it never opened, so the
 * panel reads it with `get_file_subtree` when it is expanded. A directory the
 * walk itself left truncated stays truncated. Only the kept levels are
 * visited and copied; the tree itself is not changed.
 */
export function pruneFileTreeToExpanded<
  T extends { path: string; isDirectory: boolean; children?: readonly T[] },
>(nodes: readonly T[], expanded: ReadonlySet<string>): T[] {
  return nodes.map((node) => {
    if (!node.isDirectory) return node;
    if (expanded.has(node.path)) {
      return node.children
        ? { ...node, children: pruneFileTreeToExpanded(node.children, expanded) }
        : node;
    }
    const {
      children: _children,
      truncated: _truncated,
      ...rest
    } = node as T & {
      truncated?: boolean;
    };
    return { ...rest, children: [], truncated: true } as unknown as T;
  });
}

/**
 * Enumerates one container workspace without giving filenames control over the
 * record framing. The container already ships Node for the safe base64 reader,
 * so using it here also makes the production traversal directly testable
 * without a Docker daemon or host-specific GNU find extensions.
 *
 * The walk is breadth-first for the same reason as {@link buildFileTree}. An
 * optional third argument starts it at a validated relative directory, which
 * is reached without following a symlink and reported truncated while
 * incomplete.
 */
export const CONTAINER_FILE_TREE_LISTER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(process.argv[1]);
const limit = Number(process.argv[2]);
const start = process.argv[3] || "";
const recentRootFiles = new Set(JSON.parse(process.argv[4] || "[]"));
const directChildren = process.argv[5] === "direct";
const deferredNames = new Set(${JSON.stringify(DEFERRED_FILE_TREE_DIRECTORIES)});
let startDirectory = root;
for (const segment of start ? start.split("/") : []) {
  startDirectory = path.join(startDirectory, segment);
  const stat = fs.lstatSync(startDirectory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Not a workspace directory: " + start);
  }
}
const records = [];
let count = 0;
let level = Number.isSafeInteger(limit) && limit > 0 ? [[startDirectory, start, 0]] : [];
const truncated = new Set(start ? [start] : []);

while (level.length && count < limit) {
  const nextLevel = [];
  // Reassign unused shares before descending, retaining only bounded cursors.
  while (level.length && count < limit) {
    const deferred = [];
    for (let index = 0; index < level.length && count < limit; index += 1) {
      const [directory, relativeDirectory, cursor] = level[index];
      // Reserve a share for every sibling directory at this depth. A wide
      // generated directory must not spend the source directory's entire share.
      const quota = Math.ceil((limit - count) / (level.length - index));
      let entries;
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      const priority = entry =>
        !relativeDirectory && entry.isFile() && recentRootFiles.has(entry.name) ? 1 : 0;
      entries.sort((a, b) =>
        priority(b) - priority(a) ||
        Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      let added = 0;
      let complete = true;
      for (let entryIndex = cursor; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex];
        if (entry.name === ".git" || (entry.name === "node_modules" && entry.isDirectory()) || entry.isSymbolicLink()) continue;
        if (!entry.isDirectory() && !entry.isFile()) continue;
        if (added >= quota) {
          complete = false;
          deferred.push([directory, relativeDirectory, entryIndex]);
          break;
        }
        const relativePath = relativeDirectory
          ? path.posix.join(relativeDirectory, entry.name)
          : entry.name;
        records.push((entry.isDirectory() ? "d\t" : "f\t") + relativePath + "\0");
        count += 1;
        added += 1;
        if (entry.isDirectory()) {
          truncated.add(relativePath);
          if (!directChildren && !deferredNames.has(entry.name)) {
            nextLevel.push([path.join(directory, entry.name), relativePath, 0]);
          }
        }
      }
      if (complete) truncated.delete(relativeDirectory);
    }
    level = deferred;
  }
  level = nextLevel;
}

// Metadata records do not spend the node budget; there is at most one per
// directory node. Unopened and unreadable directories remain incomplete.
for (const relativePath of truncated) records.push("t\t" + relativePath + "\0");

process.stdout.write(records.join(""));
`.trim();

const UNSAFE_CONTAINER_TREE_PATH_CHARS = /[\u0000-\u001f\u007f]/;

/** Build the shared tree shape from the bounded, NUL-framed container listing. */
export function parseContainerFileTree(output: string): FileTreeNode[] {
  return parseContainerFileSubtree(output, "").children;
}

/**
 * Parse a container listing started at `directory` (see
 * {@link CONTAINER_FILE_TREE_LISTER}); `truncated` reports that directory's
 * own entries were not all listed.
 */
export function parseContainerFileSubtree(output: string, directory: string): FileSubtree {
  if (!output) return { children: [], truncated: false };
  if (!output.endsWith("\0")) {
    throw new Error("Malformed container file tree: missing NUL terminator");
  }

  const roots: FileTreeNode[] = [];
  const rootParent = directory || ".";
  let rootTruncated = false;
  const directories = new Map<string, FileTreeNode>();

  for (const record of output.slice(0, -1).split("\0")) {
    const separator = record.indexOf("\t");
    const entryType = separator === -1 ? "" : record.slice(0, separator);
    const relativePath = separator === -1 ? "" : record.slice(separator + 1);
    if ((entryType !== "d" && entryType !== "f" && entryType !== "t") || !relativePath) {
      throw new Error("Malformed container file tree entry");
    }

    // A cloned repository controls filenames. Keep paths that normalize to a
    // different target, or contain UI-spoofing control characters, out of the
    // tree without letting one such name erase every other entry.
    let validatedPath: string;
    try {
      validatedPath = validateRelativeFilePath(relativePath, "container file tree path");
    } catch {
      continue;
    }
    if (validatedPath !== relativePath || UNSAFE_CONTAINER_TREE_PATH_CHARS.test(relativePath)) {
      continue;
    }

    if (entryType === "t") {
      if (directory && relativePath === directory) {
        rootTruncated = true;
        continue;
      }
      const node = directories.get(relativePath);
      if (!node) throw new Error("Malformed container file tree: missing truncated directory");
      node.truncated = true;
      continue;
    }

    const parentPath = path.posix.dirname(relativePath);
    const siblings = parentPath === rootParent ? roots : directories.get(parentPath)?.children;
    if (!siblings) {
      throw new Error(
        `Malformed container file tree: missing parent directory for ${relativePath}`,
      );
    }

    const isDirectory = entryType === "d";
    const node: FileTreeNode = {
      name: path.posix.basename(relativePath),
      path: relativePath,
      isDirectory,
      ...(isDirectory ? { children: [] } : { extension: path.posix.extname(relativePath) }),
    };
    siblings.push(node);
    if (isDirectory) directories.set(relativePath, node);
  }

  return { children: sortFileTree(roots), truncated: rootTruncated };
}

/**
 * Build a bounded local file tree.
 *
 * The container equivalent already stops at 5,000 nodes. Without the shared
 * budget here, opening the files panel on a generated or dependency-heavy
 * worktree recursively read every directory and retained an unbounded response
 * object before any bytes crossed IPC.
 *
 * Traverse breadth-first and reserve a share of the remaining budget for each
 * directory at the current depth. Partial, unopened and unreadable directories
 * carry explicit metadata so a capped listing never presents them as empty.
 */
export async function buildFileTree(
  rootPath: string,
  budget: { remaining: number } = { remaining: MAX_FILE_TREE_NODES },
  recentRootFiles: ReadonlySet<string> = new Set(),
): Promise<FileTreeNode[]> {
  return (await walkFileTree(rootPath, "", budget, recentRootFiles)).children;
}

/**
 * Read one directory of a local workspace for a truncated tree node, with the
 * same budget and policy as {@link buildFileTree}. The directory is reached
 * without following a symlink, as the full walk never does.
 */
export async function buildFileSubtree(
  rootPath: string,
  directory: string,
  budget: { remaining: number } = { remaining: MAX_FILE_TREE_NODES },
  directChildren = false,
): Promise<FileSubtree> {
  const target = validateFileTreeDirectory(directory);
  // A trailing slash makes the directory itself one of the checked ancestors.
  await assertNoLocalSymlinkAncestors(rootPath, `${target}/`);
  return walkFileTree(rootPath, target, budget, undefined, directChildren);
}

/** A relative workspace directory the tree may list (never Git metadata). */
export function validateFileTreeDirectory(directory: string): string {
  const target = validateRelativeFilePath(directory, "directory");
  if (pathHasGitMetadataSegment(target)) {
    throw new Error("Invalid directory: Git metadata is not listed");
  }
  return target;
}

async function walkFileTree(
  rootPath: string,
  startDirectory: string,
  budget: { remaining: number },
  recentRootFiles?: ReadonlySet<string>,
  directChildren = false,
): Promise<FileSubtree> {
  const roots: FileTreeNode[] = [];
  type Directory = {
    relativePath: string;
    nodes: FileTreeNode[];
    node?: FileTreeNode;
    cursor: number;
  };
  // Stands in for the start directory so its completeness is tracked like any
  // other directory's; a failure to read it still propagates.
  const start: FileTreeNode = {
    name: "",
    path: startDirectory,
    isDirectory: true,
    children: roots,
    truncated: true,
  };
  let level: Directory[] = [{ relativePath: startDirectory, nodes: roots, node: start, cursor: 0 }];
  while (level.length > 0 && budget.remaining > 0) {
    const nextLevel: Directory[] = [];
    // Reassign unused shares at this depth before descending. Store only
    // cursors and reread deferred directories rather than retaining wide lists.
    while (level.length > 0 && budget.remaining > 0) {
      const deferred: Directory[] = [];
      for (let index = 0; index < level.length && budget.remaining > 0; index += 1) {
        const directory = level[index]!;
        const { relativePath, nodes, node, cursor } = directory;
        const quota = Math.ceil(budget.remaining / (level.length - index));
        recurringWorkMetrics.work("directory-read");
        let entries;
        try {
          entries = await fs.readdir(path.join(rootPath, relativePath), { withFileTypes: true });
        } catch (error) {
          if (node === start) throw error;
          continue;
        }
        const priority = (entry: (typeof entries)[number]) =>
          !relativePath && entry.isFile() && recentRootFiles?.has(entry.name) ? 1 : 0;
        entries.sort(
          (a, b) =>
            priority(b) - priority(a) ||
            Number(b.isDirectory()) - Number(a.isDirectory()) ||
            a.name.localeCompare(b.name),
        );
        let added = 0;
        let complete = true;
        for (let entryIndex = cursor; entryIndex < entries.length; entryIndex += 1) {
          const entry = entries[entryIndex]!;
          // Symlinks are not valid picker targets and must never escape the root.
          if (
            entry.name === ".git" ||
            (entry.name === "node_modules" && entry.isDirectory()) ||
            entry.isSymbolicLink()
          ) {
            continue;
          }
          if (!entry.isDirectory() && !entry.isFile()) continue;
          if (added >= quota) {
            complete = false;
            deferred.push({ ...directory, cursor: entryIndex });
            break;
          }
          budget.remaining -= 1;
          added += 1;
          const childRelativePath = path.join(relativePath, entry.name);
          if (entry.isDirectory()) {
            const children: FileTreeNode[] = [];
            const child: FileTreeNode = {
              name: entry.name,
              path: childRelativePath,
              isDirectory: true,
              children,
              truncated: true,
            };
            nodes.push(child);
            if (
              !directChildren &&
              !(DEFERRED_FILE_TREE_DIRECTORIES as readonly string[]).includes(entry.name)
            ) {
              nextLevel.push({
                relativePath: childRelativePath,
                nodes: children,
                node: child,
                cursor: 0,
              });
            }
          } else {
            nodes.push({
              name: entry.name,
              path: childRelativePath,
              isDirectory: false,
              extension: path.extname(entry.name),
            });
          }
        }
        if (node && complete) delete node.truncated;
      }
      level = deferred;
    }
    level = nextLevel;
  }
  return { children: sortFileTree(roots), truncated: start.truncated === true };
}

export function decodeGitStatusSection(payload: string, label: string): string {
  // Whitespace is stripped before validating because it is never part of a base64
  // payload, but base64 implementations disagree about emitting it: GNU coreutils
  // with -w0 emits none, macOS appends a trailing newline, and an implementation
  // that ignores -w0 wraps at 76 columns. Tolerating all three keeps the framing
  // strict about content while not depending on the container's exact coreutils.
  const encoded = payload.replace(/\s+/g, "");
  if (encoded.length === 0) return "";
  if (
    encoded.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  ) {
    throw new Error(`Malformed ${label}: invalid base64`);
  }
  return Buffer.from(encoded, "base64").toString("utf8");
}

export function parseContainerUntrackedStats(output: string): GitFileChange[] {
  const fields = splitNulTerminatedGitFields(output, "container untracked stats");
  return fields.map((field) => {
    const separator = field.indexOf("\t");
    if (separator <= 0) {
      throw new Error("Malformed container untracked stats record");
    }
    const additionsText = field.slice(0, separator);
    const filePath = field.slice(separator + 1);
    // "-" marks a binary file and "?" one the scanner did not count.
    if (!/^(\d+|-|\?)$/.test(additionsText) || !filePath) {
      throw new Error("Malformed container untracked stats record");
    }
    return {
      path: filePath,
      originalPath: undefined,
      filename: path.basename(filePath),
      directory: path.dirname(filePath) === "." ? "" : path.dirname(filePath),
      additions: /^\d+$/.test(additionsText) ? Number.parseInt(additionsText, 10) : 0,
      deletions: 0,
      status: "?",
      ...(additionsText === "-" ? { binary: true as const } : {}),
      ...(additionsText === "?" ? { countOmitted: true as const } : {}),
    };
  });
}

// Section markers are framed with ASCII record/unit separators, which git never
// emits inside a path, so a filename can never be mistaken for a frame. They are
// built from char codes rather than written literally: raw control bytes in source
// are invisible in diffs and editors, and a marker that silently loses its frame
// still "looks" correct while failing every response.
export const GIT_STATUS_FRAME_START = String.fromCharCode(0x1e);
export const GIT_STATUS_FRAME_END = String.fromCharCode(0x1f);
export function gitStatusMarker(name: string): string {
  return `${GIT_STATUS_FRAME_START}${name}${GIT_STATUS_FRAME_END}`;
}
export const GIT_STATUS_DIFF_MARKER = gitStatusMarker("ORKESTRATOR_DIFF");
export const GIT_STATUS_UNTRACKED_MARKER = gitStatusMarker("ORKESTRATOR_UNTRACKED");
export const GIT_STATUS_END_MARKER = gitStatusMarker("ORKESTRATOR_END");
export const GIT_STATUS_MISSING_REF_MARKER = gitStatusMarker("ORKESTRATOR_TARGET_REF_NOT_FOUND");
export const GIT_STATUS_BASELINE_MARKER = gitStatusMarker("ORKESTRATOR_BASELINE");
export const GIT_STATUS_BASE_OID_MARKER = gitStatusMarker("ORKESTRATOR_BASE_OID");

// Excluding Orkestrator's own artifacts is housekeeping, not part of reading
// status. Running it inside a function invoked with '|| true' keeps a read-only
// or unwritable .git from failing the whole request under 'set -e'.
const CONTAINER_MAINTAIN_GIT_EXCLUDE = `
      maintain_git_exclude() {
        exclude_path="$(git rev-parse --git-path info/exclude 2>/dev/null || true)"
        [ -n "$exclude_path" ] || return 0
        case "$exclude_path" in
          /*) exclude_file="$exclude_path" ;;
          *) exclude_file="$(pwd)/$exclude_path" ;;
        esac
        mkdir -p "$(dirname "$exclude_file")" || return 0
        for pattern in ".orkestrator" ".claude/settings.local.json"; do
          if ! grep -qxF "$pattern" "$exclude_file" 2>/dev/null; then
            if [ -s "$exclude_file" ] && [ "$(tail -c 1 "$exclude_file" 2>/dev/null)" != "" ]; then
              printf '\\n' >> "$exclude_file" || return 0
            fi
            printf '%s\\n' "$pattern" >> "$exclude_file" || return 0
          fi
        done
      }
      maintain_git_exclude || true`;

/**
 * Builds the single shell program that collects a container's git status.
 *
 * Everything is framed so a partial or reordered response is detectable, and the
 * two git payloads are base64'd because they are NUL-delimited and may contain
 * any byte a filename can. One `git diff` reports status and counts, and the
 * commit the base resolved to is the one it compares against.
 *
 * It reads local Git state only. Fetching is the container fetch policy's job
 * (`containers/git-fetch.ts`, script: {@link buildContainerFetchScript}); this
 * program reports which clone it read (a framed identity) and how the baseline
 * resolved — through `origin/<ref>` (`tracking`) or the local `<ref>`
 * (`local`), in exactly the order the combined script used — so the policy can
 * decide whether a fetch is worth running. A baseline that resolves to neither
 * is the framed missing-target marker, never an empty diff.
 *
 * Exclude housekeeping runs on every read so replaced clones and edited or
 * previously unwritable exclude files are repaired without restarting the backend.
 */
export function buildContainerGitStatusScript(ref: string, includeWorkingTree: boolean): string {
  const branch = quoteShell(ref);
  const untrackedScanner = `node -e ${quoteShell(CONTAINER_UNTRACKED_STATS_SCANNER)} -- ${MAX_BINARY_FILE_BYTES} ${UNTRACKED_SCAN_MAX_FILES}`;
  return `
      set -e -o pipefail
      # Read-only, like the local scan: an opportunistic index refresh is a
      # write the container's worktree watcher would ring for, so every scan
      # would schedule its own rescan.
      export GIT_OPTIONAL_LOCKS=0
      # A bare 'exit 0' here would come back as exit 1: this runs under 'bash -l',
      # whose ~/.bash_logout calls 'clear_console -q', and that fails with no
      # console attached. Under 'set -e' the failing logout hook replaces the
      # explicit status, so drop errexit before exiting deliberately.
      if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        set +e
        exit 0
      fi
      ${CONTAINER_MAINTAIN_GIT_EXCLUDE}
      ${CONTAINER_REPO_IDENTITY_SNIPPET}
      ref=${branch}
      if base_oid="$(git rev-parse --verify --quiet "origin/$ref^{commit}")"; then
        baseline=tracking
      elif base_oid="$(git rev-parse --verify --quiet "$ref^{commit}")"; then
        baseline=local
      else
        # Reported on stdout as a framed marker rather than as a non-zero exit: the
        # exec error message echoes the command back, so a literal marker in the
        # script text would match failures that had nothing to do with the ref.
        printf '\\036ORKESTRATOR_TARGET_REF_NOT_FOUND\\037'
        set +e
        exit 0
      fi
      printf '\\036ORKESTRATOR_BASELINE\\037%s' "$baseline"
      printf '\\036ORKESTRATOR_BASE_OID\\037%s' "$base_oid"
      end_ref=${includeWorkingTree ? "" : "HEAD"}
      printf '\\036ORKESTRATOR_DIFF\\037'
      git -c diff.autoRefreshIndex=false diff --raw --numstat -z -M "$base_oid" $end_ref | base64 -w0
      printf '\\036ORKESTRATOR_UNTRACKED\\037'
      ${includeWorkingTree ? `git status --porcelain=v1 -z --untracked-files=all | ${untrackedScanner} | base64 -w0` : ""}
      printf '\\036ORKESTRATOR_END\\037'
    `;
}

/**
 * Builds the container fetch program the fetch policy runs, separately from
 * status collection. Runs in the same `docker exec` login shell as the old
 * embedded fetch, so the container's own Git credential configuration is used
 * unchanged. This is deliberately outside the host runRemoteGit boundary: host
 * SSH paths and configuration are not valid in a container. HTTPS prompts are
 * disabled here; SSH behavior belongs to the container credential setup. It
 * reports the clone identity, the exit status and `origin/<ref>` before and
 * after (so a moved baseline is detected), plus at most
 * {@link CONTAINER_FETCH_STDERR_BYTES} of stderr for classification into a
 * finite category host-side. `timeout(1)` bounds the in-container process,
 * which a killed `docker exec` client would not.
 *
 * It is a background fetch (`git/background-fetch.ts`): an explicit refspec
 * updates `origin/<ref>` whatever the clone's configured refspec (a commit SHA
 * fetches just that commit), and `FETCH_HEAD` in the agent's checkout is left
 * as the agent last wrote it. Disable recursion to preserve submodule
 * FETCH_HEAD files on Git versions that omit the no-write flag in child fetches.
 */
export function buildContainerFetchScript(ref: string, timeoutMs: number): string {
  const branch = quoteShell(ref);
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return `
      set +e
      export GIT_TERMINAL_PROMPT=0
      if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        printf '\\036ORKESTRATOR_FETCH_NO_REPO\\037'
        exit 0
      fi
      ${CONTAINER_REPO_IDENTITY_SNIPPET}
      ref=${branch}
      refspec=${quoteShell(backgroundFetchRefspec(ref))}
      before="$(git rev-parse --verify --quiet "refs/remotes/origin/$ref^{commit}" 2>/dev/null)"
      err_file="$(mktemp 2>/dev/null)" || err_file=""
      if command -v timeout >/dev/null 2>&1; then
        timeout -k 5 ${seconds} git fetch --no-recurse-submodules ${NO_TAGS} ${NO_WRITE_FETCH_HEAD} origin "$refspec" >/dev/null 2>"\${err_file:-/dev/null}"
      else
        git fetch --no-recurse-submodules ${NO_TAGS} ${NO_WRITE_FETCH_HEAD} origin "$refspec" >/dev/null 2>"\${err_file:-/dev/null}"
      fi
      status=$?
      after="$(git rev-parse --verify --quiet "refs/remotes/origin/$ref^{commit}" 2>/dev/null)"
      printf '\\036ORKESTRATOR_FETCH\\037%s\\t%s\\t%s\\036ORKESTRATOR_FETCH_ERR\\037' "$status" "$before" "$after"
      if [ -n "$err_file" ]; then
        head -c ${CONTAINER_FETCH_STDERR_BYTES} "$err_file" | base64 -w0
        rm -f "$err_file"
      fi
      printf '\\036ORKESTRATOR_FETCH_END\\037'
      exit 0
    `;
}

export function isMissingTargetRefResponse(output: string): boolean {
  if (output === GIT_STATUS_MISSING_REF_MARKER) return true;
  try {
    return parseContainerGitStatusEnvelope(output, false).kind === "missing";
  } catch {
    return false;
  }
}

/** A container status response, with the clone identity and baseline class it reported. */
export type ContainerGitStatusEnvelope =
  | { kind: "not-repo" }
  | { kind: "missing"; repoId: string }
  | {
      kind: "ok";
      repoId: string;
      /** How the base resolved; absent from responses without the section. */
      baseline?: "tracking" | "local";
      /** Resolved comparison commit; absent from responses without the section. */
      baseOid?: string;
      changes: GitFileChange[];
      truncated: boolean;
      ambiguousPaths?: string[];
    };

/**
 * Parses a whole status response: an optional framed clone identity, then
 * either the missing-target marker or an optional baseline section followed
 * by the framed status sections. Anything else is malformed.
 */
export function parseContainerGitStatusEnvelope(
  output: string,
  includeWorkingTree: boolean,
): ContainerGitStatusEnvelope {
  if (output.length === 0) return { kind: "not-repo" };
  let rest = output;
  let repoId = "";
  if (rest.startsWith(CONTAINER_REPO_MARKER)) {
    const next = rest.indexOf(GIT_STATUS_FRAME_START, CONTAINER_REPO_MARKER.length);
    if (next === -1) throw new Error("Malformed container git status response");
    repoId = containerRepoId(
      decodeGitStatusSection(
        rest.slice(CONTAINER_REPO_MARKER.length, next),
        "container git repository identity",
      ),
    );
    rest = rest.slice(next);
  }
  if (rest === GIT_STATUS_MISSING_REF_MARKER) return { kind: "missing", repoId };
  let baseline: "tracking" | "local" | undefined;
  if (rest.startsWith(GIT_STATUS_BASELINE_MARKER)) {
    const next = rest.indexOf(GIT_STATUS_FRAME_START, GIT_STATUS_BASELINE_MARKER.length);
    const value = next === -1 ? "" : rest.slice(GIT_STATUS_BASELINE_MARKER.length, next);
    if (value !== "tracking" && value !== "local") {
      throw new Error("Malformed container git status response");
    }
    baseline = value;
    rest = rest.slice(next);
  }
  let baseOid: string | undefined;
  if (rest.startsWith(GIT_STATUS_BASE_OID_MARKER)) {
    const next = rest.indexOf(GIT_STATUS_FRAME_START, GIT_STATUS_BASE_OID_MARKER.length);
    const value = next === -1 ? "" : rest.slice(GIT_STATUS_BASE_OID_MARKER.length, next);
    if (!/^[0-9a-f]{40,64}$/.test(value))
      throw new Error("Malformed container git status response");
    baseOid = value;
    rest = rest.slice(next);
  }
  if (rest.length === 0) throw new Error("Malformed container git status response");
  const detailed = parseContainerGitStatusSections(rest, includeWorkingTree);
  return {
    kind: "ok",
    repoId,
    ...(baseline ? { baseline } : {}),
    ...(baseOid ? { baseOid } : {}),
    ...detailed,
  };
}

export function parseContainerGitStatusResponse(
  output: string,
  includeWorkingTree: boolean,
): GitFileChange[] {
  return parseContainerGitStatusResponseDetailed(output, includeWorkingTree).changes;
}

export function parseContainerGitStatusResponseDetailed(
  output: string,
  includeWorkingTree: boolean,
): { changes: GitFileChange[]; truncated: boolean } {
  const envelope = parseContainerGitStatusEnvelope(output, includeWorkingTree);
  if (envelope.kind === "not-repo") return { changes: [], truncated: false };
  if (envelope.kind === "missing") {
    throw new Error("Malformed container git status response: target ref is missing");
  }
  return { changes: envelope.changes, truncated: envelope.truncated };
}

function parseContainerGitStatusSections(
  output: string,
  includeWorkingTree: boolean,
): { changes: GitFileChange[]; truncated: boolean; ambiguousPaths?: string[] } {
  // A workspace that is not a git repository exits before emitting any frame.
  if (output.length === 0) return { changes: [], truncated: false };
  const diffStart = output.indexOf(GIT_STATUS_DIFF_MARKER);
  const untrackedStart = output.indexOf(GIT_STATUS_UNTRACKED_MARKER);
  const endStart = output.indexOf(GIT_STATUS_END_MARKER);
  if (
    diffStart !== 0 ||
    untrackedStart < diffStart ||
    endStart < untrackedStart ||
    endStart + GIT_STATUS_END_MARKER.length !== output.length
  ) {
    throw new Error("Malformed container git status response");
  }

  // The script diffs without refreshing the index (it must not write), so the
  // raw records may report stat-only modifications, as in the local scan.
  const changes = withoutStatOnlyModifications(
    parseGitDiffSummary(
      decodeGitStatusSection(
        output.slice(diffStart + GIT_STATUS_DIFF_MARKER.length, untrackedStart),
        "container git diff section",
      ),
    ),
  );
  if (!includeWorkingTree) return { changes, truncated: false };

  const existingPaths = new Set(changes.map((change) => change.path));
  const ambiguousPaths: string[] = [];
  const untrackedOutput = decodeGitStatusSection(
    output.slice(untrackedStart + GIT_STATUS_UNTRACKED_MARKER.length, endStart),
    "container untracked section",
  );
  const untracked = parseContainerUntrackedStats(untrackedOutput);
  for (const change of untracked) {
    if (!existingPaths.has(change.path)) changes.push(change);
    else ambiguousPaths.push(change.path);
  }
  // The scanner stops opening files past the same cap the host applies locally,
  // so the record count is what says whether any went uncounted.
  return {
    changes,
    truncated: untracked.length > UNTRACKED_SCAN_MAX_FILES,
    ...(ambiguousPaths.length > 0 ? { ambiguousPaths } : {}),
  };
}

/** Rate-limits the `git fetch` a local read makes before resolving its baseline. */
export type LocalGitFetches = Pick<GitFetchScheduler, "ensureFetched">;

export async function getLocalGitStatus(
  worktreePath: string,
  targetBranch: string,
  includeUncommitted: boolean,
  fetches: LocalGitFetches,
): Promise<GitFileChange[]> {
  return (await getLocalGitStatusDetailed(worktreePath, targetBranch, includeUncommitted, fetches))
    .changes;
}

export interface ContainerGitStatusDeps {
  /** Runs a script in the container (`dockerExec`). */
  exec: (containerId: string, script: string) => Promise<string>;
  fetches: Pick<ContainerGitFetchPolicy, "observe" | "recover">;
}

/**
 * Reads a container workspace's changes, reporting whether the scan was capped
 * and how current the remote-tracking baseline is.
 *
 * The status exec reads local refs only. With a resolved baseline the fetch
 * policy is consulted (and may start a background fetch that never delays
 * this read). With a missing baseline the policy may perform one bounded
 * recovery fetch — inside this scan's admission slot — after which the
 * baseline is resolved exactly once more; if it is still missing, the
 * missing-target error surfaces as before.
 */
export async function getContainerGitStatusDetailed(
  containerId: string,
  targetBranch: string,
  includeWorkingTree: boolean,
  deps: ContainerGitStatusDeps,
): Promise<{
  changes: GitFileChange[];
  truncated: boolean;
  remote?: WorktreeRemoteFreshness;
  baseOid?: string;
  ambiguousPaths?: string[];
}> {
  const ref = validateGitRefName(targetBranch, "target branch");
  const script = buildContainerGitStatusScript(ref, includeWorkingTree);
  let envelope = parseContainerGitStatusEnvelope(
    await deps.exec(containerId, script),
    includeWorkingTree,
  );
  if (envelope.kind === "missing") {
    // Distinguishes "the requested baseline is not in this container" - which
    // happens when a container is recreated from a different clone - from a
    // corrupt response, so callers do not see both as one opaque exec failure.
    const recovered = await deps.fetches.recover({
      containerId,
      repoId: envelope.repoId,
      ref,
    });
    if (recovered) {
      envelope = parseContainerGitStatusEnvelope(
        await deps.exec(containerId, script),
        includeWorkingTree,
      );
    }
    if (envelope.kind === "missing") {
      throw new Error(`Target ref is not present in the container: ${ref}`);
    }
  }
  if (envelope.kind === "not-repo") return { changes: [], truncated: false };
  const baseline =
    envelope.baseline === "local" && isImmutableCommitRef(ref)
      ? "commit"
      : envelope.baseline === "local"
        ? "local-ref"
        : "tracking-ref";
  const remote = deps.fetches.observe({ containerId, repoId: envelope.repoId, ref }, baseline);
  return {
    changes: envelope.changes,
    truncated: envelope.truncated,
    remote,
    ...(envelope.baseOid ? { baseOid: envelope.baseOid } : {}),
    ...(envelope.ambiguousPaths ? { ambiguousPaths: envelope.ambiguousPaths } : {}),
  };
}

/**
 * Reads a worktree's changes, reporting whether the untracked scan was capped.
 *
 * The two git reads are independent of each other, so they run together: the
 * status read used to wait for the diff to finish before starting, which cost a
 * whole round of process spawn and git startup for nothing. One diff reports
 * status and counts, and the base's commit is the one the resolver verified, so
 * the scan compares against exactly the commit it reports.
 *
 * The reads are read-only: `--no-optional-locks` stops `git status` from
 * opportunistically refreshing and rewriting the index; `diff.autoRefreshIndex`
 * must also be disabled because `git diff` can refresh stat-only changes even
 * with optional locks disabled. That rewrite is an
 * index change the worktree watcher must treat as a hint, so without the flag
 * every watcher-driven scan scheduled its own redundant rescan (and took
 * `index.lock`, which can collide with the user's own Git commands).
 */
export async function getLocalGitStatusDetailed(
  worktreePath: string,
  targetBranch: string,
  includeUncommitted: boolean,
  fetches: LocalGitFetches,
  applicationOwnedWorktree = false,
): Promise<{
  changes: GitFileChange[];
  truncated: boolean;
  /** The immutable commit the comparison resolved to, when it resolved. */
  baseOid?: string;
  /** Untracked paths also present in the tracked diff (index-membership overlap). */
  ambiguousPaths?: string[];
}> {
  validateGitRefName(targetBranch, "target branch");
  await ensureLocalGitExcludeOnce(worktreePath, () =>
    addLocalWorkspaceArtifactsToGitExclude(worktreePath),
  );
  // Diff tracking establishes ownership from environment records before opting
  // into migration. Unknown paths and project homes keep their own settings.
  await removeLegacyWorktreeFsmonitor(worktreePath, applicationOwnedWorktree);

  const base = await resolveLocalGitBaseCommit(worktreePath, targetBranch, fetches);
  const endRef = includeUncommitted ? [] : ["HEAD"];
  // The worktree's own config is not trusted: it must not name a program
  // (filter driver, fsmonitor hook, git hook) that this scan would run. With
  // fsmonitor off, a hung daemon cannot block these reads either, so they need
  // no retry without it.
  const git = [
    ...HARDENED_GIT_CONFIG,
    "--no-optional-locks",
    "-c",
    "diff.autoRefreshIndex=false",
    "-C",
    worktreePath,
  ];
  // Read effective configuration (including includes and worktree config)
  // before any command that can hash worktree bytes. Fail closed on read errors.
  git.push(
    ...(await neutralizeGitFilters(
      async (args) => (await runCommand("git", [...git, ...args], { timeoutMs: 10_000 })).stdout,
    )),
  );
  const [diff, porcelain] = await Promise.all([
    runCommand(
      "git",
      [
        ...git,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--numstat",
        "-z",
        "-M",
        base.oid ?? base.ref,
        ...endRef,
      ],
      {
        timeoutMs: 60_000,
      },
    ),
    includeUncommitted
      ? runCommand("git", [...git, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
          timeoutMs: 60_000,
        })
      : Promise.resolve({ stdout: "" }),
  ]);

  // Without autoRefreshIndex, the raw records may report stat-only modifications.
  // Numstat checks contents and omits them, while retaining real zero-line
  // changes (empty files, mode changes and binary files) as explicit records.
  const changes = withoutStatOnlyModifications(parseGitDiffSummary(diff.stdout));
  const resolved = base.oid ? { baseOid: base.oid } : {};
  if (!includeUncommitted) return { changes, truncated: false, ...resolved };

  const existingPaths = new Set(changes.map((change) => change.path));
  const untrackedPaths: string[] = [];
  const ambiguousPaths: string[] = [];
  for (const line of porcelain.stdout.split("\0").filter(Boolean)) {
    if (!line.startsWith("?? ")) continue;
    const filePath = line.slice(3);
    if (existingPaths.has(filePath)) {
      // Removed from the index but still on disk: the tracked diff already
      // lists it, so it is not double counted — but the result is ambiguous.
      ambiguousPaths.push(filePath);
      continue;
    }
    untrackedPaths.push(filePath);
  }

  // A worktree can hold more untracked files than are worth opening on every
  // change signal. The cap is reported rather than applied silently, so a
  // truncated count never reads as an exact one.
  const truncated = untrackedPaths.length > UNTRACKED_SCAN_MAX_FILES;
  const scanned = truncated ? untrackedPaths.slice(0, UNTRACKED_SCAN_MAX_FILES) : untrackedPaths;

  // Counting lines is one open + a streamed read per file, so a worktree with a
  // few thousand untracked files spends nearly all of its time waiting on the
  // disk. Running a bounded window concurrently keeps that wait overlapped
  // without letting a large worktree exhaust the process file descriptors.
  const additionsPerPath = await mapWithConcurrency(
    scanned,
    UNTRACKED_SCAN_CONCURRENCY,
    (filePath) => countUntrackedFileLines(worktreePath, filePath).catch(() => null),
  );
  retainUntrackedCounts(worktreePath, scanned);

  untrackedPaths.forEach((filePath, index) => {
    const counted = additionsPerPath[index];
    changes.push({
      path: filePath,
      originalPath: undefined,
      filename: path.basename(filePath),
      directory: path.dirname(filePath) === "." ? "" : path.dirname(filePath),
      // Files past the cap are still listed - the user must be able to see them
      // in the Files panel - they just carry no line count.
      additions: counted?.kind === "text" ? counted.lines : 0,
      deletions: 0,
      status: "?",
      ...(counted?.kind === "binary" ? { binary: true as const } : {}),
      ...(!counted || counted.kind === "too-large" || counted.kind === "other"
        ? { countOmitted: true as const }
        : {}),
    });
  });

  return {
    changes,
    truncated,
    ...resolved,
    ...(ambiguousPaths.length > 0 ? { ambiguousPaths } : {}),
  };
}

/**
 * Runs `worker` over `items` with at most `limit` in flight, preserving order.
 *
 * Workers pull from a shared cursor rather than being sliced into fixed batches,
 * so one slow file cannot idle the rest of the window behind it.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = Array.from<R>({ length: items.length });
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  });

  await Promise.all(runners);
  return results;
}

export async function gitRefExists(worktreePath: string, refName: string): Promise<boolean> {
  return runCommand(
    "git",
    ["-C", worktreePath, "rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
    { timeoutMs: 10_000 },
  ).then(
    () => true,
    () => false,
  );
}

async function hasOriginRemote(projectPath: string): Promise<boolean> {
  return runCommand("git", ["-C", projectPath, "remote", "get-url", "origin"], {
    timeoutMs: 10_000,
  }).then(
    () => true,
    () => false,
  );
}

export async function resolveRemoteWorktreeStartPoint(
  projectPath: string,
  baseBranch: string,
  options: { localOnly?: boolean; github?: GitHubTransferContext } = {},
): Promise<string> {
  const branch = validateGitRefName(baseBranch, "base branch");
  // A local-only project (`project init`) has no remote at all: its own branch
  // is the base. Any other checkout without an origin is misconfigured and
  // still fails below rather than silently starting from local state.
  if (options.localOnly && !(await hasOriginRemote(projectPath))) {
    const localRef = `refs/heads/${branch}`;
    if (!(await gitRefExists(projectPath, localRef))) {
      throw new Error(`Base branch not found: ${branch}`);
    }
    return localRef;
  }
  try {
    await runRemoteGit("fetch", ["origin", branch], {
      github: options.github,
      cwd: projectPath,
      timeoutMs: 120_000,
    });
  } catch (error) {
    if (error instanceof CommandFailedError && error.timedOut && !error.outputCloseTimedOut) {
      throw new GitRemoteTimeoutError(error.message, { signal: error.signal });
    }
    if (isMissingRemoteRefFailure(error)) throw new MissingRemoteBaseBranchError(branch);
    throw error;
  }

  const remoteRef = `origin/${branch}`;
  if (!(await gitRefExists(projectPath, remoteRef))) {
    throw new MissingRemoteBaseBranchError(branch);
  }
  return remoteRef;
}

/**
 * True for a full commit SHA, which names the same commit forever.
 *
 * Environments created from a recorded commit pass that SHA as their baseline.
 * Fetching before resolving it cannot change the answer - the commit is already
 * in the worktree it was created from - so the network round trip on every diff
 * poll is pure cost.
 */
export function isImmutableCommitRef(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref.trim());
}

export async function resolveLocalGitBase(
  worktreePath: string,
  targetBranch: string,
  fetches: LocalGitFetches,
): Promise<string> {
  return (await resolveLocalGitBaseCommit(worktreePath, targetBranch, fetches)).ref;
}

/**
 * The ref a local read compares against and, when it resolved, the immutable
 * commit behind it. The check that finds the ref is the read of its commit, so a
 * caller never resolves it twice. An unresolved `oid` is the ref's own error to
 * report: the caller passes `ref` to Git and gets the same failure as ever.
 */
async function resolveLocalGitBaseCommit(
  worktreePath: string,
  targetBranch: string,
  fetches: LocalGitFetches,
): Promise<{ ref: string; oid?: string }> {
  const branch = validateGitRefName(targetBranch, "target branch");
  const commitOf = (ref: string) =>
    runCommand(
      "git",
      [
        ...HARDENED_GIT_CONFIG,
        "-C",
        worktreePath,
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref}^{commit}`,
      ],
      { timeoutMs: 10_000 },
    ).then(
      ({ stdout }) => {
        const oid = stdout.trim();
        return { ref, ...(/^[0-9a-f]{40,64}$/.test(oid) ? { oid } : {}) };
      },
      () => null,
    );

  if (isImmutableCommitRef(branch)) {
    const commit = await commitOf(branch);
    if (commit) return commit;
  }

  // Rate limited and shared across every worktree of this repository, rather
  // than a network round trip per read per environment.
  await fetches.ensureFetched(worktreePath, branch);

  const remoteRef = `origin/${branch}`;
  return (await commitOf(remoteRef)) ?? (await commitOf(branch)) ?? { ref: remoteRef };
}

/**
 * Turns on git's untracked cache for a worktree.
 *
 * `git status` is dominated by walking and stat'ing the tree. The untracked
 * cache remembers which directories had no untracked files and skips re-reading
 * them. It is a one-time setting that speeds up every git call the application
 * makes against this worktree, not only diff stats.
 *
 * fsmonitor is deliberately not enabled. Its daemon made every git call wait
 * for a cookie round trip (about a second on macOS external volumes), could
 * hang and block `git status` outright, and outlived deleted worktrees. See
 * docs/architecture/git-scan-caches.md and {@link removeLegacyWorktreeFsmonitor}.
 *
 * Best effort by design: a repository whose config cannot be written must
 * still work.
 */
export async function enableGitScanCaches(worktreePath: string): Promise<void> {
  // Scoped to this worktree with `--worktree`, never to the shared config. These
  // worktrees hang off a clone the user also drives by hand, and changing how
  // git scans their own repository is not this application's decision to make.
  // `extensions.worktreeConfig` is the one shared write, and it only enables
  // per-worktree config - it changes no behaviour on its own.
  const enabled = await runCommand(
    "git",
    ["-C", worktreePath, "config", "extensions.worktreeConfig", "true"],
    { timeoutMs: 10_000 },
  ).then(
    () => true,
    () => false,
  );
  // Without per-worktree scoping the only way to set these would be to write the
  // shared config, so stop rather than reach outside the worktree.
  if (!enabled) return;

  await runCommand(
    "git",
    ["-C", worktreePath, "config", "--worktree", "core.untrackedCache", "true"],
    { timeoutMs: 10_000 },
  ).catch(() => undefined);
}

function pathHasGitMetadataSegment(relativePath: string): boolean {
  return relativePath.split("/").some((segment) => segment.toLowerCase() === ".git");
}

export function validateWorkspaceMutationPath(relativePath: string, label = "filePath"): string {
  const target = validateRelativeFilePath(relativePath, label);
  if (pathHasGitMetadataSegment(target)) {
    throw new Error(`Invalid ${label}: Git metadata cannot be modified`);
  }
  return target;
}

export async function assertNoLocalSymlinkAncestors(
  worktreePath: string,
  target: string,
): Promise<void> {
  const root = await fs.realpath(worktreePath);
  let current = root;
  const ancestors = target.split("/").slice(0, -1);

  for (const segment of ancestors) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Invalid filePath: symlink ancestor is not allowed: ${target}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Invalid filePath: ancestor is not a directory: ${target}`);
    }
  }
}

/** Batch directories kept under `.orkestrator/initial-prompt`, newest first. */
export const INITIAL_PROMPT_BATCH_RETENTION = 10;
export const INITIAL_PROMPT_PRUNE_BODY = String.raw`
const batches = fs.readdirSync(".", { withFileTypes: true }).flatMap(entry => {
  if (!entry.isDirectory()) return [];
  const stat = fs.lstatSync(entry.name);
  return stat.isDirectory() && !stat.isSymbolicLink() ? [{ name: entry.name, mtimeMs: stat.mtimeMs }] : [];
});
batches.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
for (const stale of batches.slice(Number(keep))) fs.rmSync(stale.name, { recursive: true, force: true });
`;
export const PINNED_INITIAL_PROMPT_PRUNE = String.raw`
const fs = require("node:fs");
const [expectedDev, expectedIno, keep] = process.argv.slice(1);
const cwd = fs.statSync(".");
if (String(cwd.dev) !== expectedDev || String(cwd.ino) !== expectedIno) process.exit(73);
${INITIAL_PROMPT_PRUNE_BODY}`;

/**
 * Drops every initial-prompt batch beyond the newest {@link
 * INITIAL_PROMPT_BATCH_RETENTION}, minus the one about to be created.
 *
 * Each batch owns an unpredictable directory, so a successful write leaves it
 * behind forever - and `docker/workspace-setup.sh` deliberately preserves the
 * directory across re-setup. The traversal follows the same confinement rules
 * as the writer: a symlinked ancestor or entry is skipped, never followed.
 */
export async function pruneLocalInitialPromptBatches(worktreePath: string): Promise<void> {
  let directory = await fs.realpath(worktreePath);
  for (const segment of INITIAL_PROMPT_STAGING_DIRECTORY.split("/")) {
    directory = path.join(directory, segment);
    const stats = await fs.lstat(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return;
  }

  const expected = await fs.lstat(directory);
  await runCommand(
    process.execPath,
    [
      "-e",
      PINNED_INITIAL_PROMPT_PRUNE,
      String(expected.dev),
      String(expected.ino),
      String(INITIAL_PROMPT_BATCH_RETENTION - 1),
    ],
    { cwd: directory, timeoutMs: 30_000 },
  );
}

/** The container-side equivalent of {@link pruneLocalInitialPromptBatches}. */
export function containerPruneInitialPromptBatchesCommand(): string {
  const script = String.raw`
const fs = require("node:fs"), path = require("node:path");
let current = "/workspace";
for (const segment of ${JSON.stringify(INITIAL_PROMPT_STAGING_DIRECTORY.split("/"))}) {
  if (current === "/workspace") process.chdir(current);
  let stat; try { stat = fs.lstatSync(segment); } catch { process.exit(0); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) process.exit(0);
  process.chdir(segment);
  const pinnedSegment = fs.statSync(".");
  if (pinnedSegment.dev !== stat.dev || pinnedSegment.ino !== stat.ino) process.exit(73);
  current = path.join(current, segment);
}
const keep = ${INITIAL_PROMPT_BATCH_RETENTION - 1};
${INITIAL_PROMPT_PRUNE_BODY}`;
  return `node -e ${quoteShell(script)}`;
}

export const CONTAINER_PINNED_ATTACHMENT_WRITE = String.raw`
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const [workspaceRoot, relativeDirectory, filename, expectedBytes, readyToken, writeMode, fileMode, ancestorMode, publishBy] = process.argv.slice(1);
let current = workspaceRoot;
const root = fs.lstatSync(current);
if (root.isSymbolicLink() || !root.isDirectory()) process.exit(73);
process.chdir(current);
const pinnedRoot = fs.statSync(".");
if (pinnedRoot.dev !== root.dev || pinnedRoot.ino !== root.ino) process.exit(73);
for (const segment of relativeDirectory.split("/")) {
  try {
    const stat = fs.lstatSync(segment);
    if (stat.isSymbolicLink() || !stat.isDirectory()) process.exit(73);
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
    if (ancestorMode === "existing") {
      process.stderr.write("ENOENT_ANCESTOR");
      process.exit(77);
    }
    try { fs.mkdirSync(segment, { mode: 0o700 }); }
    catch (mkdirError) { if (!mkdirError || mkdirError.code !== "EEXIST") throw mkdirError; }
  }
  const expected = fs.lstatSync(segment);
  process.chdir(segment);
  const pinned = fs.statSync(".");
  if (pinned.dev !== expected.dev || pinned.ino !== expected.ino) process.exit(73);
}
const assertDirectoryStillNamed = () => {
  let current = workspaceRoot, named;
  try {
    named = fs.lstatSync(current);
    if (named.isSymbolicLink() || !named.isDirectory()) throw new Error("invalid root");
    for (const segment of relativeDirectory.split("/")) {
      current = path.join(current, segment);
      named = fs.lstatSync(current);
      if (named.isSymbolicLink() || !named.isDirectory()) throw new Error("invalid ancestor");
    }
  } catch { const error = new Error("workspace directory changed"); error.code = "ESTALE_DIRECTORY"; throw error; }
  const pinned = fs.statSync(".");
  if (named.dev !== pinned.dev || named.ino !== pinned.ino) {
    const error = new Error("workspace directory changed"); error.code = "ESTALE_DIRECTORY"; throw error;
  }
};
// Linear downloads use a two-phase write. A docker client disconnect can
// leave its exec running, so EOF alone must never authorize a rename.
if (publishBy) {
  const deadline = Number(publishBy);
  const stop = () => process.exit(78);
  if (!(deadline > Date.now())) stop();
  const timer = setTimeout(stop, deadline - Date.now());
  const maxEncoded = Math.ceil(Number(expectedBytes) / 3) * 4;
  const chunks = [];
  let encoded = 0, received = false, staged = false, authorized = false;
  const temp = "." + filename + "." + crypto.randomUUID() + ".tmp";
  const discard = () => {
    if (!authorized) try { fs.unlinkSync(temp); } catch {}
  };
  process.on("exit", discard);
  const fail = () => { discard(); stop(); };
  const stage = async () => {
    assertDirectoryStillNamed();
    const content = Buffer.from(Buffer.concat(chunks).toString("ascii"), "base64");
    chunks.length = 0;
    if (content.length !== Number(expectedBytes)) return fail();
    const file = await fs.promises.open(temp, "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.chmod(Number(fileMode));
      await file.sync();
    } finally {
      await file.close();
    }
    staged = true;
    process.stdout.write("LINEAR_FILE_STAGED\n");
  };
  const publish = () => {
    if (!staged || Date.now() >= deadline) return fail();
    try {
      assertDirectoryStillNamed();
      if (Date.now() >= deadline) return fail();
      fs.renameSync(temp, filename);
      authorized = true;
      clearTimeout(timer);
    } catch {
      fail();
    }
  };
  let commit = "";
  process.stdin.on("data", chunk => {
    if (received) {
      if (commit.length + chunk.length > 8) return fail();
      commit += chunk.toString("ascii");
      if (commit === "publish\n") publish();
      return;
    }
    const newline = chunk.indexOf(10);
    const data = newline === -1 ? chunk : chunk.subarray(0, newline);
    encoded += data.length;
    if (encoded > maxEncoded) return fail();
    chunks.push(data);
    if (newline === -1) return;
    if (newline !== chunk.length - 1 || encoded !== maxEncoded) return fail();
    received = true;
    void stage().catch(fail);
  });
  process.stdin.on("end", () => {
    if (!authorized) fail();
  });
  process.stdin.on("error", fail);
} else {
if (readyToken) process.stdout.write(readyToken + "\n");
const chunks = []; let encodedBytes = 0;
process.stdin.on("data", chunk => { encodedBytes += chunk.length; if (encodedBytes > Number(expectedBytes) * 2 + 16) process.exit(74); chunks.push(chunk); });
process.stdin.on("end", () => {
  const content = Buffer.from(Buffer.concat(chunks).toString("ascii"), "base64");
  if (content.length !== Number(expectedBytes)) process.exit(74);
  const temp = "." + filename + "." + crypto.randomUUID() + ".tmp";
  let fd, identity, published = false;
  try {
    assertDirectoryStillNamed();
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    identity = fs.fstatSync(fd);
    fs.writeFileSync(fd, content); if (fileMode) fs.fchmodSync(fd, Number(fileMode)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    if (writeMode === "overwrite") fs.renameSync(temp, filename);
    else { fs.linkSync(temp, filename); fs.unlinkSync(temp); }
    published = true;
    const publishedStat = fs.lstatSync(filename);
    if (!publishedStat.isFile() || publishedStat.isSymbolicLink() || publishedStat.dev !== identity.dev || publishedStat.ino !== identity.ino) process.exit(75);
    assertDirectoryStillNamed();
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    if (published && writeMode !== "overwrite") try {
      const current = fs.lstatSync(filename);
      if (identity && current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(filename);
    } catch {}
    try {
      const current = fs.lstatSync(temp);
      if (identity && current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(temp);
    } catch {}
    process.stderr.write(error && error.code || "WRITE_FAILED"); process.exit(76);
  }
});
}
`;

export const CONTAINER_PINNED_ATTACHMENT_REMOVE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const [workspaceRoot, relativeDirectory, readyToken] = process.argv.slice(1);
const segments = relativeDirectory.split("/"), batch = segments.pop();
let current = workspaceRoot;
const root = fs.lstatSync(current);
if (root.isSymbolicLink() || !root.isDirectory()) process.exit(0);
process.chdir(current);
const pinnedRoot = fs.statSync(".");
if (pinnedRoot.dev !== root.dev || pinnedRoot.ino !== root.ino) process.exit(0);
for (const segment of segments) {
  let stat; try { stat = fs.lstatSync(segment); } catch { process.exit(0); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) process.exit(0);
  process.chdir(segment);
  const pinned = fs.statSync(".");
  if (pinned.dev !== stat.dev || pinned.ino !== stat.ino) process.exit(0);
}
let target; try { target = fs.lstatSync(batch); } catch { process.exit(0); }
if (!target.isDirectory() || target.isSymbolicLink()) process.exit(0);
const remove = () => fs.rmSync(batch, { recursive: true, force: true });
if (readyToken) {
  process.stdout.write(readyToken + "\n");
  process.stdin.resume();
  process.stdin.on("end", remove);
} else remove();
`;

export function containerRemoveInitialPromptBatchCommand(relativeDirectory: string): string {
  const safeDirectory = validateRelativeFilePath(relativeDirectory, "attachment directory");
  return `node -e ${quoteShell(CONTAINER_PINNED_ATTACHMENT_REMOVE)} -- /workspace ${quoteShell(safeDirectory)}`;
}

/**
 * Writes one command-owned workspace artifact without following a repository
 * symlink. Attachment batches use an unpredictable, newly-created directory,
 * and the final file is opened with O_EXCL + O_NOFOLLOW.
 */
export function writeConfinedLocalArtifact(
  worktreePath: string,
  relativePath: string,
  payload: string | Buffer,
): Promise<string> {
  return writeConfinedFile(worktreePath, relativePath, payload, { exclusive: true });
}

export async function removeLocalWorkspacePath(
  worktreePath: string,
  target: string,
): Promise<void> {
  await assertNoLocalSymlinkAncestors(worktreePath, target);
  await assertNoNestedRepositories(worktreePath, target);
  // `-r` and `-d` let the same removal take a whole folder; for a file they
  // change nothing.
  await runCommand(
    "git",
    ["--literal-pathspecs", "-C", worktreePath, "rm", "-r", "-f", "--ignore-unmatch", "--", target],
    { timeoutMs: 30_000 },
  );
  // Git clean understands worktree boundaries and does not traverse a symlinked
  // parent. It handles the untracked/ignored case left behind by git rm.
  await runCommand(
    "git",
    ["--literal-pathspecs", "-C", worktreePath, "clean", "-f", "-d", "-x", "--", target],
    {
      timeoutMs: 30_000,
    },
  );
  // Git clean skips a nested repository (it would need `-ff`), so a folder
  // holding one survives. Report that rather than claim the folder is gone.
  const remaining = await fs.lstat(path.join(worktreePath, target)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (remaining) {
    // Same wording as `remove_path` in the container script.
    throw new Error(`${target} was not fully deleted: it contains a nested Git repository`);
  }
}

export async function gitPathExistsAtRef(
  worktreePath: string,
  refName: string,
  target: string,
): Promise<boolean> {
  const { stdout } = await runCommand(
    "git",
    ["-C", worktreePath, "ls-tree", "-z", "--name-only", refName, "--", target],
    { timeoutMs: 10_000 },
  );
  return stdout.split("\0").includes(target);
}

export async function findLocalRenamePair(
  worktreePath: string,
  base: string,
  target: string,
): Promise<{ source: string; destination: string } | null> {
  const { stdout } = await runCommand(
    "git",
    ["-C", worktreePath, "diff", "--name-status", "-z", "-M", base],
    { timeoutMs: 60_000 },
  );
  const fields = stdout.split("\0");
  for (let index = 0; index < fields.length;) {
    const status = fields[index++] ?? "";
    if (!status) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const source = fields[index++] ?? "";
      const destination = fields[index++] ?? "";
      if (status.startsWith("R") && (source === target || destination === target)) {
        return { source, destination };
      }
    } else {
      index += 1;
    }
  }
  return null;
}

export async function restoreLocalPathFromBase(
  worktreePath: string,
  base: string,
  target: string,
): Promise<void> {
  await assertNoLocalSymlinkAncestors(worktreePath, target);
  if (await gitPathExistsAtRef(worktreePath, base, target)) {
    await runCommand(
      "git",
      ["-C", worktreePath, "restore", `--source=${base}`, "--staged", "--worktree", "--", target],
      { timeoutMs: 30_000 },
    );
  } else {
    await removeLocalWorkspacePath(worktreePath, target);
  }
}

export async function revertLocalFile(
  worktreePath: string,
  relativePath: string,
  targetBranch: string,
  fetches: LocalGitFetches,
): Promise<string> {
  const target = validateWorkspaceMutationPath(relativePath);
  const base = await resolveLocalGitBase(worktreePath, targetBranch, fetches);
  if (!(await gitRefExists(worktreePath, base))) {
    throw new Error(`Target ref not found: ${targetBranch}`);
  }
  const rename = await findLocalRenamePair(worktreePath, base, target);
  if (rename) {
    const source = validateWorkspaceMutationPath(rename.source);
    const destination = validateWorkspaceMutationPath(rename.destination);
    // Preflight both endpoints before changing either one so a rejected
    // destination cannot leave a half-reverted rename behind.
    await assertNoLocalSymlinkAncestors(worktreePath, source);
    await assertNoLocalSymlinkAncestors(worktreePath, destination);
    await restoreLocalPathFromBase(worktreePath, base, source);
    await restoreLocalPathFromBase(worktreePath, base, destination);
  } else {
    await restoreLocalPathFromBase(worktreePath, base, target);
  }

  return target;
}

export async function deleteLocalFile(worktreePath: string, relativePath: string): Promise<string> {
  const target = validateWorkspaceMutationPath(relativePath);
  await removeLocalWorkspacePath(worktreePath, target);
  return target;
}

export function resolveWorkspaceFileMove(
  relativePath: string,
  destinationDirectory: string,
): { source: string; directory: string; destination: string } {
  const source = validateWorkspaceMutationPath(relativePath, "sourcePath");
  const directory =
    destinationDirectory === "."
      ? "."
      : validateWorkspaceMutationPath(destinationDirectory, "destinationDirectory");
  const destination = validateWorkspaceMutationPath(
    path.posix.join(directory, path.posix.basename(source)),
    "destinationPath",
  );
  return { source, directory, destination };
}

/** Move one regular file between directories without replacing an existing path. */
export async function moveLocalFile(
  worktreePath: string,
  relativePath: string,
  destinationDirectory: string,
): Promise<string> {
  const move = resolveWorkspaceFileMove(relativePath, destinationDirectory);

  if (move.source === move.destination) {
    throw new Error(
      `File is already in ${move.directory === "." ? "the workspace root" : move.directory}`,
    );
  }
  await moveConfinedFile(worktreePath, move.source, move.destination);
  return move.destination;
}

/** Resolve a replacement leaf name for a file or folder in the same parent. */
export function resolveWorkspaceFileRename(
  relativePath: string,
  newName: string,
  expectedKind: WorkspaceRenameKind = "file",
): { source: string; directory: string; destination: string } {
  const name = newName.trim();
  if (name.length === 0) {
    throw new Error("Invalid newName: name is required");
  }
  const maxBytes =
    expectedKind === "folder" ? MAX_WORKSPACE_FOLDER_NAME_BYTES : MAX_WORKSPACE_FILE_NAME_BYTES;
  if (Buffer.byteLength(name, "utf8") > maxBytes) {
    throw new Error(`Invalid newName: name exceeds ${maxBytes} bytes`);
  }
  if (name === "." || name === "..") {
    throw new Error("Invalid newName: path must stay inside the workspace");
  }
  if (name.toLowerCase() === ".git") {
    throw new Error("Invalid newName: Git metadata cannot be modified");
  }
  if (name.includes("/") || name.includes("\\")) {
    throw new Error("Invalid newName: path separators are not allowed");
  }

  // The tree lists literal POSIX names. Converting a backslash to a separator
  // could rename a different entry, so reject it before path normalization.
  if (relativePath.includes("\\")) {
    throw new Error("Cannot rename a source path containing a backslash");
  }
  const source = validateWorkspaceMutationPath(relativePath, "filePath");
  const directory = path.posix.dirname(source);
  const destination = validateWorkspaceMutationPath(
    directory === "." ? name : path.posix.join(directory, name),
    "destinationPath",
  );
  if (path.posix.basename(destination) !== name) {
    throw new Error("Invalid newName: path must stay inside the workspace");
  }
  if (destination === source) {
    const noun = expectedKind === "folder" ? "Folder" : "File";
    throw new Error(`${noun} is already named ${name}`);
  }
  return { source, directory, destination };
}

/**
 * Rename one regular file or folder in place without replacing an existing
 * path. A folder keeps its contents; only its own name changes.
 */
export async function renameLocalFile(
  worktreePath: string,
  relativePath: string,
  newName: string,
  expectedKind: WorkspaceRenameKind = "file",
): Promise<string> {
  const rename = resolveWorkspaceFileRename(relativePath, newName, expectedKind);
  const options = { renameKind: expectedKind };

  if (rename.source.toLowerCase() !== rename.destination.toLowerCase()) {
    await moveConfinedFile(worktreePath, rename.source, rename.destination, {}, options);
    return rename.destination;
  }

  // A case-only rename collides with itself on case-insensitive filesystems
  // (the macOS default), so stage through a unique sibling name. The staged
  // file is restored if the final no-replace rename is refused. Keep the
  // staging name independent of the source's length.
  const stagedName = `.${randomUUID()}.rename`;
  const staged =
    rename.directory === "." ? stagedName : path.posix.join(rename.directory, stagedName);
  await moveConfinedFile(worktreePath, rename.source, staged, {}, options);
  try {
    await moveConfinedFile(worktreePath, staged, rename.destination, {}, options);
  } catch (error) {
    try {
      await moveConfinedFile(worktreePath, staged, rename.source, {}, options);
    } catch (rollbackError) {
      throw new Error(
        `Rename failed and the original path could not be restored. Recover the original from ${staged}. ${error instanceof Error ? error.message : String(error)}`,
        { cause: rollbackError },
      );
    }
    throw error;
  }
  return rename.destination;
}

/** Resolve one externally supplied leaf filename against an existing workspace directory. */
export function resolveWorkspaceExternalFileCopy(
  destinationDirectory: string,
  fileName: string,
): { directory: string; fileName: string; destination: string } {
  if (fileName.length === 0) {
    throw new Error("Invalid fileName: name is required");
  }
  if (Buffer.byteLength(fileName, "utf8") > MAX_WORKSPACE_FILE_NAME_BYTES) {
    throw new Error(`Invalid fileName: name exceeds ${MAX_WORKSPACE_FILE_NAME_BYTES} bytes`);
  }
  if (fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")) {
    throw new Error("Invalid fileName: path separators are not allowed");
  }

  const directory =
    destinationDirectory === "."
      ? "."
      : validateWorkspaceMutationPath(destinationDirectory, "destinationDirectory");
  const destination = validateWorkspaceMutationPath(
    directory === "." ? fileName : path.posix.join(directory, fileName),
    "destinationPath",
  );
  if (path.posix.basename(destination) !== fileName) {
    throw new Error("Invalid fileName: path must stay inside the workspace");
  }
  return { directory, fileName, destination };
}

/** Copy one browser-supplied file into an existing local-worktree directory. */
export async function copyExternalFileToLocalWorkspace(
  worktreePath: string,
  destinationDirectory: string,
  fileName: string,
  payload: string | Buffer,
): Promise<string> {
  const copy = resolveWorkspaceExternalFileCopy(destinationDirectory, fileName);
  try {
    await writeConfinedFile(worktreePath, copy.destination, payload, {
      exclusive: true,
      createAncestors: false,
      label: "destinationPath",
      fileMode: 0o644,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("(EEXIST)")) {
      throw new Error(`A file already exists at ${copy.destination}`);
    }
    if (message.includes("(ENOENT_ANCESTOR)")) {
      throw new Error(
        copy.directory === "."
          ? "Workspace root is not available"
          : `Destination directory no longer exists: ${copy.directory}`,
      );
    }
    throw error;
  }
  return copy.destination;
}

/** Resolve one leaf name against the exact workspace directory selected in the tree. */
export function resolveWorkspaceLeafCreate(
  parentDirectory: string,
  entryName: string,
  kind: "file" | "folder",
  options: { literalName?: boolean } = {},
): { directory: string; name: string; entryPath: string } {
  const label = `${kind}Name`;
  const maxBytes =
    kind === "file" ? MAX_WORKSPACE_FILE_NAME_BYTES : MAX_WORKSPACE_FOLDER_NAME_BYTES;
  const name = options.literalName ? entryName : entryName.trim();
  if (name.length === 0) {
    throw new Error(`Invalid ${label}: name is required`);
  }
  if (Buffer.byteLength(name, "utf8") > maxBytes) {
    throw new Error(`Invalid ${label}: name exceeds ${maxBytes} bytes`);
  }
  if (name === "." || name === "..") {
    throw new Error(`Invalid ${label}: path must stay inside the workspace`);
  }
  if (name.toLowerCase() === ".git") {
    throw new Error(`Invalid ${label}: Git metadata cannot be modified`);
  }
  if (name.includes("/") || name.includes("\\")) {
    throw new Error(`Invalid ${label}: path separators are not allowed`);
  }
  if (parentDirectory.includes("\\")) {
    throw new Error("Invalid parentDirectory: folder paths cannot contain a backslash");
  }

  const directory =
    parentDirectory === "."
      ? "."
      : validateWorkspaceMutationPath(parentDirectory, "parentDirectory");
  const entryPath = validateWorkspaceMutationPath(
    directory === "." ? name : path.posix.join(directory, name),
    `${kind}Path`,
  );
  if (path.posix.basename(entryPath) !== name) {
    throw new Error(`Invalid ${label}: path must stay inside the workspace`);
  }
  return { directory: path.posix.dirname(entryPath), name, entryPath };
}

export function resolveWorkspaceFolderCreate(
  parentDirectory: string,
  folderName: string,
  options?: { literalName?: boolean },
): { directory: string; folderPath: string } {
  const { directory, entryPath } = resolveWorkspaceLeafCreate(
    parentDirectory,
    folderName,
    "folder",
    options,
  );
  return { directory, folderPath: entryPath };
}

/** Interpret the codes and markers emitted by the pinned container writer. */
export function containerAttachmentWriteFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const exitCode = error instanceof CommandFailedError ? error.exitCode : undefined;
  if ((exitCode === 76 || exitCode === undefined) && message.includes("EEXIST")) return "exists";
  if ((exitCode === 77 || exitCode === undefined) && message.includes("ENOENT_ANCESTOR")) {
    return "missing-parent";
  }
  if (exitCode === 73) return "invalid-parent";
  return "unknown";
}

/** Create one empty directory without replacing an existing path. */
export async function createLocalFolder(
  worktreePath: string,
  parentDirectory: string,
  folderName: string,
  testHooks?: Parameters<typeof createConfinedDirectory>[2],
): Promise<string> {
  const created = resolveWorkspaceFolderCreate(parentDirectory, folderName);
  try {
    await createConfinedDirectory(worktreePath, created.folderPath, testHooks);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("Parent directory does not exist")) {
      throw new Error(
        created.directory === "."
          ? "Workspace root is not available"
          : `Parent directory does not exist: ${created.directory}`,
      );
    }
    throw error;
  }
  return created.folderPath;
}

export const CONTAINER_PINNED_FOLDER_CREATE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const { dlopen, FFIType, ptr, read } = require("bun:ffi");
const [rootPath, directory, folderPath, readyToken] = process.argv.slice(1);
const parentDirectory = path.posix.dirname(folderPath);
const folderName = path.posix.basename(folderPath);
const encoded = value => Buffer.from(value + "\0");
const isMac = process.platform === "darwin";
const library = isMac
  ? dlopen("/usr/lib/libSystem.B.dylib", {
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      readlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    })
  : dlopen("libc.so.6", {
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      readlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    });
const fds = [];
const errno = () => read.i32(isMac ? library.symbols.__error() : library.symbols.__errno_location(), 0);
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
const openAt = (parentFd, name, flags) => {
  const nameBytes = encoded(name);
  const fd = library.symbols.openat(parentFd, ptr(nameBytes), flags, 0);
  if (fd >= 0) fds.push(fd);
  return fd;
};
const fail = message => { throw new Error(message); };
const isLoop = code => code === 40 || code === 62;
const isSymlinkName = (parentFd, name) => {
  const scratch = Buffer.alloc(1);
  return library.symbols.readlinkat(parentFd, ptr(encoded(name)), ptr(scratch), 1) >= 0;
};
const openDirectory = (rootFd, relativeDirectory, label) => {
  let current = openAt(rootFd, ".", directoryFlags);
  if (current < 0) fail(label + " is not available");
  const segments = relativeDirectory === "." ? [] : relativeDirectory.split("/");
  for (const segment of segments) {
    const next = openAt(current, segment, directoryFlags);
    if (next < 0) {
      const code = errno();
      if (code === 2) fail(label + " does not exist: " + relativeDirectory);
      if (isLoop(code) || isSymlinkName(current, segment)) fail("symlink ancestor is not allowed: " + folderPath);
      fail("ancestor is not a directory: " + folderPath);
    }
    current = next;
  }
  return current;
};
const assertStillNamed = (relativeDirectory, fd) => {
  const namedPath = relativeDirectory === "." ? rootPath : path.join(rootPath, relativeDirectory);
  let named;
  try { named = fs.lstatSync(namedPath); }
  catch { fail("Workspace directory changed while the folder was being created; please try again"); }
  const pinned = fs.fstatSync(fd);
  if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== pinned.dev || named.ino !== pinned.ino) {
    fail("Workspace directory changed while the folder was being created; please try again");
  }
};
let rootFd;
try {
  rootFd = fs.openSync(rootPath, directoryFlags);
  const parentFd = openDirectory(rootFd, parentDirectory === "." ? "." : directory, "Parent directory");
  if (readyToken) {
    process.stdout.write(readyToken + "\n");
    fs.readFileSync(0);
  }
  assertStillNamed(parentDirectory, parentFd);
  const nameBytes = encoded(folderName);
  const created = library.symbols.mkdirat(parentFd, ptr(nameBytes), 0o777);
  if (created !== 0) {
    const code = errno();
    if (code === 17) fail("A file or folder already exists at " + folderPath);
    if (code === 2) fail("Parent directory does not exist: " + directory);
    if (isLoop(code)) fail("symlink ancestor is not allowed: " + folderPath);
    fail("Unable to create folder safely: " + folderPath);
  }
  assertStillNamed(parentDirectory, parentFd);
} catch (error) {
  process.stderr.write(error && error.message ? error.message : "Unable to create folder safely");
  process.exitCode = 1;
} finally {
  for (const fd of fds.reverse()) library.symbols.close(fd);
  if (rootFd !== undefined) fs.closeSync(rootFd);
  library.close();
}
`.trim();

export function containerCreateFolderCommand(directory: string, folderPath: string): string {
  return `
    set -euo pipefail
    cd /workspace
    directory=${quoteShell(directory)}
    folderPath=${quoteShell(folderPath)}
    ${CONTAINER_SAFE_MUTATION_FUNCTIONS}
    assert_safe_path "$folderPath"
    bun -e ${quoteShell(CONTAINER_PINNED_FOLDER_CREATE)} -- /workspace "$directory" "$folderPath"
  `;
}

export async function requireLocalMutationEnvironment(
  storage: StorageService,
  environmentId: string,
): Promise<Environment> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (environment.environmentType !== "local" || !environment.worktreePath) {
    throw new Error(`Environment is not a local worktree: ${environmentId}`);
  }
  return reconcileProjectHomeEnvironment(environment, storage);
}

export async function requireContainerMutationEnvironment(
  storage: StorageService,
  environmentId: string,
): Promise<Environment> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (environment.environmentType === "local" || !environment.containerId) {
    throw new Error(`Environment is not containerized: ${environmentId}`);
  }
  return environment;
}

export const CONTAINER_SAFE_MUTATION_FUNCTIONS = [
  "assert_safe_path() {",
  '  local candidate="$1"',
  "  local part part_folded index",
  "  local -a parts=()",
  '  IFS=/ read -r -a parts <<< "$candidate"',
  '  for part in "${parts[@]}"; do',
  '    part_folded=$(printf "%s" "$part" | tr "[:upper:]" "[:lower:]")',
  '    if [ "$part_folded" = ".git" ]; then',
  '      echo "Git metadata cannot be modified" >&2',
  "      return 1",
  "    fi",
  "  done",
  "  local current=/workspace",
  "  for ((index = 0; index < ${#parts[@]} - 1; index++)); do",
  '    current="$current/${parts[$index]}"',
  '    if [ -L "$current" ]; then',
  '      echo "Symlink ancestor is not allowed: $candidate" >&2',
  "      return 1",
  "    fi",
  '    if [ -e "$current" ] && [ ! -d "$current" ]; then',
  '      echo "Path ancestor is not a directory: $candidate" >&2',
  "      return 1",
  "    fi",
  "  done",
  "}",
  "remove_path() {",
  '  local candidate="$1"',
  '  assert_safe_path "$candidate" || return 1',
  `  node -e ${quoteShell(containerRemovalPreflightScript())} -- /workspace "$candidate" || return 1`,
  '  git --literal-pathspecs rm -r -f --ignore-unmatch -- "$candidate"',
  '  git --literal-pathspecs clean -f -d -x -- "$candidate"',
  '  if [ -e "$candidate" ] || [ -L "$candidate" ]; then',
  '    echo "$candidate was not fully deleted: it contains a nested Git repository" >&2',
  "    return 1",
  "  fi",
  "}",
].join("\n");

export interface ContainerRevertDeps {
  /** Runs a script in the container (`dockerExec`). */
  exec: (containerId: string, script: string) => Promise<string>;
  fetches: Pick<ContainerGitFetchPolicy, "refreshForAction">;
  /** The shared `git-docker-scan` pool, so the fetch never overlaps a scan of the container. */
  admission?: Pick<WorkAdmissionPool, "run"> | null;
}

/**
 * `revert_container_file`: refresh the comparison base through the container
 * fetch policy, then revert. The policy's fetch replaces the script's old
 * inline `git fetch ... || true` and keeps its contract: the revert waits for
 * one bounded fetch, and nothing about that fetch (refused admission, a
 * failing remote, a failed identity probe) stops the revert, which then
 * resolves the base from local refs exactly as the old script did after a
 * failed fetch.
 */
export async function revertContainerFile(
  containerId: string,
  target: string,
  branch: string,
  deps: ContainerRevertDeps,
): Promise<void> {
  const refresh = async () => {
    // A workspace can be replaced between the last scan and this action.
    // Only a fresh identity can authorize skipping the recovery fetch.
    const repoId = parseContainerRepoProbe(
      await deps.exec(containerId, CONTAINER_REPO_PROBE_SCRIPT),
    );
    await deps.fetches.refreshForAction({ containerId, repoId, ref: branch });
  };
  try {
    if (deps.admission) {
      await deps.admission.run(
        {
          kind: "git-fetch-container",
          priority: "interactive",
          target: worktreeTargetKey({ containerId }),
        },
        refresh,
      );
    } else {
      await refresh();
    }
  } catch {
    // As before: a fetch that could not run leaves the local refs to decide.
  }
  await deps.exec(containerId, containerRevertFileCommand(target, branch));
}

/**
 * Reverts one path to the comparison base, resolved exactly as before:
 * `origin/<branch>`, then the local `<branch>`. The fetch that used to run
 * inline here (`git fetch origin "$branch" || true`) is now the caller's, through
 * `ContainerGitFetchPolicy.refreshForAction` (see `revertContainerFile`), so
 * the script itself never touches the network. Container-owned Git/SSH
 * configuration; excluded from the host runRemoteGit boundary.
 */
export function containerRevertFileCommand(target: string, branch: string): string {
  return `
    set -euo pipefail
    cd /workspace
    branch=${quoteShell(branch)}
    target=${quoteShell(target)}
    ${CONTAINER_SAFE_MUTATION_FUNCTIONS}
    if git rev-parse --verify --quiet "origin/$branch^{commit}" >/dev/null; then
      base="origin/$branch"
    elif git rev-parse --verify --quiet "$branch^{commit}" >/dev/null; then
      base="$branch"
    else
      echo "Target ref not found: $branch" >&2
      exit 1
    fi

    diff_file=$(mktemp)
    tree_file=$(mktemp)
    trap 'rm -f "$diff_file" "$tree_file"' EXIT
    if ! git diff --name-status -z -M "$base" > "$diff_file"; then
      exit 1
    fi

    source_path=""
    destination_path=""
    while IFS= read -r -d '' status; do
      case "$status" in
        R*|C*)
          IFS= read -r -d '' old_path || exit 1
          IFS= read -r -d '' new_path || exit 1
          if [[ "$status" == R* ]] && { [ "$old_path" = "$target" ] || [ "$new_path" = "$target" ]; }; then
            source_path="$old_path"
            destination_path="$new_path"
            break
          fi
          ;;
        *)
          IFS= read -r -d '' changed_path || exit 1
          ;;
      esac
    done < "$diff_file"

    restore_path() {
      local candidate="$1"
      local found=0
      assert_safe_path "$candidate" || return 1
      if ! git ls-tree -z --name-only "$base" -- "$candidate" > "$tree_file"; then
        return 1
      fi
      while IFS= read -r -d '' base_path; do
        if [ "$base_path" = "$candidate" ]; then
          found=1
          break
        fi
      done < "$tree_file"
      if [ "$found" -eq 1 ]; then
        git restore --source="$base" --staged --worktree -- "$candidate"
      else
        remove_path "$candidate"
      fi
    }

    if [ -n "$source_path" ]; then
      assert_safe_path "$source_path"
      assert_safe_path "$destination_path"
      restore_path "$source_path"
      restore_path "$destination_path"
    else
      restore_path "$target"
    fi
  `;
}

export function containerDeleteFileCommand(target: string): string {
  return `
    set -euo pipefail
    cd /workspace
    target=${quoteShell(target)}
    ${CONTAINER_SAFE_MUTATION_FUNCTIONS}
    remove_path "$target"
  `;
}

export const CONTAINER_PINNED_FILE_MOVE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const { dlopen, FFIType, ptr, read } = require("bun:ffi");
const [rootPath, source, , destination, mode] = process.argv.slice(1);
const sourceParent = path.posix.dirname(source), destinationParent = path.posix.dirname(destination);
const isFolder = mode === "rename-folder-in-place";
const renameInPlace = isFolder || mode === "rename-file-in-place";
const assertNoNestedRepositories = ${assertNoNestedRepositories.toString()};
const sourceName = path.posix.basename(source), destinationName = path.posix.basename(destination);
const encoded = value => Buffer.from(value + "\0");
const isMac = process.platform === "darwin";
const commonSymbols = {
  openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
};
const renameSymbol = { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 };
const library = isMac
  ? dlopen("/usr/lib/libSystem.B.dylib", { ...commonSymbols, renameatx_np: renameSymbol, __error: { args: [], returns: FFIType.ptr } })
  : dlopen("libc.so.6", { ...commonSymbols, renameat2: renameSymbol, __errno_location: { args: [], returns: FFIType.ptr } });
const fds = [];
const errno = () => read.i32(isMac ? library.symbols.__error() : library.symbols.__errno_location(), 0);
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
const openAt = (parentFd, name, flags) => {
  const nameBytes = encoded(name);
  const fd = library.symbols.openat(parentFd, ptr(nameBytes), flags, 0);
  if (fd >= 0) fds.push(fd);
  return fd;
};
const fail = message => { throw new Error(message); };
const openDirectory = (rootFd, relativeDirectory, label) => {
  let current = openAt(rootFd, ".", directoryFlags);
  if (current < 0) fail(label + " is not available");
  const segments = relativeDirectory === "." ? [] : relativeDirectory.split("/");
  for (const segment of segments) {
    const next = openAt(current, segment, directoryFlags);
    if (next < 0) fail(errno() === 2 ? label + " no longer exists" : label + " is not a directory");
    current = next;
  }
  return current;
};
const assertStillNamed = (relativeDirectory, fd) => {
  const namedPath = relativeDirectory === "." ? rootPath : path.join(rootPath, relativeDirectory);
  let named;
  try { named = fs.lstatSync(namedPath); }
  catch { fail("Workspace directory changed while the file was being moved; please try again"); }
  const pinned = fs.fstatSync(fd);
  if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== pinned.dev || named.ino !== pinned.ino) {
    fail("Workspace directory changed while the file was being moved; please try again");
  }
};
async function move() {
  let rootFd;
  try {
    if (renameInPlace && sourceParent !== destinationParent) {
      fail("A " + (isFolder ? "folder" : "file") + " can only be renamed in place");
    }
    const notMovable = "Source is not a " + (isFolder ? "folder: " : "regular file: ") + source;
    rootFd = fs.openSync(rootPath, directoryFlags);
    const sourceParentFd = openDirectory(rootFd, sourceParent, "Source directory");
    const destinationParentFd = openDirectory(rootFd, destinationParent, "Destination directory");
    assertStillNamed(sourceParent, sourceParentFd);
    const sourceRoot = isMac ? rootPath : "/proc/self/fd/" + sourceParentFd;
    const sourceLeaf = isMac ? source : sourceName;
    const readSource = () => {
      try {
        return fs.lstatSync(path.join(sourceRoot, sourceLeaf));
      } catch (error) {
        if (error.code === "ENOENT") fail("Source no longer exists: " + source);
        if (error.code === "EACCES" || error.code === "EPERM") fail("Permission denied accessing source: " + source);
        throw error;
      }
    };
    const sourceStats = readSource();
    if (isFolder ? !sourceStats.isDirectory() : !sourceStats.isFile()) fail(notMovable);
    if (isFolder) await assertNoNestedRepositories(sourceRoot, sourceLeaf, "rename");
    assertStillNamed(sourceParent, sourceParentFd);
    assertStillNamed(destinationParent, destinationParentFd);
    const currentSource = readSource();
    if (currentSource.dev !== sourceStats.dev || currentSource.ino !== sourceStats.ino ||
        (isFolder ? !currentSource.isDirectory() : !currentSource.isFile())) {
      fail("Source changed while it was being moved: " + source);
    }
    const sourceBytes = encoded(sourceName), destinationBytes = encoded(destinationName);
    const result = isMac
      ? library.symbols.renameatx_np(sourceParentFd, ptr(sourceBytes), destinationParentFd, ptr(destinationBytes), 0x00000004)
      : library.symbols.renameat2(sourceParentFd, ptr(sourceBytes), destinationParentFd, ptr(destinationBytes), 1);
    if (result !== 0) {
      const code = errno();
      if (code === 17) fail((isFolder ? "A file or folder already exists at " : "A file already exists at ") + destination);
      if (code === 2) fail("Source no longer exists: " + source);
      if (code === 18) fail("Source and destination must be on the same filesystem");
      fail("Unable to move file safely: " + source);
    }
    assertStillNamed(destinationParent, destinationParentFd);
  } catch (error) {
    process.stderr.write(error && error.message ? error.message : "Unable to move file safely");
    process.exitCode = 1;
  } finally {
    for (const fd of fds.reverse()) library.symbols.close(fd);
    if (rootFd !== undefined) fs.closeSync(rootFd);
    library.close();
  }
}
void move();
`.trim();

/**
 * Move a regular file inside the container workspace, or rename a file or
 * folder of the specified kind within its current parent.
 */
export function containerMoveFileCommand(
  source: string,
  directory: string,
  destination: string,
  options: { renameKind?: WorkspaceRenameKind } = {},
): string {
  const mode = options.renameKind ? ` rename-${options.renameKind}-in-place` : "";
  return `
    set -euo pipefail
    cd /workspace
    source=${quoteShell(source)}
    directory=${quoteShell(directory)}
    destination=${quoteShell(destination)}
    ${CONTAINER_SAFE_MUTATION_FUNCTIONS}
    assert_safe_path "$source"
    assert_safe_path "$destination"
    if [ "$source" = "$destination" ]; then
      echo "File is already in $directory" >&2
      exit 1
    fi
    bun -e ${quoteShell(CONTAINER_PINNED_FILE_MOVE)} -- /workspace "$source" "$directory" "$destination"${mode}
  `;
}

/**
 * Writes the token file, then points Git at it. An image with the
 * `github-git-credential` capability gets its helper, which reads the file per
 * request, so the token stays out of `~/.gitconfig`. An older image has no
 * helper and keeps the token-bearing rewrite. Pass the helper's path for the
 * former. `""` first drops any helper a copied host config names for GitHub.
 */
/**
 * Fences one credential write inside a container. `sequence` is the config
 * revision; `generation` orders distinct writes of the same revision (a
 * clear after a failed host lookup, then a successful retry), so a delayed
 * older exec cannot undo a newer one. `resume` skips a write whose exact
 * receipt is already present; reuse a generation only to recover the same
 * effect. `unavailable` writes the clear but never a receipt.
 */
export interface GitHubCredentialDelivery {
  sequence: number;
  generation: number;
  resume: boolean;
  unavailable?: boolean;
}

export function buildSyncContainerGitHubCredentialCommand(
  credentialFile = CONTAINER_GITHUB_CREDENTIAL_FILE,
  gitCredentialHelper?: string,
  delivery?: GitHubCredentialDelivery,
): string {
  // A docker exec can outlive its client. Check the receipt under the
  // container lock before replacing either the credential or Git config.
  if (
    delivery &&
    [delivery.sequence, delivery.generation].some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    )
  )
    throw new Error("Invalid GitHub credential revision");
  const fence = delivery
    ? `
  exec 9>"$credential_file.lock"
  flock -w 20 9
  revision="${delivery.sequence} ${delivery.generation}"
  seen="0 0"
  if [ -e "$credential_file.revision" ]; then seen="$(cat "$credential_file.revision")"; fi
  case "$seen" in *" "*) ;; *) seen="$seen 0" ;; esac
  seen_sequence="\${seen%% *}"
  seen_generation="\${seen#* }"
  [[ "$seen_sequence" =~ ^[0-9]+$ && "$seen_generation" =~ ^[0-9]+$ ]] || exit 1
  if [ "$seen_sequence" -gt ${delivery.sequence} ] ||
    { [ "$seen_sequence" -eq ${delivery.sequence} ] && [ "$seen_generation" -gt ${delivery.generation} ]; }; then
    exit 1
  fi
  ${delivery.resume ? 'if [ "$(cat "$credential_file.done" 2>/dev/null)" = "$revision" ]; then cat >/dev/null; exit 0; fi' : ""}
  echo "$revision" > "$credential_file.revision.tmp"
  mv -f "$credential_file.revision.tmp" "$credential_file.revision"
  rm -f "$credential_file.done"
  `
    : "";
  const configureGit = gitCredentialHelper
    ? `
  git config --global --remove-section credential.https://github.com 2>/dev/null || true
  git config --global --unset-all url.https://github.com/.insteadOf '^git@github\\.com:$' 2>/dev/null || true
  if [ -n "$(cat "$credential_file")" ]; then
    git config --global --add credential.https://github.com.helper ""
    git config --global --add credential.https://github.com.helper ${quoteShell(gitCredentialHelper)}
    git config --global --add url.https://github.com/.insteadOf "git@github.com:"
  fi
`
    : `
  token="$(cat "$credential_file")"
  if [ -n "$token" ]; then
    token_url="https://x-access-token:$token@github.com/"
    expected_section="url.$token_url"
    git config --global --replace-all "url.$token_url.insteadOf" "https://github.com/"
    git config --global --add "url.$token_url.insteadOf" "https://github.com"
    git config --global --add "url.$token_url.insteadOf" "git@github.com:"
  fi
  unset token token_url
`;
  // Publishing a receipt makes the write authoritative, so first prove that
  // no token-bearing rewrite or origin is left except the one just written.
  // A config that exists but cannot be read counts as a failure.
  const verify = delivery
    ? `
  if ! global_config="$(git config --global --list 2>/dev/null)"; then
    [ ! -e "\${HOME:-/nonexistent}/.gitconfig" ] || exit 1
    global_config=""
  fi
  leftover="$(printf '%s\\n' "$global_config" | grep '^url\\.https://x-access-token:' | sed 's/\\.insteadof=.*//' | sort -u || true)"
  if [ -n "$leftover" ] && [ "$leftover" != "\${expected_section:-}" ]; then exit 1; fi
  case "$(git -C /workspace remote get-url origin 2>/dev/null || true)" in
    https://x-access-token:*@github.com/*) exit 1 ;;
  esac
  unset global_config leftover expected_section
${delivery.unavailable ? "" : '  echo "$revision" > "$credential_file.done"'}`
    : "";
  return `
  set -e
  credential_file=${quoteShell(credentialFile)}
  credential_dir="$(dirname "$credential_file")"
  umask 077
  mkdir -p "$credential_dir"
  ${fence}
  credential_tmp="$(mktemp "$credential_dir/.github-token.XXXXXX")"
  trap 'rm -f "$credential_tmp"' EXIT
  cat > "$credential_tmp"
  chmod 600 "$credential_tmp"
  mv -f "$credential_tmp" "$credential_file"
  credential_tmp=
  trap - EXIT

  # A removal that fails (a held config lock) fails the whole sync rather
  # than leave an old token behind a successful answer.
  git config --global --list 2>/dev/null |
    grep '^url\\.https://x-access-token:' |
    sed 's/\\.insteadof=.*//' |
    sort -u |
    while read -r section; do
      git config --global --remove-section "$section"
    done

  # A clone by an earlier image kept the token in origin, which a preserving
  # rebuild carries over with the workspace.
  origin_url="$(git -C /workspace remote get-url origin 2>/dev/null || true)"
  case "$origin_url" in
    https://x-access-token:*@github.com/*)
      git -C /workspace remote set-url origin "https://github.com/\${origin_url#*@github.com/}"
      ;;
  esac
  unset origin_url
${configureGit}${verify}`;
}

export const CONTAINER_GIT_CREDENTIAL_HELPER = "/usr/local/bin/orkestrator-git-credential";

export const SYNC_CONTAINER_GITHUB_CREDENTIAL_COMMAND = buildSyncContainerGitHubCredentialCommand();
const SYNC_CONTAINER_GITHUB_CREDENTIAL_HELPER_COMMAND = buildSyncContainerGitHubCredentialCommand(
  CONTAINER_GITHUB_CREDENTIAL_FILE,
  CONTAINER_GIT_CREDENTIAL_HELPER,
);

export async function syncContainerGitHubCredential(
  containerId: string,
  token: string | undefined,
  options: {
    gitCredentialHelper: boolean;
    delivery?: GitHubCredentialDelivery;
  },
): Promise<void> {
  await runCommand(
    "docker",
    [
      "exec",
      "-i",
      containerId,
      "bash",
      "-lc",
      options.delivery
        ? buildSyncContainerGitHubCredentialCommand(
            CONTAINER_GITHUB_CREDENTIAL_FILE,
            options.gitCredentialHelper ? CONTAINER_GIT_CREDENTIAL_HELPER : undefined,
            options.delivery,
          )
        : options.gitCredentialHelper
          ? SYNC_CONTAINER_GITHUB_CREDENTIAL_HELPER_COMMAND
          : SYNC_CONTAINER_GITHUB_CREDENTIAL_COMMAND,
    ],
    {
      stdin: token ?? "",
      timeoutMs: 30_000,
      redactValues: [token],
    },
  );
}

/**
 * Materializes the host's Claude Code OAuth credential inside a container,
 * access-only (`restrictClaudeCredentialsSnapshot`; callers restrict it).
 *
 * Unlike Codex, whose token lives in `~/.codex/auth.json` and therefore rides
 * the read-only `/codex-home` mount straight into the container, Claude Code on
 * macOS keeps its credential in the login Keychain. Nothing under `~/.claude` is
 * copied by the entrypoint because nothing is there, which is why a container
 * agent reported "Not logged in - Please run /login" while Codex was signed in.
 *
 * The payload is piped over stdin rather than passed as a `docker create` env
 * var: an env var is readable from `docker inspect` and `/proc/1/environ` for
 * the life of the container, and would go stale the first time the OAuth token
 * refreshed. The backend re-syncs on every start, every bridge start and every
 * host renewal (`containers/claude-login-keeper.ts`).
 */
export function buildSyncContainerClaudeCredentialCommand(
  credentialFile = CONTAINER_CLAUDE_CREDENTIAL_FILE,
): string {
  return `
  set -e
  credential_file=${quoteShell(credentialFile)}
  credential_dir="$(dirname "$credential_file")"
  umask 077
  mkdir -p "$credential_dir"
  exec 9> "$credential_file.orkestrator-lock"
  flock -x 9
  payload="$(cat)"
  # An empty payload means the host had nothing to offer. Leave any credential
  # already inside the container alone rather than logging the agent out. The
  # write is guarded instead of skipped with an early \`exit\`: this runs under
  # \`bash -lc\`, where \`exit\` sources ~/.bash_logout with \`set -e\` still on,
  # and Debian's default logout script fails without a terminal.
  if [ -n "$payload" ]; then
    credential_tmp="$(mktemp "$credential_dir/.credentials.XXXXXX")"
    trap 'rm -f "$credential_tmp"' EXIT
    printf '%s' "$payload" > "$credential_tmp"
    chmod 600 "$credential_tmp"
    mv -f "$credential_tmp" "$credential_file"
    credential_tmp=
    trap - EXIT
  fi
  unset payload
  flock -u 9
  exec 9>&-
`;
}

export const SYNC_CONTAINER_CLAUDE_CREDENTIAL_COMMAND = buildSyncContainerClaudeCredentialCommand();

// Keep the backend's command runner for its cancellation and test seams; the
// read-only lookup is also used by the CLI harness before replacing homes.
export async function getHostClaudeCredentials(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  configDir?: string,
  options: Parameters<typeof readHostClaudeCredentials>[3] = {},
): Promise<string | undefined> {
  return readHostClaudeCredentials(platform, homeDir, configDir, options, async (args) => {
    const { stdout } = await runCommand("security", args, { timeoutMs: 10_000 });
    return stdout;
  });
}

/**
 * Deliver the current Cursor key without putting it in Docker argv, logs, or a
 * shell command. Bridge startup reads the owner-only file into its environment.
 */
export async function syncContainerCursorApiKey(
  containerId: string,
  apiKey: string | undefined,
): Promise<void> {
  if (!apiKey) {
    await dockerExec(containerId, `rm -f ${CONTAINER_CURSOR_API_KEY_FILE}`);
    return;
  }
  const command = [
    "set -eu",
    `credential_dir=${quoteShell(CONTAINER_CURSOR_CREDENTIAL_DIR)}`,
    'mkdir -p "$credential_dir"',
    'chmod 700 "$credential_dir"',
    'credential_tmp="$(mktemp "$credential_dir/.cursor-api-key.XXXXXX")"',
    "trap 'rm -f \"$credential_tmp\"' EXIT",
    'cat > "$credential_tmp"',
    'chmod 600 "$credential_tmp"',
    `mv "$credential_tmp" ${quoteShell(CONTAINER_CURSOR_API_KEY_FILE)}`,
    "trap - EXIT",
  ].join("\n");
  await runCommand("docker", ["exec", "-i", containerId, "sh", "-c", command], {
    stdin: apiKey,
    timeoutMs: 30_000,
    redactValues: [apiKey],
  });
}

/**
 * Resolves the credential to deliver, honouring the user's opt-out.
 *
 * The gate is checked before the Keychain is read, not after: the point of
 * turning this off is that a long-lived host OAuth token never enters an
 * environment that runs untrusted repository code, so it must not be read into
 * this process either. Absent means on, matching `useHostGitHubCredentials`.
 */
export async function resolveContainerClaudeCredentials(
  globalConfig: AppConfig["global"],
): Promise<string | undefined> {
  if (globalConfig.useHostClaudeCredentials === false) return undefined;
  return readRuntimeHostClaudeCredentials();
}

/**
 * The configuration directory holding this runtime's host Claude login, and
 * whether `CLAUDE_CONFIG_DIR` named it explicitly. An agent-test profile reads
 * the directory the desktop recorded from the shell `dev:test` started in; any
 * other runtime its own inherited `CLAUDE_CONFIG_DIR`, which its launches pass on.
 */
export function runtimeHostClaudeConfigDir(env: NodeJS.ProcessEnv = process.env): {
  configDir: string | undefined;
  explicit: boolean;
} {
  const agentTestDir = env[AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV]?.trim();
  if (agentTestDir) {
    return {
      configDir: agentTestDir,
      explicit: env[AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_EXPLICIT_ENV] === "1",
    };
  }
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || undefined;
  return { configDir, explicit: Boolean(configDir) };
}

/**
 * Where this runtime's host Claude login is looked up: the arguments
 * `getHostClaudeCredentials` and `hostClaudeSignedOut` take after the platform.
 */
export function runtimeHostClaudeLookup(): {
  homeDir: string;
  configDir: string | undefined;
  options: Parameters<typeof getHostClaudeCredentials>[3];
} {
  const agentTestHostHome = process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME?.trim();
  const { configDir, explicit } = runtimeHostClaudeConfigDir();
  return {
    homeDir: agentTestHostHome || os.homedir(),
    configDir,
    options: {
      // Only an agent-test profile needs the lookup pinned to one keychain file.
      // An ordinary install runs as the logged-in user and may keep the record
      // outside `login.keychain-db`, so it keeps the default search list.
      allowDefaultKeychainSearchList: !agentTestHostHome,
      // The entry Claude itself reads for that directory, so a profile started
      // from an added account's shell spends that account, not the default one.
      ...claudeLoginLookupOptions(configDir, explicit),
    },
  };
}

/** The host login this runtime's Claude launches use, without the container opt-out. */
export async function readRuntimeHostClaudeCredentials(): Promise<string | undefined> {
  const { homeDir, configDir, options } = runtimeHostClaudeLookup();
  return getHostClaudeCredentials(process.platform, homeDir, configDir, options);
}

// `docker cp` behaves like `cp -a`: it preserves the staging tree's modes and
// makes files copied into a container root-owned. The staging root comes from
// `mkdtemp` (0700), so the image's `node` user cannot even traverse
// `/project-files` until access is repaired after the container starts. Keep the
// files root-owned and private, but let the node group read files and traverse
// directories so workspace-setup.sh can copy them into the workspace.
export const ENSURE_CONTAINER_PROJECT_FILES_ACCESS_COMMAND =
  "if [ -d /project-files ]; then chgrp -R node /project-files && chmod -R g+rX,o-rwx /project-files; fi";

export async function ensureContainerProjectFilesAccess(containerId: string): Promise<void> {
  await runCommand(
    "docker",
    [
      "exec",
      ...CONTAINER_ROOT_USER_ARGS,
      containerId,
      "sh",
      "-c",
      ENSURE_CONTAINER_PROJECT_FILES_ACCESS_COMMAND,
    ],
    { timeoutMs: 30_000 },
  );
}

/**
 * Adds the patterns if any is missing. Returns the exclude file, with the stamp
 * it had just before a read that found every pattern, when there was one.
 */
export async function addLocalWorkspaceArtifactsToGitExclude(
  worktreePath: string,
  signal?: AbortSignal,
): Promise<{ file: string; stamp?: string }> {
  const excludeFile = await resolveLocalGitExcludeFile(worktreePath, signal);
  signal?.throwIfAborted();
  if (signal) {
    // Keep cancellable settings I/O in the same process boundary as the Git
    // commands. Append so an interrupted write preserves the existing rules.
    await runCommand(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"), path = require("node:path");
      const [file, ruleList] = process.argv.slice(1);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let existing;
      try { existing = fs.readFileSync(file, "utf8"); }
      catch (error) { if (error.code !== "ENOENT") throw error; existing = ""; }
      const rules = new Set(existing.split(/\\r?\\n/));
      const missing = JSON.parse(ruleList).filter((rule) => !rules.has(rule));
      if (missing.length) {
        const separator = existing && !existing.endsWith("\\n") ? "\\n" : "";
        fs.appendFileSync(file, separator + missing.join("\\n") + "\\n");
      }`,
        excludeFile,
        JSON.stringify(WORKSPACE_ARTIFACT_GIT_EXCLUDE_PATTERNS),
      ],
      { signal, timeoutMs: 10_000, waitForTermination: true },
    );
    return { file: excludeFile };
  }
  await fs.mkdir(path.dirname(excludeFile), { recursive: true });

  // The second pass only reads back what the first wrote.
  for (let pass = 0; pass < 2; pass += 1) {
    const info = await fs.stat(excludeFile).catch(() => null);
    const existing = await fs.readFile(excludeFile, "utf8").catch(() => "");
    const existingPatterns = new Set(existing.split(/\r?\n/));
    let next = existing;
    if (next.length > 0 && !next.endsWith("\n")) next += "\n";

    for (const pattern of WORKSPACE_ARTIFACT_GIT_EXCLUDE_PATTERNS) {
      if (existingPatterns.has(pattern)) continue;
      next += `${pattern}\n`;
    }

    if (next === existing) {
      return { file: excludeFile, ...(info ? { stamp: statStamp(info) } : {}) };
    }
    await fs.writeFile(excludeFile, next);
  }
  return { file: excludeFile };
}

export async function resolveLocalGitExcludeFile(
  worktreePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await runCommand(
    "git",
    ["-C", worktreePath, "rev-parse", "--git-path", "info/exclude"],
    { timeoutMs: 10_000, signal, waitForTermination: !!signal },
  );
  const excludeFile = stdout.trim();
  if (!excludeFile) throw new Error(`Could not resolve git exclude file for ${worktreePath}`);
  return path.isAbsolute(excludeFile) ? excludeFile : path.resolve(worktreePath, excludeFile);
}
