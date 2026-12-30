import { canonicalWorktreePath } from "@orkestrator/protocol/node/worktree-paths";

import { runCommand } from "../shell.js";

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
 */

const GIT_TIMEOUT_MS = 120_000;
/** Names the environment, so that only this lock is ever taken away again. */
const reasonFor = (environmentId: string) => `Orkestrator is moving environment ${environmentId}`;

interface ListedWorktree {
  path: string;
  /** Null when it is not locked. */
  lockReason: string | null;
}

async function listWorktrees(projectPath: string): Promise<ListedWorktree[]> {
  const { stdout } = await runCommand(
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

/**
 * Locks the worktree at `from` for its move to `to`. False when it stays as it
 * is: somebody else locked it, or Git knows another worktree at `to`. Git
 * refuses both moves, and has to: moving a locked worktree takes a force that
 * would override those refusals as well.
 */
export async function lockWorktreeForMove(
  projectPath: string,
  environmentId: string,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    const listed = await listWorktrees(projectPath);
    const at = (target: string) =>
      listed.find(
        (worktree) => canonicalWorktreePath(worktree.path) === canonicalWorktreePath(target),
      );
    if (at(to)) return false;
    const lockReason = at(from)?.lockReason;
    if (lockReason === reasonFor(environmentId)) return true;
    if (lockReason !== null) return false;
    await runCommand(
      "git",
      ["-C", projectPath, "worktree", "lock", "--reason", reasonFor(environmentId), from],
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    return true;
  } catch {
    // The move says what is wrong with the repository, if anything is.
    return false;
  }
}

/**
 * Takes this environment's lock away, wherever its worktree is now. Best effort:
 * a lock that stays only keeps Git from pruning or removing the worktree.
 */
export async function unlockMovedWorktree(
  projectPath: string,
  environmentId: string,
): Promise<void> {
  try {
    for (const worktree of await listWorktrees(projectPath)) {
      if (worktree.lockReason !== reasonFor(environmentId)) continue;
      await runCommand("git", ["-C", projectPath, "worktree", "unlock", worktree.path], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
    }
  } catch {
    // See above.
  }
}
