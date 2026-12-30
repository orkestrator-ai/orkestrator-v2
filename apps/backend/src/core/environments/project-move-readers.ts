import { promises as fs, type BigIntStats } from "node:fs";

import { CommandFailedError, runCommand } from "../shell.js";
import { entriesOf, ignore } from "./project-move-guard.js";

/**
 * Takes the records of worktrees, `.git/worktrees`, away from every `git worktree prune`.
 *
 * A prune opens that folder, reads the names, and keeps it open until it has judged, and
 * perhaps deleted, the last record. So whoever does not have it open cannot decide about a
 * record any more, and it takes two steps to be rid of all others:
 *
 * 1. The folder loses the permission to be read. A prune that comes now cannot open it and
 *    ends without a word, as if there were no worktrees. One that has it open still finds
 *    each record with its lock, because searching the folder stays allowed.
 * 2. Once no Git process has it open, it is renamed.
 *
 * Only processes of this user on this machine can be seen, and the permission does not
 * stop root.
 */

/**
 * How long one clean-up waits for a prune, which takes milliseconds unless something suspends
 * it. `lookMs` is what a folder's own first look may take when nothing is left of that.
 */
export const readerWait = { limitMs: 10_000, intervalMs: 20, lookMs: 5_000 };

/**
 * What is left of {@link readerWait}. All folders that one move cleans up share it, so that
 * the user is not kept waiting once for each. Only waiting uses it up, not the work between.
 */
export type ReaderBudget = { leftMs: number };
export const newReaderBudget = (): ReaderBudget => ({ leftMs: readerWait.limitMs });

const OWNER_READ = 0o400;
const OWNER_CHANGE = 0o300;

/** Whether `/proc` shows a Git process that has the folder open. */
async function openInProc({ dev, ino }: BigIntStats): Promise<boolean> {
  // A process, or one of its files, can be gone at any time. Others belong to other users.
  const unreadable = ignore("ENOENT", "ESRCH", "EACCES", "EPERM");
  for (const { name: pid } of await entriesOf("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const command = await fs.readFile(`/proc/${pid}/comm`, "utf8").catch(unreadable);
    if (!command?.startsWith("git")) continue;
    const files = `/proc/${pid}/fd`;
    for (const file of (await fs.readdir(files).catch(unreadable)) ?? []) {
      const stat = await fs.stat(`${files}/${file}`, { bigint: true }).catch(unreadable);
      if (stat?.dev === dev && stat.ino === ino) return true;
    }
  }
  return false;
}

/** The same with `lsof`, which comes with macOS. */
async function openInLsof(
  { dev, ino }: BigIntStats,
  folder: string,
  timeoutMs: number,
): Promise<boolean> {
  // Commands that begin with "git", their numbered files only, one field a line.
  const args = ["-w", "-n", "-P", "-a", "-c", "git", "-d", "0-999999", "-F", "fDin"];
  let listing: string;
  try {
    listing = (await runCommand("/usr/sbin/lsof", args, { timeoutMs })).stdout;
  } catch (error) {
    // It also exits with 1 when there is nothing to list. But not when it was stopped.
    const none = error instanceof CommandFailedError && error.exitCode === 1 && !error.timedOut;
    if (!none || error.stderr.trim()) throw error;
    listing = error.stdout;
  }
  let device: bigint | undefined;
  for (const line of listing.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "f") device = undefined;
    else if (line[0] === "D") device = BigInt(value);
    else if (line[0] === "i" && device === dev && value === String(ino)) return true;
    else if (line[0] === "n" && value === folder) return true;
  }
  return false;
}

/**
 * Throws when Git still has the folder open and nothing is left of the budget, or when that
 * could not be found out by then. A look that fails is no answer: `lsof` does so now and then
 * on a busy Mac. So it is repeated, and never counts as one that has found nobody.
 *
 * No look is repeated after the end of the budget. A folder that comes when an earlier one
 * has used it up is still looked at, and can go when nobody is found there.
 */
async function waitForReaders(folder: string, budget: ReaderBudget): Promise<void> {
  const stat = await fs.stat(folder, { bigint: true });
  const real = await fs.realpath(folder);
  const isOpen = (timeoutMs: number) =>
    process.platform === "linux" ? openInProc(stat) : openInLsof(stat, real, timeoutMs);
  const deadline = Date.now() + budget.leftMs;
  const left = () => deadline - Date.now();
  let problem: unknown;
  try {
    // Twice in a row: a process can have been about to open it when the permission went.
    for (let clear = 0; clear < 2;) {
      const earlier = problem;
      const timeoutMs = earlier ? left() : Math.max(left(), readerWait.lookMs);
      // The pause can take longer than asked. And a timeout of 0 would be none at all.
      if (timeoutMs <= 0) throw earlier;
      problem = undefined;
      try {
        if (await isOpen(timeoutMs))
          problem = new Error(`A Git process is still reading ${folder}`);
      } catch (error) {
        // A repeated look that the deadline cuts short says less than the one before it.
        problem = earlier && left() <= 0 ? earlier : error;
      }
      clear = problem ? 0 : clear + 1;
      if (problem && left() <= readerWait.intervalMs) throw problem;
      if (clear < 2) await Bun.sleep(readerWait.intervalMs);
    }
  } finally {
    budget.leftMs = Math.max(0, left());
  }
}

/** Undoes what an interrupted {@link takeRecordsAway} has done to the folder, if it is there. */
export async function makeRecordsReadable(records: string): Promise<void> {
  const stat = await fs.lstat(records).catch(ignore("ENOENT", "ENOTDIR"));
  if (stat?.isDirectory() && !(stat.mode & OWNER_READ))
    await fs.chmod(records, (stat.mode & 0o7777) | OWNER_READ);
}

/**
 * Renames the folder `records` to `target` when no prune can be at work in it. Throws, with
 * the folder in its place and readable, when one still is at the end of the budget, or when
 * nobody can tell.
 */
export async function takeRecordsAway(
  records: string,
  target: string,
  budget: ReaderBudget,
): Promise<void> {
  const mode = (await fs.lstat(records)).mode & 0o7777;
  let at = records;
  try {
    await fs.chmod(records, (mode | OWNER_CHANGE) & ~OWNER_READ);
    await waitForReaders(records, budget);
    await fs.rename(records, target);
    at = target;
  } finally {
    await fs.chmod(at, mode | OWNER_READ);
  }
}
