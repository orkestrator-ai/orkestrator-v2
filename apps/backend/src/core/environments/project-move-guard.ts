import { promises as fs } from "node:fs";
import path from "node:path";

import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

/**
 * Keeps Git's records of a project's worktrees while the project folder moves.
 *
 * A `git worktree prune` beside the move, from the deletion of an environment, a
 * person, or the maintenance that any `git fetch` starts, can delete them twice over:
 *
 * - From the rename until `git worktree repair` is done, a record can be empty or
 *   name a folder relative to the old place. Git's own lock, which prune respects,
 *   covers that. The files are written here and not by `git worktree lock`, which
 *   finds a worktree by the very record that may be wrong.
 * - In the instant of the rename the lock does not help. Prune looks for the record
 *   at its absolute path, which has just gone, and deletes it by a path relative to
 *   its own working directory, which went along. A spare copy inside `.git` goes
 *   along too, and what is missing is put back from it.
 *
 * Both stay in place when a move could be neither finished nor undone, until
 * recovery at the next start has repaired the records.
 */

const log = createLogger("environment");

/** Names the project, so that only this lock is ever taken away again. */
export const projectMoveLockReason = (projectId: string) =>
  `Orkestrator is moving project ${projectId}`;

const recordsOf = (root: string) => path.join(root, ".git", "worktrees");
const spareOf = (root: string) => path.join(root, ".git", "orkestrator-project-move");
/** Prunes can keep deleting a record for a few milliseconds after the rename. */
const RESTORE_ATTEMPTS = 20;
const RESTORE_INTERVAL_MS = 10;

function ignore(...codes: string[]) {
  return (error: NodeJS.ErrnoException) => {
    if (!codes.includes(error.code ?? "")) throw error;
  };
}

async function entries(directory: string) {
  return (
    (await fs.readdir(directory, { withFileTypes: true }).catch(ignore("ENOENT", "ENOTDIR"))) ?? []
  );
}

/** Links whatever `to` lacks of `from`, or copies it where links are not supported. */
async function addMissing(from: string, to: string): Promise<number> {
  let added = 0;
  // The lock first: prune deletes a record that has neither lock nor path.
  const names = (await entries(from)).sort(
    (a, b) => Number(b.name === "locked") - Number(a.name === "locked"),
  );
  for (const entry of names) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      if (await fs.mkdir(target, { recursive: true })) added += 1;
      added += await addMissing(source, target);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (await fs.lstat(target).catch(ignore("ENOENT"))) continue;
      await fs
        .link(source, target)
        .catch(() => fs.cp(source, target, { verbatimSymlinks: true, preserveTimestamps: true }));
      added += 1;
    }
  }
  return added;
}

/** Locks every worktree nobody else has locked, and takes the spare copy. */
export async function guardProjectWorktrees(root: string, projectId: string): Promise<void> {
  for (const entry of await entries(recordsOf(root))) {
    if (!entry.isDirectory()) continue;
    // Exclusive: a lock that a person or another tool holds protects as well, and stays theirs.
    await fs
      .writeFile(
        path.join(recordsOf(root), entry.name, "locked"),
        `${projectMoveLockReason(projectId)}\n`,
        { flag: "wx" },
      )
      .catch(ignore("EEXIST"));
  }
  // One that an earlier move left could bring back worktrees deleted since.
  await fs.rm(spareOf(root), { recursive: true, force: true });
  if (!(await entries(recordsOf(root))).length) return;
  const spare = path.join(spareOf(root), "worktrees");
  await fs.mkdir(spare, { recursive: true });
  await addMissing(recordsOf(root), spare);
}

/** Puts back what a prune deleted. Returns whether anything was missing. */
export async function restoreProjectWorktrees(root: string): Promise<boolean> {
  let restored = false;
  for (const { name } of await entries(path.join(spareOf(root), "worktrees")))
    restored = (await restoreRecord(root, name)) || restored;
  return restored;
}

async function restoreRecord(root: string, name: string): Promise<boolean> {
  const spare = path.join(spareOf(root), "worktrees", name);
  const record = path.join(recordsOf(root), name);
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, RESTORE_INTERVAL_MS));
    try {
      if (!(await fs.lstat(record).catch(ignore("ENOENT")))) {
        // In one step, so that no prune sees it without its lock.
        const whole = path.join(spareOf(root), "restored");
        await fs.rm(whole, { recursive: true, force: true });
        await fs.mkdir(whole);
        await addMissing(spare, whole);
        await fs.mkdir(recordsOf(root), { recursive: true });
        await fs.rename(whole, record);
      } else if (!(await addMissing(spare, record))) return attempt > 0;
    } catch (error) {
      // The prune was still deleting it.
      ignore("ENOENT", "ENOTEMPTY", "EEXIST")(error as NodeJS.ErrnoException);
    }
  }
  throw new Error(`Git keeps removing its record of the worktree ${name}`);
}

/**
 * Ends the protection once Git's records are right, after a last look for one that
 * went missing. Best effort: a lock that stays goes with the project's next move or
 * the environment's deletion.
 */
export async function releaseProjectWorktrees(root: string, projectId: string): Promise<void> {
  try {
    await restoreProjectWorktrees(root);
    await fs.rm(spareOf(root), { recursive: true, force: true });
    for (const entry of await entries(recordsOf(root))) {
      const file = path.join(recordsOf(root), entry.name, "locked");
      const reason = await fs.readFile(file, "utf8").catch(ignore("ENOENT", "ENOTDIR"));
      if (reason?.trim() === projectMoveLockReason(projectId)) await fs.rm(file, { force: true });
    }
  } catch (error) {
    log.warn("project-move.release-failed", { projectId, error: formatLogError(error) });
  }
}
