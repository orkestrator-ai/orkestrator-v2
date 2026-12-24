import { promises as fs } from "node:fs";
import path from "node:path";
import { runCommand } from "../shell.js";

/** Git holds a lock for moments; one this old was almost certainly left behind. */
const ABANDONED_LOCK_AGE_MS = 10 * 60_000;

/**
 * For the Git commands whose diagnostics are read here: without it, Git and the
 * C library translate them for the user's locale and nothing matches.
 * `LANGUAGE` is cleared because gettext prefers it to any locale but plain `C`.
 */
export const GIT_ENGLISH_MESSAGES_ENV = { LC_ALL: "C.UTF-8", LANGUAGE: "" } as const;

/** Git's own diagnostic line. What a remote prints arrives as `remote: ...`. */
const LOCAL_LOCK_DIAGNOSTIC =
  /^(?:error|fatal): (?:[^\r\n]*: )?Unable to create '([^\r\n]+\.lock)': File exists\.?\r?$/gm;

const WORKTREE_LOCKS = new Set(["index.lock", "HEAD.lock", "ORIG_HEAD.lock"]);
const SHARED_LOCKS = new Set(["packed-refs.lock", "config.lock", "shallow.lock"]);

/** When a regular lock file was last written; null when there is none (a link is not one). */
async function lockWrittenAt(lockPath: string): Promise<number | null> {
  return fs.lstat(lockPath).then(
    (stat) => (stat.isFile() ? stat.mtimeMs : null),
    () => null,
  );
}

/**
 * The real path of a lock Git takes in this checkout, or null for anything
 * else. A diagnostic can carry text a remote chose (an SSH server writes
 * straight to stderr), so the path it names proves nothing by itself.
 */
async function checkoutLockPath(root: string, named: string): Promise<string | null> {
  try {
    const { stdout } = await runCommand(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { cwd: root, timeoutMs: 10_000 },
    );
    const directories = stdout.trimEnd().split("\n");
    // A Git directory whose path contains a newline cannot be split by line.
    if (directories.length !== 2) return null;
    const [gitDir, commonDir] = await Promise.all(directories.map((dir) => fs.realpath(dir)));
    const absolute = path.resolve(root, named);
    const lock = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute));
    const shared = path.relative(commonDir!, lock);
    return WORKTREE_LOCKS.has(path.relative(gitDir!, lock)) ||
      SHARED_LOCKS.has(shared) ||
      shared.startsWith(`refs${path.sep}`)
      ? lock
      : null;
  } catch {
    return null;
  }
}

/**
 * What a lock that refused a command means now, and what to do about it.
 *
 * Nothing here deletes the lock. Its age suggests that its owner died, but
 * nothing proves it, and removing a live Git process's lock can corrupt the index.
 */
export async function describeGitLock(lockPath: string, now: number = Date.now()): Promise<string> {
  const written = await lockWrittenAt(lockPath);
  if (written === null) {
    return `A Git lock file blocked the last attempt, and is gone now: ${lockPath}. Try again.`;
  }
  if (now - written < ABANDONED_LOCK_AGE_MS) {
    return `Another Git process is using this checkout (${lockPath} exists). Try again once it finishes.`;
  }
  const since = `${new Date(written).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `A Git lock file left since ${since} is blocking this checkout: ${lockPath}. The Git process that made it was probably stopped before it finished. If no Git command is running there, delete the file and try again.`;
}

/**
 * The lock of the checkout at `root` that refused a Git command, or null for
 * any other failure, a lock that has since gone, and a path that is not one of
 * this checkout's own locks. The command must have run with
 * {@link GIT_ENGLISH_MESSAGES_ENV}.
 */
export async function findGitLockFailure(error: unknown, root: string): Promise<string | null> {
  const message = error instanceof Error ? error.message : String(error);
  for (const [, named] of message.matchAll(LOCAL_LOCK_DIAGNOSTIC)) {
    const lock = await checkoutLockPath(root, named!);
    if (lock && (await lockWrittenAt(lock)) !== null) return lock;
  }
  return null;
}
