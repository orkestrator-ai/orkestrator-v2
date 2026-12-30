import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { captureWorktreePathIdentity } from "@orkestrator/protocol/node/worktree-paths";
import {
  formerRecordNames,
  guardProjectWorktrees,
  makeFolderLike,
  newReaderBudget,
  newRecordNames,
  type ReaderBudget,
  type RecordMove,
  type RecordNames,
  releaseProjectWorktrees,
  removeEmptiedCheckout,
  renameCopiedRecords,
  reopenCheckoutRecords,
  restoreCheckoutRecords,
  retireCheckoutRecords,
  transferCheckout,
} from "../environments/index.js";
import { listLinkedSubmodules, relinkSubmodules } from "../environments/move.js";
import type { WorktreeMoveSubmodule } from "../models.js";
import { comparableProjectPath } from "./projects.js";
import { runCommand } from "../shell.js";

const log = createLogger("environment");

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

/** Where a submodule's git dir is, when it is in the record of a worktree in `names`. */
function renamedGitDir(gitDir: string, names: RecordNames): string {
  const [git, worktrees, record, ...rest] = gitDir.split(path.sep);
  const name = names.find(([before]) => before === record)?.[1];
  return name ? path.join(git!, worktrees!, name, ...rest) : gitDir;
}

/**
 * Connects the worktrees with the checkout at `root`, where it was just moved to. `names`
 * says what their records are called there, unless they have the names from before.
 */
async function repair(root: string, trees: LinkedTree[], names: RecordNames = []) {
  // First by the records: a worktree does not know a new name yet, only the old one.
  await git(root, "worktree", "repair");
  // By name as well: Git finds a worktree by its record, and that one is wrong when it
  // is relative to the old place, or empty because Git was stopped while writing it.
  if (trees.length) await git(root, "worktree", "repair", ...trees.map(({ tree }) => tree));
  for (const { tree, modules } of [{ tree: root, modules: [] }, ...trees]) {
    await relinkSubmodules(
      tree,
      modules.map((sub) => ({ ...sub, gitDir: path.join(root, renamedGitDir(sub.gitDir, names)) })),
    );
    const common = (await git(tree, "rev-parse", "--git-common-dir")).trimEnd();
    if ((await fs.realpath(path.resolve(tree, common))) !== path.join(root, ".git"))
      throw new Error(`Git could not reconnect the worktree at ${tree}`);
  }
}

type Identity = { dev: number; ino: number };

/**
 * Durable record of a move in progress, written before every destructive
 * step. A backend that stops mid-move restores or finishes from it at
 * startup ({@link recoverProjectMoveFiles}); the database publication is
 * still the commit point.
 */
export interface ProjectMoveRecord {
  /**
   * 1: the folder itself was renamed. 2: its contents are moved, so that they can be in
   * two places, which a version that knows only 1 must not try to recover. 3: with
   * `recordNames`, which a version that does not know them would leave as they are.
   */
  version: 1 | 2 | 3;
  projectId: string;
  /** In the reason of the locks this move sets. Missing until recovery of version 1. */
  moveId?: string;
  /** Published, and only its cleanup is left, wherever the project is by now. */
  committed?: boolean;
  /** Undone, with the original back and connected, and only its cleanup is left. */
  undone?: boolean;
  /** The registered path the move was checked against. */
  expectedPath: string;
  from: string;
  to: string;
  mode: "rename" | "copy";
  /** The destination was an empty folder that rollback recreates. */
  emptyTarget: { mode: number } | null;
  trees: LinkedTree[];
  /** What Git's records of the worktrees are called at `from` and everywhere else. */
  recordNames?: RecordNames;
  /** Agent session owners whose history follows the checkout. */
  sessionOwners: string[];
  /** The folder at `from`, which stays there until the move is final. */
  sourceIdentity?: Identity;
  staged?: string;
  stagedIdentity?: Identity;
  /** The staged checkout; the identity travels with it when it is installed. */
  copyIdentity?: Identity;
  backup?: string;
  backupIdentity?: Identity;
  startedAt: string;
}

/** Recovery reads no larger record than this. */
export const MAX_PROJECT_MOVE_RECORD_BYTES = 1024 * 1024;
/** For what a move adds to its record later: a few paths and folder identities. */
const RECORD_GROWTH_BYTES = 64 * 1024;

/** Before anything is touched: a move must not begin that recovery could not finish. */
function requireReadableRecord(record: ProjectMoveRecord) {
  const size = Buffer.byteLength(JSON.stringify(record)) + RECORD_GROWTH_BYTES;
  if (size > MAX_PROJECT_MOVE_RECORD_BYTES)
    throw new Error(
      "Git has too many worktree records in this project to move it safely. " +
        "Run `git worktree prune` in the project folder and try again.",
    );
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

/** After a restart. The device number of an external disk can be another one by then. */
function sameFolder(stat: { ino: number } | null, expected: Identity | undefined) {
  return !!stat && !!expected && stat.ino === expected.ino;
}

const headOf = (root: string) => path.join(root, ".git", "HEAD");
const checkoutIn = (holder: string) => path.join(holder, "checkout");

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

/** The part of a {@link snapshot} entry that no change in a folder's contents touches. */
const inodeAndMode = (entry: string) => entry.split(":", 2).join(":");

/**
 * `records` is what `.git/worktrees` is called by now. It is given once there was an attempt
 * to retire that folder, which touches it and `.git`, whether it succeeds or not.
 */
async function unchanged(
  root: string,
  before: Map<string, string>,
  records?: string,
): Promise<boolean> {
  const after = await snapshot(root).catch(() => null);
  if (!after || after.size !== before.size) return false;
  const former = path.join(".git", "worktrees");
  for (const [name, value] of before) {
    const inRecords = name === former || name.startsWith(former + path.sep);
    const now = after.get(
      records && inRecords ? path.join(".git", records, name.slice(former.length)) : name,
    );
    const touched = records && (name === ".git" || name === former);
    if (touched ? !now || inodeAndMode(now) !== inodeAndMode(value) : now !== value) return false;
  }
  return true;
}

/** Moves the original's contents to `copy`. Returns false, with all of it back, across disks. */
async function takeContents(
  from: string,
  copy: string,
  move: RecordMove,
  budget: ReaderBudget,
): Promise<boolean> {
  const { moveId, names } = move;
  try {
    await transferCheckout(from, copy, "first", move);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // At once, or at a folder in the checkout that another disk is mounted on.
  await transferCheckout(copy, from, "last", { moveId, names: formerRecordNames(names) });
  if (!(await removeEmptiedCheckout(copy, moveId, budget))) throw new Error(`${copy} is in use`);
  return false;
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
  const moveId = randomUUID();
  const names = await newRecordNames(from);
  const record: ProjectMoveRecord = {
    version: 3,
    projectId: options.projectId,
    moveId,
    expectedPath: options.expectedPath ?? from,
    from,
    to,
    mode: options.forceCopy ? "copy" : "rename",
    emptyTarget: empty ? { mode: empty.mode } : null,
    trees,
    // In the journal before the first of them is used.
    recordNames: names,
    sessionOwners: options.sessionOwners ?? [],
    sourceIdentity: identity(await fs.lstat(from)),
    startedAt: new Date().toISOString(),
  };
  requireReadableRecord(record);
  const journal = async () => options.journal?.(record);
  const budget = newReaderBudget();
  let staged: string | undefined;
  let backup: string | undefined;
  let checkStaged: (() => void) | undefined;
  let checkBackup: (() => void) | undefined;
  let checkInstalled: (() => void) | undefined;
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
  // Until this has passed nothing is this move's, so a failure has nothing to undo.
  await check();
  try {
    // Before the locks, so that a start after a crash finds and releases them.
    await journal();
    recheckSource();
    await guardProjectWorktrees(from, record.projectId, moveId);
    staged = await fs.mkdtemp(path.join(path.dirname(to), ".ork-move-"));
    checkStaged = captureWorktreePathIdentity(staged);
    record.staged = staged;
    record.stagedIdentity = identity(await fs.lstat(staged));
    const copy = checkoutIn(staged);
    if (record.mode === "rename") {
      await makeFolderLike(from, copy);
      // Recorded before installation: rollback reclaims the destination only
      // while it is still this directory, never a replacement.
      record.copyIdentity = identity(await fs.lstat(copy));
      await journal();
      if (!(await takeContents(from, copy, { moveId, names }, budget))) {
        record.mode = "copy";
        record.copyIdentity = undefined;
      }
    }
    if (record.mode === "copy") {
      await journal();
      if (options.copy) await options.copy(from, copy);
      else await runCommand("cp", ["-Rp", from, copy], { timeoutMs: 7_200_000 });
      await verifyProjectCopy(from, copy);
      await renameCopiedRecords(from, copy, names);
      record.copyIdentity = identity(await fs.lstat(copy));
      await journal();
    }
    await check();
    checkStaged();
    await fs.rename(copy, to);
    installed = true;
    if (!same(await inspect(to), record.copyIdentity))
      throw new Error("The destination changed during the move.");
    if (record.mode === "copy") {
      backup = await fs.mkdtemp(path.join(path.dirname(from), ".ork-original-"));
      record.backup = backup;
      record.backupIdentity = identity(await fs.lstat(backup));
      await journal();
      recheckSource();
      const kept = checkoutIn(backup);
      await transferCheckout(from, kept, "first", { moveId, names });
      checkBackup = captureWorktreePathIdentity(kept);
      original = await snapshot(kept);
      // Catch edits to early files that landed while later files were being checked.
      await verifyProjectCopy(kept, to);
      await options.afterBackup?.(backup);
    }
    checkInstalled = captureWorktreePathIdentity(to);
    await repair(to, trees, names);
    checkInstalled();
    if (!same(await inspect(to), record.copyIdentity))
      throw new Error("The destination changed during the move.");
    checkBackup?.();
    await publish();
  } catch (error) {
    const problems = await rollback({
      record,
      journal,
      budget,
      installed,
      checkInstalled,
      checkBackup,
      checkStaged,
    });
    // Otherwise the worktrees stay locked until recovery has repaired them.
    if (problems.restored && (await released(from, record))) {
      // Recovery then finishes the cleanup, and touches the original no more.
      record.undone = !problems.cleaned;
      await options.journal?.(record.undone ? record : null).catch(() => undefined);
    }
    if (problems.notes.length)
      throw new Error(`${String(error)}. Recovery needs attention: ${problems.notes.join("; ")}`);
    throw error;
  } finally {
    if (staged && checkStaged) {
      try {
        checkStaged();
        // Without a copy it holds the only checkout, or nothing.
        if (record.mode === "copy") await fs.rm(staged, { recursive: true, force: true });
        else await fs.rmdir(staged);
      } catch {
        // Never remove a replaced staging folder or obscure a move failure.
      }
    }
    if (backup) await fs.rmdir(backup).catch(() => undefined);
  }
  // Published: from here on nothing may fail the move.
  const warnings: string[] = [];
  let settled = await released(to, record);
  try {
    recheckSource();
    if (!(await removeEmptiedCheckout(from, moveId, budget)))
      warnings.push(
        `Moved successfully, but files were written to the original folder during the move. They are still in ${from}.`,
      );
  } catch (error) {
    settled = false;
    log.warn("project-move.release-failed", {
      projectId: record.projectId,
      error: formatLogError(error),
    });
  }
  if (backup) {
    const kept = checkoutIn(backup);
    // A file opened before the move can still be written through its handle.
    const isUnchanged = async (records?: string) => {
      checkBackup?.();
      return !!original && (await unchanged(kept, original, records));
    };
    try {
      let remove = await isUnchanged();
      let retired: string | undefined;
      if (remove) {
        let failure: unknown;
        try {
          retired = await retireCheckoutRecords(kept, moveId, budget);
        } catch (error) {
          failure = error;
        }
        // That can have waited for seconds, in which such a write is possible as well.
        remove = await isUnchanged(retired ?? "worktrees");
        if (remove && failure) throw failure;
      }
      if (remove) {
        await fs.rm(backup, { recursive: true });
      } else {
        warnings.push(
          `Moved successfully, but files in the original folder changed after they were ` +
            `copied. The original was kept at ${kept}; copy any changes you need, then delete it.`,
        );
        if (retired) await restoreCheckoutRecords(kept, retired);
        // Its worktrees belong to the new checkout now.
        settled = (await released(kept, record)) && settled;
      }
    } catch {
      warnings.push(`Moved successfully. A backup could not be fully removed at ${backup}.`);
    }
  }
  if (settled) {
    await options.journal?.(null).catch(() => undefined);
  } else {
    // So that recovery finishes the cleanup and never undoes the move.
    record.committed = true;
    await journal().catch(() => undefined);
    warnings.push(
      "Moved successfully, but some cleanup, such as unlocking the project's worktrees in Git, " +
        "did not finish. Orkestrator tries again at its next start.",
    );
  }
  return warnings.length ? warnings.join(" ") : undefined;
}

/** Whether all of the move's locks on the worktrees of the checkout at `root` are gone. */
async function released(root: string, record: ProjectMoveRecord): Promise<boolean> {
  try {
    if (record.moveId) await releaseProjectWorktrees(root, record.projectId, record.moveId);
    return true;
  } catch (error) {
    log.warn("project-move.release-failed", {
      projectId: record.projectId,
      error: formatLogError(error),
    });
    return false;
  }
}

/** Where contents of the original checkout may be, other than at `from`. */
async function movedContents(record: ProjectMoveRecord): Promise<string[]> {
  const { from, to, staged, backup, copyIdentity } = record;
  if (record.mode === "copy") {
    const kept = backup && checkoutIn(backup);
    return kept && (await inspect(kept)) ? [kept] : [];
  }
  // An older version renamed the folder itself and recorded no identity.
  if (!copyIdentity) return !(await inspect(headOf(from))) && (await inspect(to)) ? [to] : [];
  for (const folder of [...(staged ? [checkoutIn(staged)] : []), to])
    if (sameFolder(await inspect(folder), copyIdentity)) return [folder];
  return [];
}

/**
 * Moves the original's contents back to `from`, from wherever the move had taken them.
 * It throws unless the checkout is complete again. `ours` is false when somebody has put
 * another folder at `from` and nothing of the original is left to restore.
 */
async function restoreOriginal(
  record: ProjectMoveRecord,
  journal: () => Promise<void>,
): Promise<{ ours: boolean; notes: string[] }> {
  const { from } = record;
  // Every move has one by now; see `recoverProjectMoveFiles`.
  const moveId = (record.moveId ??= randomUUID());
  const notes: string[] = [];
  const folders = await movedContents(record);
  const there = await inspect(from);
  if (there && !sameFolder(there, record.sourceIdentity)) {
    if (folders.length) {
      if ((await fs.readdir(from)).length) throw new Error(`Something else is at ${from} now`);
    } else if (record.sourceIdentity) return { ours: false, notes };
  }
  for (const folder of folders) {
    // Git's HEAD leaves first and returns last: everything is back, or has never left.
    if (there && (await inspect(headOf(from))) && !(await inspect(headOf(folder)))) continue;
    if (!there) await makeFolderLike(folder, from);
    record.sourceIdentity = identity(await fs.lstat(from));
    // An older version recorded none, and what is left there must be found again.
    if (record.mode === "rename") record.copyIdentity ??= identity(await fs.lstat(folder));
    await journal();
    await guardProjectWorktrees(folder, record.projectId, moveId);
    const names = formerRecordNames(record.recordNames);
    for (const kept of await transferCheckout(folder, from, "last", { moveId, names }))
      notes.push(`a file written to ${from} during the move was kept as ${kept}`);
  }
  if (!(await inspect(headOf(from))))
    throw new Error(`The original checkout for ${from} could not be found.`);
  return { ours: true, notes };
}

/** Once the original is restored: removes the emptied folders it was moved back from. */
async function removeEmptiedFolders(
  record: ProjectMoveRecord,
  budget: ReaderBudget,
): Promise<string[]> {
  const notes: string[] = [];
  for (const folder of await movedContents(record))
    if (!(await removeEmptiedCheckout(folder, record.moveId!, budget)))
      notes.push(`files written to ${folder} during the move are still there`);
  return notes;
}

/**
 * Restore the original first and independently of the destination: losing
 * the destination disk must not keep the source hidden in its backup. Then
 * reclaim the destination copy, but only while it is still our own copy.
 */
async function rollback(state: {
  record: ProjectMoveRecord;
  journal: () => Promise<void>;
  budget: ReaderBudget;
  installed: boolean;
  checkInstalled: (() => void) | undefined;
  checkBackup: (() => void) | undefined;
  checkStaged: (() => void) | undefined;
}): Promise<{ restored: boolean; cleaned: boolean; notes: string[] }> {
  const { record, budget, installed } = state;
  const { from, to, staged, trees } = record;
  const copied = record.mode === "copy";
  const notes: string[] = [];
  let restored = false;
  let cleaned = true;
  try {
    if (copied) state.checkBackup?.();
    else state.checkInstalled?.();
    // The journal is on another disk, perhaps, and must not keep the files from returning.
    const original = await restoreOriginal(record, () => state.journal().catch(() => undefined));
    notes.push(...original.notes);
    if (installed && original.ours) await repair(from, trees);
    restored = true;
  } catch (failure) {
    notes.push(`the original could not be restored to ${from}: ${String(failure)}`);
  }
  // By now the worktrees know the original again, whatever happens to the rest.
  const later = "Orkestrator tries again at its next start";
  if (restored) {
    try {
      notes.push(...(await removeEmptiedFolders(record, budget)));
    } catch (failure) {
      cleaned = false;
      notes.push(`an emptied folder could not be removed: ${String(failure)}. ${later}`);
    }
  }
  if (!installed) return { restored, cleaned, notes };
  try {
    const current = copied ? await inspect(to) : null;
    if (current && !same(current, record.copyIdentity)) {
      notes.push(`${to} was replaced during the move and was left untouched`);
    } else if (current && !restored) {
      // The copy may be the only complete checkout; never reclaim it.
      notes.push(`the copy at ${to} was kept because the original is not back in place`);
    } else if (current && staged) {
      state.checkStaged?.();
      await retireCheckoutRecords(to, record.moveId!, budget);
      await fs.rename(to, checkoutIn(staged));
    }
    if (restored && record.emptyTarget && !(await inspect(to)))
      await fs.mkdir(to, { mode: record.emptyTarget.mode });
  } catch (failure) {
    cleaned = false;
    notes.push(`the copy at ${to} could not be cleaned up: ${String(failure)}. ${later}`);
  }
  return { restored, cleaned, notes };
}

/**
 * Startup recovery for a move a previous process left behind. `committed`
 * says whether the database already names the destination. Nothing here
 * recursively removes a folder unless its recorded identity still matches.
 * It throws while something is left to do, and can then be run again.
 */
export async function recoverProjectMoveFiles(
  record: ProjectMoveRecord,
  committed: boolean,
  persist?: (record: ProjectMoveRecord) => Promise<void>,
): Promise<string[]> {
  const notes: string[] = [];
  const { from, to, staged, backup } = record;
  const journal = async () => persist?.(record);
  const budget = newReaderBudget();
  if (committed) {
    const kept = backup && checkoutIn(backup);
    if (kept && (await inspect(kept))) {
      notes.push(`The move finished, and the original was kept at ${kept}.`);
      if (record.moveId && (await inspect(path.join(kept, ".git")))) {
        await reopenCheckoutRecords(kept, record.moveId);
        await releaseProjectWorktrees(kept, record.projectId, record.moveId);
      }
    }
    if (record.moveId) await releaseProjectWorktrees(to, record.projectId, record.moveId);
    // Last, because it cannot be done while a prune is suspended there.
    const emptied = await inspect(from);
    // A version that set no locks left no folder there either.
    if (record.moveId && emptied && sameFolder(emptied, record.sourceIdentity)) {
      if (!(await removeEmptiedCheckout(from, record.moveId, budget)))
        notes.push(`Files written during the move are still in ${from}.`);
    }
  } else {
    if (!record.moveId) {
      // An older version set no locks. Recorded before the first, like a move's own.
      record.moveId = randomUUID();
      await journal();
    }
    if (!record.undone) {
      const original = await restoreOriginal(record, journal);
      notes.push(...original.notes);
      if (original.ours) {
        await guardProjectWorktrees(from, record.projectId, record.moveId);
        await repair(from, record.trees);
        await releaseProjectWorktrees(from, record.projectId, record.moveId);
      } else if ((await inspect(path.join(from, ".git")))?.isDirectory()) {
        // The same checkout can have become another folder, when it came back from a backup.
        await releaseProjectWorktrees(from, record.projectId, record.moveId);
      }
      // The project can be used, and its worktrees can change, before the rest succeeds.
      record.undone = true;
      await journal();
    }
    notes.push(...(await removeEmptiedFolders(record, budget)));
    if (record.mode === "copy" && same(await inspect(to), record.copyIdentity)) {
      await retireCheckoutRecords(to, record.moveId, budget);
      const own = staged && same(await inspect(staged), record.stagedIdentity);
      const holder = own ? staged : await fs.mkdtemp(path.join(path.dirname(to), ".ork-move-"));
      await fs.rename(to, checkoutIn(holder));
      if (!own) await fs.rm(holder, { recursive: true, force: true });
    }
    if (record.emptyTarget && !(await inspect(to)))
      await fs.mkdir(to, { mode: record.emptyTarget.mode });
  }
  if (staged && same(await inspect(staged), record.stagedIdentity)) {
    // Without a copy it holds nothing by now, or something that must not be lost.
    if (record.mode === "copy") await fs.rm(staged, { recursive: true, force: true });
    else await fs.rmdir(staged).catch(() => undefined);
  }
  if (backup && same(await inspect(backup), record.backupIdentity))
    await fs.rmdir(backup).catch(() => undefined);
  return notes;
}
