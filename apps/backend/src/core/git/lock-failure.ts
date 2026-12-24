import { promises as fs } from "node:fs";

/** Git holds a lock for moments; one this old was almost certainly left behind. */
const ABANDONED_LOCK_AGE_MS = 10 * 60_000;

const LOCK_EXISTS = /Unable to create '(.+\.lock)': File exists/;

/**
 * What to do about a Git command refused because a `.lock` file exists, or
 * null for any other failure and for a lock that has since gone.
 *
 * It never deletes the lock. Its age suggests that its owner died, but nothing
 * proves it, and removing a live Git process's lock can corrupt the index.
 */
export async function describeGitLockFailure(
  error: unknown,
  now: number = Date.now(),
): Promise<string | null> {
  const lock = LOCK_EXISTS.exec(error instanceof Error ? error.message : String(error))?.[1];
  if (!lock) return null;
  const created = await fs.stat(lock).then(
    (stat) => stat.mtimeMs,
    () => null,
  );
  if (created === null) return null;
  if (now - created < ABANDONED_LOCK_AGE_MS) {
    return `Another Git process is using this checkout (${lock} exists). Try again once it finishes.`;
  }
  const since = `${new Date(created).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `A Git lock file left since ${since} is blocking this checkout: ${lock}. The Git process that made it was probably stopped before it finished. If no Git command is running there, delete the file and sync again.`;
}
