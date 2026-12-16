/**
 * A cross-process lease on the entry port `service-preview-seeded-electron.spec.ts`
 * gives environment A.
 *
 * A's test needs that exact port: it opens the seeded preview while nothing
 * listens there, then expects the Run button's server to take it. So the port
 * must stay unbound until A's run, and a probe cannot hold it. Two fixtures
 * running at once (two worktrees, or a repeat run beside a normal one) could
 * otherwise both probe the same free port; the second A would then fall back
 * to another port while its test still expects the first.
 *
 * Each lease owns a block of `BLOCK_SIZE` ports, the entry port and the
 * fixture server's four fallbacks, through an exclusive lock file. Leases
 * never overlap, so another fixture's A never starts on the port this
 * fixture's B may move to. The lock records the owning pid. A lock left by a
 * killed run is skipped, not reclaimed: deleting another process's lock file
 * can race a third process taking the same block, and the range has hundreds
 * of blocks to move on to.
 */
import { randomInt } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PARENT_TMPDIR_ENV } from "../../tests/temp-sweep";

/** The entry port plus the fixture dev server's four fallback ports. */
export const BLOCK_SIZE = 5;
const FIRST_BLOCK = Math.ceil(16_000 / BLOCK_SIZE);
const LAST_BLOCK = Math.floor(32_000 / BLOCK_SIZE);

export interface EntryPortLease {
  readonly port: number;
  release(): Promise<void>;
}

export interface EntryPortLeaseOptions {
  /** Directory holding the lock files; shared by every fixture on the host. */
  readonly lockDir?: string;
  /** First block to try (block × BLOCK_SIZE is the entry port). Random by default. */
  readonly startBlock?: number;
  /** How many consecutive blocks to try before giving up. */
  readonly attempts?: number;
  /** Whether `port` can be bound on loopback right now. */
  readonly isBindable?: (port: number) => Promise<boolean>;
}

/**
 * The host's shared temporary directory. Test processes each get a private
 * `TMPDIR` (`tests/private-tmpdir.ts`), which two concurrent runs would not
 * share, so the locks go in the directory that private one replaced.
 */
export function defaultLockDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env[PARENT_TMPDIR_ENV] || os.tmpdir(), "orkestrator-seeded-entry-ports");
}

async function tryLock(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid }));
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function loopbackPortBindable(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export async function leaseEntryPort(options: EntryPortLeaseOptions = {}): Promise<EntryPortLease> {
  const lockDir = options.lockDir ?? defaultLockDir();
  const isBindable = options.isBindable ?? loopbackPortBindable;
  const attempts = options.attempts ?? 40;
  const blocks = LAST_BLOCK - FIRST_BLOCK + 1;
  const start = options.startBlock ?? randomInt(FIRST_BLOCK, LAST_BLOCK + 1);
  await mkdir(lockDir, { recursive: true });
  for (let offset = 0; offset < attempts; offset++) {
    const block = FIRST_BLOCK + ((start - FIRST_BLOCK + offset + blocks) % blocks);
    const port = block * BLOCK_SIZE;
    const lockPath = path.join(lockDir, `${port}.lock`);
    if (!(await tryLock(lockPath))) continue;
    if (!(await isBindable(port))) {
      await rm(lockPath, { force: true });
      continue;
    }
    let released = false;
    return {
      port,
      async release() {
        if (released) return;
        released = true;
        await rm(lockPath, { force: true });
      },
    };
  }
  throw new Error("No free seeded fixture entry port block");
}
