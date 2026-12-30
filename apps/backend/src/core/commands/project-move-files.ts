import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { captureWorktreePathIdentity } from "@orkestrator/protocol/node/worktree-paths";
import {
  guardProjectWorktrees,
  releaseProjectWorktrees,
  restoreProjectWorktrees,
} from "../environments/index.js";
import { listLinkedSubmodules, relinkSubmodules } from "../environments/move.js";
import type { WorktreeMoveSubmodule } from "../models.js";
import { comparableProjectPath } from "./projects.js";
import { runCommand } from "../shell.js";

export function inside(candidate: string, root: string): boolean {
  const relative = path.relative(comparableProjectPath(root), comparableProjectPath(candidate));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function inspect(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function writable(directory: string) {
  const stat = await fs.stat(directory);
  if (!stat.isDirectory()) throw new Error("Choose a folder as the destination.");
  if (
    !(stat.mode & 0o222) ||
    !(await fs.access(directory, constants.W_OK | constants.X_OK).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error(`The destination is not writable: ${directory}`);
  }
}

async function checkTarget(to: string) {
  const existing = await inspect(to);
  if (!existing) return;
  if (!existing.isDirectory() || (await fs.readdir(to)).length) {
    throw new Error(`The destination already exists and is not an empty folder: ${to}`);
  }
  await writable(to);
}

export async function moveDestination(from: string, parent: string, name: string, dataDir: string) {
  if (!path.isAbsolute(parent)) throw new Error("Choose an absolute destination folder.");
  if (
    !name.trim() ||
    name !== name.trim() ||
    /[\\/\x00-\x1f]/.test(name) ||
    name === "." ||
    name === ".."
  )
    throw new Error("Enter a single folder name.");
  const directory = await fs.realpath(parent);
  const to = path.join(directory, name);
  if (inside(to, from))
    throw new Error("The destination cannot be the current project folder or inside it.");
  const data = await fs.realpath(dataDir);
  if (inside(to, data) || inside(data, from) || inside(data, to) || from === path.parse(from).root)
    throw new Error("The project folder and Orkestrator data must be separate.");
  await writable(directory);
  await checkTarget(to);
  return to;
}

async function equalFiles(a: string, b: string, size: number): Promise<boolean> {
  const first = await fs.open(a, "r");
  try {
    const second = await fs.open(b, "r");
    try {
      const chunk = Math.min(size, 256 * 1024);
      const buffers = [Buffer.alloc(chunk), Buffer.alloc(chunk)] as const;
      for (let offset = 0; offset < size;) {
        const length = Math.min(size - offset, buffers[0].length);
        const [left, right] = await Promise.all([
          first.read(buffers[0], 0, length, offset),
          second.read(buffers[1], 0, length, offset),
        ]);
        if (
          left.bytesRead !== length ||
          right.bytesRead !== length ||
          !buffers[0].subarray(0, length).equals(buffers[1].subarray(0, length))
        )
          return false;
        offset += length;
      }
      return true;
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
}

/** Compare the complete tree including ignored files, empty directories and symlink text. */
export async function verifyProjectCopy(from: string, to: string): Promise<void> {
  const [a, b] = await Promise.all([fs.lstat(from), fs.lstat(to)]);
  if (a.isDirectory() && b.isDirectory() && (a.mode & 0o777) === (b.mode & 0o777)) {
    const entries = await fs.readdir(from);
    const copied = new Set(await fs.readdir(to));
    if (entries.length === copied.size && entries.every((name) => copied.has(name))) {
      for (const name of entries)
        await verifyProjectCopy(path.join(from, name), path.join(to, name));
      return;
    }
  } else if (
    a.isSymbolicLink() &&
    b.isSymbolicLink() &&
    (await fs.readlink(from)) === (await fs.readlink(to))
  ) {
    return;
  } else if (
    a.isFile() &&
    b.isFile() &&
    a.size === b.size &&
    (a.mode & 0o777) === (b.mode & 0o777) &&
    (await equalFiles(from, to, a.size))
  ) {
    return;
  }
  throw new Error(`Copy verification failed at ${from}`);
}

async function git(directory: string, ...args: string[]) {
  return (await runCommand("git", ["-C", directory, ...args], { timeoutMs: 120_000 })).stdout;
}

export async function worktrees(root: string) {
  if (!(await fs.lstat(path.join(root, ".git"))).isDirectory())
    throw new Error("Move the main repository, not a linked checkout.");
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const trees: LinkedTree[] = [];
  for (const entry of listing.split("\0")) {
    if (!entry.startsWith("worktree ")) continue;
    const tree = entry.slice(9);
    if (!(await inspect(tree))) continue; // A prunable registration has no live backlink.
    const real = await fs.realpath(tree);
    if (real === root) continue;
    if (inside(real, root))
      throw new Error(`Move the nested worktree out of the project first: ${tree}`);
    // Populated submodules have a second set of backlinks into .git/worktrees.
    const modules = (await listLinkedSubmodules(real))
      .filter((sub) => inside(sub.gitDir, path.join(root, ".git", "worktrees")))
      .map((sub) => ({ ...sub, gitDir: path.relative(root, sub.gitDir) }));
    trees.push({ tree: real, modules });
  }
  return trees;
}

export type LinkedTree = { tree: string; modules: WorktreeMoveSubmodule[] };

/**
 * Connects the worktrees with the checkout at `root`, where it was just renamed to.
 * A prune the rename overtook may still be deleting Git's record of one.
 */
async function repair(root: string, trees: LinkedTree[]) {
  for (let attempt = 1; ; attempt += 1) {
    await restoreProjectWorktrees(root);
    const failure = await reconnect(root, trees).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    if (!(await restoreProjectWorktrees(root))) {
      if (failure) throw failure.error;
      return;
    }
    if (attempt === 3) throw new Error(`Git keeps removing the worktrees of ${root}`);
  }
}

async function reconnect(root: string, trees: LinkedTree[]) {
  await git(root, "worktree", "repair");
  // By name as well: Git finds a worktree by its record, and that one is wrong when it
  // is relative to the old place, or empty because Git was stopped while writing it.
  if (trees.length) await git(root, "worktree", "repair", ...trees.map(({ tree }) => tree));
  for (const { tree, modules } of [{ tree: root, modules: [] }, ...trees]) {
    await relinkSubmodules(
      tree,
      modules.map((sub) => ({ ...sub, gitDir: path.join(root, sub.gitDir) })),
    );
    const common = (await git(tree, "rev-parse", "--git-common-dir")).trimEnd();
    if ((await fs.realpath(path.resolve(tree, common))) !== path.join(root, ".git"))
      throw new Error(`Git could not reconnect the worktree at ${tree}`);
  }
}

type Identity = { dev: number; ino: number };

/**
 * Durable record of a move in progress, written before every destructive
 * rename. A backend that stops mid-move restores or finishes from it at
 * startup ({@link recoverProjectMoveFiles}); the database publication is
 * still the commit point.
 */
export interface ProjectMoveRecord {
  version: 1;
  projectId: string;
  /** The registered path the move was checked against. */
  expectedPath: string;
  from: string;
  to: string;
  mode: "rename" | "copy";
  /** The destination was an empty folder that rollback recreates. */
  emptyTarget: { mode: number } | null;
  trees: LinkedTree[];
  /** Agent session owners whose history follows the checkout. */
  sessionOwners: string[];
  staged?: string;
  stagedIdentity?: Identity;
  /** The staged checkout; the identity travels with it when it is installed. */
  copyIdentity?: Identity;
  backup?: string;
  backupIdentity?: Identity;
  startedAt: string;
}

export interface MoveFileOptions {
  forceCopy?: boolean;
  copy?: (from: string, staged: string) => Promise<void>;
  /** Persist the record before each destructive step; `null` clears it. */
  journal?: (record: ProjectMoveRecord | null) => Promise<void>;
  /** Test hook: runs after the original is moved aside and verified. */
  afterBackup?: (backup: string) => Promise<void>;
}

function identity(stat: { dev: number; ino: number }): Identity {
  return { dev: stat.dev, ino: stat.ino };
}

function same(stat: { dev: number; ino: number } | null, expected: Identity | undefined) {
  return !!stat && !!expected && stat.dev === expected.dev && stat.ino === expected.ino;
}

/**
 * Metadata of every entry, compared at cleanup to find writes made through a
 * handle opened before the original was moved aside. A write changes the
 * file's ctime even when its size and bytes up to the last comparison match.
 */
async function snapshot(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  const walk = async (relative: string) => {
    const full = path.join(root, relative);
    const stat = await fs.lstat(full, { bigint: true });
    entries.set(relative, `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    if (stat.isDirectory())
      for (const name of await fs.readdir(full)) await walk(path.join(relative, name));
  };
  await walk("");
  return entries;
}

async function unchanged(root: string, before: Map<string, string>): Promise<boolean> {
  const after = await snapshot(root).catch(() => null);
  if (!after || after.size !== before.size) return false;
  for (const [name, value] of before) if (after.get(name) !== value) return false;
  return true;
}

/** The database publication is the commit point. Never recursively delete the live source. */
export async function moveProjectFiles(
  from: string,
  to: string,
  publish: () => Promise<void>,
  options: MoveFileOptions & {
    projectId: string;
    expectedPath?: string;
    sessionOwners?: string[];
  },
): Promise<string | undefined> {
  const recheckSource = captureWorktreePathIdentity(from);
  const recheckParent = captureWorktreePathIdentity(path.dirname(to));
  const trees = await worktrees(from);
  if (trees.some(({ tree }) => inside(to, tree)))
    throw new Error("Choose a destination outside the project's linked worktrees.");
  const empty = await inspect(to);
  const record: ProjectMoveRecord = {
    version: 1,
    projectId: options.projectId,
    expectedPath: options.expectedPath ?? from,
    from,
    to,
    mode: options.forceCopy ? "copy" : "rename",
    emptyTarget: empty ? { mode: empty.mode } : null,
    trees,
    sessionOwners: options.sessionOwners ?? [],
    startedAt: new Date().toISOString(),
  };
  const journal = async () => options.journal?.(record);
  let staged: string | undefined;
  let backup: string | undefined;
  let checkStaged: (() => void) | undefined;
  let checkBackup: (() => void) | undefined;
  let checkInstalled: (() => void) | undefined;
  let renamed = false;
  let installed = false;
  let original: Map<string, string> | undefined;
  const check = async () => {
    recheckSource();
    recheckParent();
    await checkTarget(to);
    const now = await inspect(to);
    if (empty?.dev !== now?.dev || empty?.ino !== now?.ino)
      throw new Error("The destination changed during the move.");
  };
  try {
    await check();
    // Before the locks, so that a start after a crash finds and releases them.
    await journal();
    await guardProjectWorktrees(from, record.projectId);
    if (!options.forceCopy) {
      try {
        await fs.rename(from, to);
        renamed = installed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      }
    }
    if (!renamed) {
      record.mode = "copy";
      staged = await fs.mkdtemp(path.join(path.dirname(to), ".ork-move-"));
      checkStaged = captureWorktreePathIdentity(staged);
      record.staged = staged;
      record.stagedIdentity = identity(await fs.lstat(staged));
      await journal();
      const copy = path.join(staged, "checkout");
      if (options.copy) await options.copy(from, copy);
      else await runCommand("cp", ["-Rp", from, copy], { timeoutMs: 7_200_000 });
      await verifyProjectCopy(from, copy);
      await check();
      checkStaged();
      // Recorded before installation: rollback reclaims the destination only
      // while it is still this directory, never a replacement.
      record.copyIdentity = identity(await fs.lstat(copy));
      await journal();
      await fs.rename(copy, to);
      installed = true;
      if (!same(await inspect(to), record.copyIdentity))
        throw new Error("The destination changed during the move.");
      backup = await fs.mkdtemp(path.join(path.dirname(from), ".ork-original-"));
      record.backup = backup;
      record.backupIdentity = identity(await fs.lstat(backup));
      await journal();
      recheckSource();
      await fs.rename(from, path.join(backup, "checkout"));
      checkBackup = captureWorktreePathIdentity(path.join(backup, "checkout"));
      await restoreProjectWorktrees(path.join(backup, "checkout"));
      original = await snapshot(path.join(backup, "checkout"));
      // Catch edits to early files that landed while later files were being checked.
      await verifyProjectCopy(path.join(backup, "checkout"), to);
      await options.afterBackup?.(backup);
    }
    checkInstalled = captureWorktreePathIdentity(to);
    await repair(to, trees);
    checkInstalled();
    if (!renamed && !same(await inspect(to), record.copyIdentity))
      throw new Error("The destination changed during the move.");
    checkBackup?.();
    await publish();
    await releaseProjectWorktrees(to, record.projectId);
  } catch (error) {
    const problems = await rollback({
      error,
      record,
      renamed,
      installed,
      checkInstalled,
      checkBackup,
      checkStaged,
    });
    // Otherwise the worktrees stay protected until recovery has repaired them.
    if (problems.restored) {
      await releaseProjectWorktrees(from, record.projectId);
      await options.journal?.(null).catch(() => undefined);
    }
    if (problems.notes.length)
      throw new Error(`${String(error)}. Recovery needs attention: ${problems.notes.join("; ")}`);
    throw error;
  } finally {
    if (staged && checkStaged) {
      try {
        checkStaged();
        await fs.rm(staged, { recursive: true, force: true });
      } catch {
        // Never remove a replaced staging folder or obscure a move failure.
      }
    }
    if (backup) await fs.rmdir(backup).catch(() => undefined);
  }
  let warning: string | undefined;
  if (backup) {
    const kept = path.join(backup, "checkout");
    try {
      checkBackup?.();
      // A file opened before the move can still be written through its handle.
      if (!original || !(await unchanged(kept, original))) {
        warning =
          `Moved successfully, but files in the original folder changed after they were ` +
          `copied. The original was kept at ${kept}; copy any changes you need, then delete it.`;
      } else {
        await fs.rm(backup, { recursive: true });
      }
    } catch {
      warning = `Moved successfully. A backup could not be fully removed at ${backup}.`;
    }
  }
  await options.journal?.(null).catch(() => undefined);
  return warning;
}

/**
 * Restore the original first and independently of the destination: losing
 * the destination disk must not keep the source hidden in its backup. Then
 * reclaim the destination copy, but only while it is still our own copy.
 */
async function rollback(state: {
  error: unknown;
  record: ProjectMoveRecord;
  renamed: boolean;
  installed: boolean;
  checkInstalled: (() => void) | undefined;
  checkBackup: (() => void) | undefined;
  checkStaged: (() => void) | undefined;
}): Promise<{ restored: boolean; notes: string[] }> {
  const { record, renamed, installed } = state;
  const { from, to, staged, backup, trees } = record;
  const notes: string[] = [];
  let restored = false;
  try {
    if (renamed) {
      state.checkInstalled?.();
      await fs.rename(to, from);
    } else if (backup && (await inspect(path.join(backup, "checkout")))) {
      state.checkBackup?.();
      await fs.rename(path.join(backup, "checkout"), from);
    }
    if (installed) await repair(from, trees);
    restored = true;
  } catch (failure) {
    notes.push(`the original could not be restored to ${from}: ${String(failure)}`);
  }
  if (!renamed && installed) {
    try {
      const current = await inspect(to);
      if (current && !same(current, record.copyIdentity)) {
        notes.push(`${to} was replaced during the move and was left untouched`);
      } else if (current && !restored) {
        // The copy may be the only complete checkout; never reclaim it.
        notes.push(`the copy at ${to} was kept because the original is not back in place`);
      } else if (current && staged) {
        state.checkStaged?.();
        await fs.rename(to, path.join(staged, "checkout"));
      }
      if (restored && record.emptyTarget && !(await inspect(to)))
        await fs.mkdir(to, { mode: record.emptyTarget.mode });
    } catch (failure) {
      notes.push(`the copy at ${to} could not be cleaned up: ${String(failure)}`);
    }
  } else if (renamed && restored && record.emptyTarget && !(await inspect(to))) {
    await fs.mkdir(to, { mode: record.emptyTarget.mode }).catch(() => undefined);
  }
  return { restored, notes };
}

/**
 * Startup recovery for a move a previous process left behind. `committed`
 * says whether the database already names the destination. Nothing here
 * recursively removes a folder unless its recorded identity still matches.
 */
export async function recoverProjectMoveFiles(
  record: ProjectMoveRecord,
  committed: boolean,
): Promise<string[]> {
  const notes: string[] = [];
  const { from, to, staged, backup } = record;
  const kept = backup ? path.join(backup, "checkout") : undefined;
  if (committed) {
    if (kept && (await inspect(kept)))
      notes.push(`The move finished, and the original was kept at ${kept}.`);
    await releaseProjectWorktrees(to, record.projectId);
  } else {
    const original = (await inspect(from))
      ? from
      : kept && (await inspect(kept))
        ? kept
        : record.mode === "rename" && (await inspect(to))
          ? to
          : null;
    if (!original) throw new Error(`The original checkout for ${from} could not be found.`);
    await restoreProjectWorktrees(original);
    await guardProjectWorktrees(original, record.projectId);
    if (original !== from) await fs.rename(original, from);
    if (record.mode === "copy" && same(await inspect(to), record.copyIdentity)) {
      const own = staged && same(await inspect(staged), record.stagedIdentity);
      const holder = own ? staged : await fs.mkdtemp(path.join(path.dirname(to), ".ork-move-"));
      await fs.rename(to, path.join(holder, "checkout"));
      if (!own) await fs.rm(holder, { recursive: true, force: true });
    }
    if (record.emptyTarget && !(await inspect(to)))
      await fs.mkdir(to, { mode: record.emptyTarget.mode });
    await repair(from, record.trees);
    await releaseProjectWorktrees(from, record.projectId);
  }
  if (staged && same(await inspect(staged), record.stagedIdentity))
    await fs.rm(staged, { recursive: true, force: true });
  if (backup && same(await inspect(backup), record.backupIdentity))
    await fs.rmdir(backup).catch(() => undefined);
  return notes;
}
