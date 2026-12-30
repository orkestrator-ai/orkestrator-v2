import { promises as fs } from "node:fs";
import path from "node:path";

import { createLogger } from "@orkestrator/protocol/logger";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
import { canonicalWorktreePath } from "@orkestrator/protocol/node/worktree-paths";

import { runCommand } from "../shell.js";
import { resolveWorktreeGitPaths } from "../worktrees/index.js";
import { projectMoveLockReason } from "./project-move-guard.js";

/**
 * Git's own lock on a worktree, held while the worktree is moved.
 *
 * `git worktree prune` forgets a worktree whose folder or `gitdir` file it
 * cannot read, and every move has such a moment: Git and `worktree repair`
 * empty that file before they write the new path into it. A prune then deletes
 * the worktree's index, HEAD and refs while the move itself reports success.
 * Prunes come from the deletion of another environment of the project and, from
 * Git 2.5x on, from the maintenance that any `git fetch` starts in the
 * background. A lock is what Git offers against them: prune skips the worktree.
 *
 * The lock is held until Git's record names the folder the worktree is in. A
 * move that could not get there keeps it for recovery at the next start. A lock
 * that outlives its move is taken away at the next start, and by the
 * environment's deletion, because Git removes no locked worktree.
 */

const log = createLogger("environment");

const GIT_TIMEOUT_MS = 120_000;
/** Names the environment, so that only this lock is ever taken away again. */
const reasonFor = (environmentId: string) => `Orkestrator is moving environment ${environmentId}`;

type GitRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string }>;

interface ListedWorktree {
  path: string;
  /** Null when it is not locked. */
  lockReason: string | null;
}

async function listWorktrees(
  projectPath: string,
  run: GitRunner = runCommand,
): Promise<ListedWorktree[]> {
  const { stdout } = await run(
    "git",
    ["-C", projectPath, "worktree", "list", "--porcelain", "-z"],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  const listed: ListedWorktree[] = [];
  for (const field of stdout.split("\0")) {
    if (field.startsWith("worktree ")) listed.push({ path: field.slice(9), lockReason: null });
    else if (field === "locked" || field.startsWith("locked "))
      listed.at(-1)!.lockReason = field.slice(7);
  }
  return listed;
}

/** The listed worktree at `target`. One whose folder cannot be read is compared as written. */
function worktreeAt(listed: ListedWorktree[], target: string): ListedWorktree | undefined {
  const canonical = canonicalWorktreePath(target);
  return listed.find((worktree) => {
    try {
      return canonicalWorktreePath(worktree.path) === canonical;
    } catch {
      return path.resolve(worktree.path) === canonical;
    }
  });
}

async function lock(
  projectPath: string,
  environmentId: string,
  worktreePath: string,
): Promise<void> {
  await runCommand(
    "git",
    ["-C", projectPath, "worktree", "lock", "--reason", reasonFor(environmentId), worktreePath],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
}

/**
 * Locks the worktree at `from` for its move to `to`, and throws when it cannot:
 * nothing may be moved without the lock. It also throws when somebody else
 * locked the worktree, or Git knows another one at `to`. Moving a locked
 * worktree takes a force that overrides Git's own refusal of both.
 */
export async function lockWorktreeForMove(
  projectPath: string,
  environmentId: string,
  from: string,
  to: string,
): Promise<void> {
  const listed = await listWorktrees(projectPath);
  if (worktreeAt(listed, to)) throw new Error(`Git already has another worktree at ${to}`);
  const worktree = worktreeAt(listed, from);
  if (!worktree) throw new Error(`Git has no worktree at ${from}`);
  if (worktree.lockReason === reasonFor(environmentId)) return;
  if (worktree.lockReason !== null) {
    throw new Error(
      "The environment's worktree is locked in Git. Unlock it with `git worktree unlock`, then move the environment.",
    );
  }
  await lock(projectPath, environmentId, worktree.path);
}

/**
 * Makes sure that no prune takes the worktree in `folder` while Git's record of
 * it is repaired. Until then that record may still name `recorded`, the other end
 * of the move. A lock somebody else holds protects it as well.
 */
export async function lockWorktreeForRepair(
  projectPath: string,
  environmentId: string,
  folder: string,
  recorded: string,
): Promise<void> {
  const listed = await listWorktrees(projectPath);
  if (listed.some((worktree) => worktree.lockReason === reasonFor(environmentId))) return;
  const worktree = worktreeAt(listed, folder) ?? worktreeAt(listed, recorded);
  if (worktree?.lockReason === null) await lock(projectPath, environmentId, worktree.path);
}

/**
 * Throws when a folder or another worktree has taken `target` since this
 * environment's worktree left it. A worktree whose folder is missing counts:
 * Git still keeps its index and HEAD.
 */
export async function assertWorktreePathUnclaimed(
  projectPath: string,
  environmentId: string,
  target: string,
): Promise<void> {
  const claimed = worktreeAt(await listWorktrees(projectPath), target);
  // This environment's own record stays at the old path until it is repaired.
  const occupied = await fs.lstat(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (occupied || (claimed && claimed.lockReason !== reasonFor(environmentId))) {
    throw new Error(`Something else is at ${target} now`);
  }
}

/**
 * Takes this environment's lock away, wherever its worktree is now. Best effort:
 * a lock that stays is taken away at the next start or by the deletion, which also
 * names the worktree it deletes: a move of the project folder may have locked it.
 */
export async function unlockMovedWorktree(
  projectPath: string,
  environmentId: string,
  run: GitRunner = runCommand,
  deleted?: { projectId: string; worktreePath: string },
): Promise<void> {
  try {
    const listed = await listWorktrees(projectPath, run);
    const own = deleted && worktreeAt(listed, deleted.worktreePath);
    for (const worktree of listed) {
      const lockedByProjectMove =
        worktree === own && worktree.lockReason === projectMoveLockReason(deleted!.projectId);
      if (worktree.lockReason !== reasonFor(environmentId) && !lockedByProjectMove) continue;
      await run("git", ["-C", projectPath, "worktree", "unlock", worktree.path], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
    }
  } catch (error) {
    log.warn("move.unlock-failed", () => ({
      environmentId,
      ...classifyCommandFailure(error, { tools: ["git"] }),
    }));
  }
}

/** Whether a move's lock is on the worktree. Reads small files only and starts no Git. */
export async function hasMoveLock(environmentId: string, worktreePath: string): Promise<boolean> {
  const git = await resolveWorktreeGitPaths(worktreePath);
  if (!git?.linked) return false;
  const reason = await fs.readFile(path.join(git.gitDir, "locked"), "utf8").catch(() => null);
  return reason?.trim() === reasonFor(environmentId);
}
