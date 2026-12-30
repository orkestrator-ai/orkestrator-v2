import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Git's own lock on every linked worktree of a project, while the project folder moves.
 *
 * A `git worktree prune` beside the move, from the deletion of an environment, a
 * person, or the maintenance that any `git fetch` starts, forgets a worktree whose
 * record looks dead. Until `git worktree repair` is done, a record at the new place can
 * be empty or name a folder relative to the old place. Prune skips a locked one.
 *
 * The lock files are written here and not by `git worktree lock`, which finds a
 * worktree by the very record that may be wrong. They stay in place when a move could
 * be neither finished nor undone, until recovery at the next start has repaired the
 * records. That no prune can act on the folder's own move is up to
 * `project-move-transfer.ts`.
 */

const LOCK_PREFIX = "Orkestrator is moving project";

/** Names the move, so that only a lock this very move has set is taken away again. */
export const projectMoveLockReason = (projectId: string, moveId: string) =>
  `${LOCK_PREFIX} ${projectId} (move ${moveId})`;

/** Whether some move of the project has set the lock. Only a move writes its random id. */
export function isProjectMoveLock(reason: string | null, projectId: string): boolean {
  const start = `${LOCK_PREFIX} ${projectId} (move `;
  return !!reason?.startsWith(start) && /^[0-9a-f-]{36}\)$/.test(reason.slice(start.length));
}

const recordsOf = (root: string) => path.join(root, ".git", "worktrees");
/** Where a lock is written before it is put in place. */
const unplacedLockOf = (root: string) => path.join(root, ".git", "orkestrator-move-lock");

export function ignore(...codes: string[]) {
  return (error: NodeJS.ErrnoException): undefined => {
    if (!codes.includes(error.code ?? "")) throw error;
  };
}

export async function entriesOf(directory: string) {
  return (
    (await fs.readdir(directory, { withFileTypes: true }).catch(ignore("ENOENT", "ENOTDIR"))) ?? []
  );
}

/**
 * Locks every worktree that nobody else has locked. A lock that a person or another
 * tool holds protects as well, and stays theirs.
 */
export async function guardProjectWorktrees(
  root: string,
  projectId: string,
  moveId: string,
): Promise<void> {
  const unplaced = unplacedLockOf(root);
  for (const entry of await entriesOf(recordsOf(root))) {
    if (!entry.isDirectory()) continue;
    const lock = path.join(recordsOf(root), entry.name, "locked");
    if (await fs.lstat(lock).catch(ignore("ENOENT"))) continue;
    // Written elsewhere first: a crash halfway must not leave a lock without its reason,
    // which nobody could tell from a person's.
    await fs.rm(unplaced, { force: true });
    await fs.writeFile(unplaced, `${projectMoveLockReason(projectId, moveId)}\n`, { flag: "wx" });
    try {
      // Never replaces a lock that was set just now.
      await fs.link(unplaced, lock);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Locked by somebody else, or the worktree was removed.
      if (code === "EEXIST" || code === "ENOENT") continue;
      // The disk has no hard links.
      if (!(await fs.lstat(lock).catch(ignore("ENOENT")))) await fs.rename(unplaced, lock);
    } finally {
      await fs.rm(unplaced, { force: true });
    }
  }
}

/**
 * Takes this move's locks away once Git's records are right. One that cannot be taken
 * away does not keep the others; it throws at the end, and so does a checkout that is
 * not there. The caller then keeps its journal, and the next start tries again.
 */
export async function releaseProjectWorktrees(
  root: string,
  projectId: string,
  moveId: string,
): Promise<void> {
  // A disk that is offline has no locks to show, which does not mean that there are none.
  await fs.lstat(path.join(root, ".git"));
  await fs.rm(unplacedLockOf(root), { force: true });
  const failures: unknown[] = [];
  for (const entry of await entriesOf(recordsOf(root))) {
    const lock = path.join(recordsOf(root), entry.name, "locked");
    try {
      const reason = await fs.readFile(lock, "utf8").catch(ignore("ENOENT", "ENOTDIR"));
      if (reason?.trim() === projectMoveLockReason(projectId, moveId))
        await fs.rm(lock, { force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}
