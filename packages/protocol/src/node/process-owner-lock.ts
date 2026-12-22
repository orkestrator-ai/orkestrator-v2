import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Self-contained so the identical lock runs in the I/O worker and exit fallback. */
export function processOwnerLockFactory(
  fs: Pick<typeof import("node:fs"), "mkdirSync" | "readdirSync" | "renameSync" | "rmdirSync">,
  path: typeof import("node:path"),
  randomUUID: () => string,
  directory: string,
  name: string,
): () => (() => void) | null {
  const { mkdirSync, readdirSync, renameSync, rmdirSync } = fs;
  const OWNER = /^(\d+)-[0-9a-f-]{36}$/;

  function alive(pid: number): boolean {
    if (pid <= 0) return true;
    try {
      process.kill(pid, 0); // Existence probe only; never terminates a process.
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }

  function removeEmpty(directory: string): void {
    try {
      rmdirSync(directory);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
    }
  }

  /**
   * Atomically publishes a nonempty lock directory. A contender can reclaim only
   * a dead owner's uniquely named empty child, then rmdir the root. A racing
   * contender can never remove a replacement owner's child or nonempty root.
   * No clock expiry can steal a lock from a slow but live process. PID reuse
   * conservatively leaves it busy. Staging directories contain no file bytes.
   */

  const token = `${process.pid}-${randomUUID()}`;
  const lock = path.join(directory, `.${name}-lock`);
  const stagePrefix = `.${name}-stage-`;
  const stage = path.join(directory, stagePrefix + token);

  return () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Clean interrupted publications; only our empty, dead-process directories.
    const names = readdirSync(directory);
    if (names.length > 1024) throw new Error("Process lock directory entry bound exceeded");
    for (const name of names) {
      if (!name.startsWith(stagePrefix)) continue;
      const owner = name.slice(stagePrefix.length);
      const match = OWNER.exec(owner);
      if (match && !alive(Number(match[1]))) {
        removeEmpty(path.join(directory, name, owner));
        removeEmpty(path.join(directory, name));
      }
    }
    mkdirSync(stage, { mode: 0o700 });
    mkdirSync(path.join(stage, token), { mode: 0o700 });
    try {
      renameSync(stage, lock);
    } catch (error) {
      removeEmpty(path.join(stage, token));
      removeEmpty(stage);
      if (
        !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
      let owners: string[];
      try {
        owners = readdirSync(lock);
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw readError;
      }
      if (owners.length === 1) {
        const match = OWNER.exec(owners[0]!);
        if (match && !alive(Number(match[1]))) removeEmpty(path.join(lock, owners[0]!));
      }
      // Also handles a process dying between removing its child and its root.
      removeEmpty(lock);
      return null;
    }
    return () => {
      removeEmpty(path.join(lock, token));
      removeEmpty(lock);
    };
  };
}

export function createProcessOwnerLock(directory: string, name: string): () => (() => void) | null {
  return processOwnerLockFactory(
    { mkdirSync, readdirSync, renameSync, rmdirSync },
    path,
    randomUUID,
    directory,
    name,
  );
}

/**
 * Removes the lock and its interrupted publications, whoever holds them. An
 * owner is a PID, which means nothing in another PID namespace: there a dead
 * holder can look alive for ever. Only for a caller that knows, from outside
 * this file, that no other process can use `directory`.
 */
export function clearAbandonedProcessOwnerLock(directory: string, name: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of names) {
    if (entry === `.${name}-lock` || entry.startsWith(`.${name}-stage-`)) {
      rmSync(path.join(directory, entry), { recursive: true, force: true });
    }
  }
}

/**
 * The lock every backend launcher (desktop, service, foreground) holds for a
 * data directory from before storage opens until process exit, and that
 * `service install` holds while it enrolls a directory. It keeps the path a
 * draining desktop backend from an earlier release takes.
 */
export function createBackendOwnershipLock(dataDir: string): () => (() => void) | null {
  return createProcessOwnerLock(path.join(dataDir, "desktop-backend"), "owner");
}
