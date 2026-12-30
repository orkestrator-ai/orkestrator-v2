import { promises as fs } from "node:fs";
import path from "node:path";

import { CommandFailedError, runCommand, type ExecResult } from "../shell.js";

/**
 * Git's fsmonitor daemon, and how this application keeps out of its way.
 *
 * Orkestrator used to write `core.fsmonitor=true` into every environment
 * worktree's `config.worktree`. On macOS that made every git call in those
 * worktrees wait about a second for the daemon's cookie file (much worse on
 * external volumes), some daemons hung and blocked `git status` for good, and
 * nothing ever stopped a daemon when its worktree was deleted. It is no longer
 * enabled; see docs/architecture/git-scan-caches.md.
 */

/** Prepended to a git invocation to keep it from consulting or starting a daemon. */
export const GIT_FSMONITOR_DISABLED_ARGS = ["-c", "core.fsmonitor=false"] as const;

/**
 * Keeps a host git read from running a program the repository's own config
 * names (an fsmonitor hook or a git hook). Worktree config is writable by
 * whatever runs in the worktree, so the backend must not trust it.
 */
export const HARDENED_GIT_CONFIG = [
  ...GIT_FSMONITOR_DISABLED_ARGS,
  "-c",
  "core.hooksPath=/dev/null",
] as const;

/**
 * Keeps a Git read from taking `index.lock`. `status` and `diff` otherwise
 * rewrite a stat-stale index as a courtesy, and one killed at its timeout
 * while it holds the lock leaves the file behind, which then refuses every
 * later merge, pull and commit in that checkout until someone deletes it.
 * `diff` ignores `--no-optional-locks`, so it needs its own setting.
 */
export const LOCK_FREE_GIT_READ_ARGS = [
  "--no-optional-locks",
  "-c",
  "diff.autoRefreshIndex=false",
] as const;

/** A healthy daemon answers a stop request in milliseconds. */
const DAEMON_STOP_TIMEOUT_MS = 5_000;

type GitRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<unknown>;

/**
 * Asks the worktree's fsmonitor daemon, if any, to exit. Call it before the
 * worktree is deleted or moved: a daemon outlives its directory and is never
 * reaped otherwise.
 *
 * Best effort and cheap. Git exits at once when no daemon is running, and
 * `core.fsmonitor=false` keeps this call itself from starting one. A hung daemon
 * costs at most the timeout, and then loses its socket.
 */
export async function stopGitFsmonitorDaemon(
  worktreePath: string,
  run: GitRunner = runCommand,
): Promise<void> {
  // Looked at before the stop: a daemon that ends late can have a successor by then.
  const socket = await daemonSocket(worktreePath).catch(() => null);
  try {
    await run(
      "git",
      ["-C", worktreePath, ...GIT_FSMONITOR_DISABLED_ARGS, "fsmonitor--daemon", "stop"],
      { timeoutMs: DAEMON_STOP_TIMEOUT_MS },
    );
  } catch (error) {
    if (!socket || !(error instanceof CommandFailedError) || !error.timedOut) return;
    await removeDaemonSocket(socket).catch(() => undefined);
  }
}

interface DaemonSocket {
  path: string;
  /** Tells it from a socket another daemon binds at the same path later. */
  identity: string;
}

/** The socket of the worktree's daemon, in its Git directory. Null when there is none. */
async function daemonSocket(worktreePath: string): Promise<DaemonSocket | null> {
  let gitDir = path.join(worktreePath, ".git");
  // Not `resolveWorktreeGitPaths`: the worktrees domain imports this one.
  if ((await fs.stat(gitDir)).isFile()) {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(gitDir, "utf8"));
    if (!pointer) return null;
    gitDir = path.resolve(worktreePath, pointer[1]!);
  }
  const socket = path.join(gitDir, "fsmonitor--daemon.ipc");
  const identity = await socketIdentity(socket);
  return identity ? { path: socket, identity } : null;
}

/** The change time as well: a file system can give a new socket the old one's inode. */
async function socketIdentity(socket: string): Promise<string | null> {
  const stats = await fs.lstat(socket, { bigint: true });
  return stats.isSocket() ? `${stats.dev}:${stats.ino}:${stats.ctimeNs}` : null;
}

/**
 * Cuts off a daemon that did not stop in time. Its socket still accepts
 * connections then, so Git goes on calling it "watching" and waits for it.
 * Without the socket no Git command finds it, and the daemon ends by itself: it
 * looks once a minute whether the socket is still its own. A socket that is no
 * longer the one from before the stop belongs to another daemon and stays. A
 * checkout on a network disk keeps its socket elsewhere (`fsmonitor.socketDir`)
 * and is left alone.
 */
async function removeDaemonSocket(socket: DaemonSocket): Promise<void> {
  if ((await socketIdentity(socket.path)) === socket.identity) await fs.unlink(socket.path);
}

/**
 * Process-wide on purpose: keyed by worktree path, and the migration edits that
 * worktree's own config file on the host, whichever backend asks.
 */
const fsmonitorMigrations = new Map<string, Promise<void>>();

/**
 * Removes the `core.fsmonitor=true` that older versions wrote into a linked
 * application-owned worktree's own `config.worktree`, and stops its daemon.
 * Runs once per worktree per backend process after success; concurrent calls
 * share the attempt.
 *
 * Only that file is read or written, by explicit path rather than through
 * `git config --worktree`, which falls back to the shared repository config
 * when per-worktree config is off. Callers must establish application ownership;
 * project homes (including linked checkouts) must never opt in. Any other value,
 * including the user's own `false`, is left alone.
 */
export function removeLegacyWorktreeFsmonitor(
  worktreePath: string,
  applicationOwned = false,
): Promise<void> {
  if (!applicationOwned) return Promise.resolve();
  let migration = fsmonitorMigrations.get(worktreePath);
  if (!migration) {
    migration = migrateWorktreeFsmonitor(worktreePath).catch(() => {
      // A transient Git/config failure must not disable migration for this process.
      if (fsmonitorMigrations.get(worktreePath) === migration) {
        fsmonitorMigrations.delete(worktreePath);
      }
    });
    fsmonitorMigrations.set(worktreePath, migration);
  }
  return migration;
}

async function migrateWorktreeFsmonitor(worktreePath: string): Promise<void> {
  const { stdout } = await runCommand(
    "git",
    [
      "-C",
      worktreePath,
      ...GIT_FSMONITOR_DISABLED_ARGS,
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
      "--git-path",
      "config.worktree",
    ],
    { timeoutMs: 10_000 },
  );
  const [gitDir, commonDir, configPath] = stdout.split("\n").map((line) => line.trim());
  if (!gitDir || !commonDir || !configPath || gitDir === commonDir) return;

  const value = await runCommand(
    "git",
    ["config", "--file", configPath, "--get", "core.fsmonitor"],
    { timeoutMs: 10_000 },
  ).then(
    (result) => result.stdout.trim(),
    (error) => {
      // Exit 1 means the key/file is absent. Other failures need another attempt.
      if (error instanceof CommandFailedError && error.exitCode === 1) return "";
      throw error;
    },
  );
  if (value !== "true") return;

  await runCommand("git", ["config", "--file", configPath, "--unset", "core.fsmonitor"], {
    timeoutMs: 10_000,
  });
  await stopGitFsmonitorDaemon(worktreePath);
}

/** Tests: forget which worktrees were already migrated. */
export function resetLegacyFsmonitorMigrationsForTests(): void {
  fsmonitorMigrations.clear();
}

/**
 * Runs read-only git arguments and, if that times out, runs them once more with
 * fsmonitor disabled. A hung daemon blocks every git call that consults it, and
 * no amount of waiting fixes that; skipping the daemon costs only a full scan.
 * Other failures are returned as they are.
 *
 * Both runs take no optional locks ({@link LOCK_FREE_GIT_READ_ARGS}), because
 * a read that can be killed must not be holding `index.lock` when it is.
 *
 * Use it for reads that scan the working tree (`status`, `diff` against it):
 * only those consult the daemon. Pass the caller's `signal`, because
 * `runCommand` reports a cancelled call as timed out too; that one stays
 * cancelled.
 */
export async function retryGitWithoutFsmonitorOnTimeout<T>(
  args: string[],
  run: (args: string[]) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const read = [...LOCK_FREE_GIT_READ_ARGS, ...args];
  try {
    return await run(read);
  } catch (error) {
    if (!(error instanceof CommandFailedError) || !error.timedOut || error.outputCloseTimedOut) {
      throw error;
    }
    if (signal?.aborted) throw signal.reason;
    return run([...GIT_FSMONITOR_DISABLED_ARGS, ...read]);
  }
}

/** {@link retryGitWithoutFsmonitorOnTimeout} for a host `git` run. */
export function runGitWithFsmonitorFallback(
  args: string[],
  options: Parameters<typeof runCommand>[2] = {},
): Promise<ExecResult> {
  return retryGitWithoutFsmonitorOnTimeout(
    args,
    (gitArgs) => runCommand("git", gitArgs, options),
    options.signal,
  );
}
