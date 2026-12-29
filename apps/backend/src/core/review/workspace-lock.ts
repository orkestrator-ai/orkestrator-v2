/** What a run's state says about its worker. */
export interface LockHolder {
  pid?: number;
  identity?: string | null;
  heartbeat: number;
}

/** How the validation worker and its control look at a lock that is held. */
export const WORKSPACE_LOCK_LOOKS = { lookMs: 1000, silentLooks: 10 };

/**
 * The lock that lets one validation run at a time work in a workspace: the
 * directory `.validation-lock` beside the runs' own, with the holder's run id in
 * its `owner` file. Self-contained: the validation worker and its control embed
 * the source.
 *
 * A worker can end at any point, so no state it leaves may hold the workspace
 * for good. The lock appears together with its owner, by renaming a finished
 * directory into place, and a lock whose owner is certainly gone is moved aside
 * by whoever waits for it. Every change is one rename that cannot replace a
 * directory with something in it, so two that act at once cannot take each
 * other's lock.
 */
export function createWorkspaceLock(
  runtimeRequire: NodeJS.Require,
  options: {
    /** The directory that holds every run's own. */
    artifacts: string;
    /** The run that asks. */
    runId: string;
    /** Whether the worker behind this unfinished state is certainly gone. */
    isGone: (record: LockHolder, directory: string) => boolean;
    /**
     * Whether nothing that a worker which is gone had running is left. It also
     * makes sure that whatever is left ends.
     */
    leftNothing?: (directory: string) => boolean;
    /**
     * Ends a worker that has given no sign of life for long although its process
     * is still there. True once nothing of it is left.
     */
    endSilent?: (record: LockHolder, directory: string) => boolean;
    /** How often a held lock is looked at. */
    lookMs: number;
    /**
     * Looks in a row that have to find the same last sign of life. After the
     * machine slept every worker looks silent, until it has had a moment to write
     * again.
     */
    silentLooks: number;
  },
) {
  const fs = runtimeRequire("node:fs") as typeof import("node:fs");
  const path = runtimeRequire("node:path") as typeof import("node:path");
  const { artifacts, runId } = options;
  const lockPath = path.join(artifacts, ".validation-lock");
  // How old a lock without an owner, or an owner's unreadable state, has to be.
  // A live worker rewrites its state twice a second; an older version creates
  // the lock a moment before it writes its owner.
  const UNREADABLE_MS = 30000;
  let lookedAt = 0;
  let silent = { heartbeat: Number.NaN, looks: 0 };
  // A worker that was held and then killed ended just now, however old its last
  // sign of life is. The watchdog of a command it left needs a moment to see it.
  const GONE_LOOKS = 4;
  let gone = 0;

  const ageOf = (file: string): number | undefined => {
    try {
      return Date.now() - fs.lstatSync(file).mtimeMs;
    } catch {
      return undefined;
    }
  };
  /** The owner's run id; null when there is no owner file, "" when it names no run. */
  const ownerOf = (): string | null => {
    try {
      const owner = fs.readFileSync(path.join(lockPath, "owner"), "utf8");
      return /^[A-Za-z0-9_-]{1,200}$/.test(owner) ? owner : "";
    } catch {
      return null;
    }
  };
  const ownerIsGone = (owner: string): boolean => {
    const directory = path.join(artifacts, owner);
    const statePath = path.join(directory, "state.json");
    let record: LockHolder & { run: { id: string; status: string; results?: unknown[] } };
    try {
      const stat = fs.lstatSync(statePath);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid validation state");
      record = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (record?.run?.id !== owner || !Number.isFinite(record.heartbeat))
        throw new Error("Invalid validation state");
    } catch {
      return (ageOf(statePath) ?? ageOf(lockPath) ?? 0) > UNREADABLE_MS;
    }
    // A state that can be read says who the owner is. Whatever goes wrong from
    // here on leaves it unknown whether that one still works, so it keeps the lock.
    try {
      // It ended, and had time enough since then to give the lock back.
      if (!["planned", "running"].includes(record.run.status))
        return Date.now() - record.heartbeat > 3000;
      if (options.isGone(record, directory)) {
        const leftRunning = (
          (record.run.results ?? []) as Array<{ status?: string; startedAt?: string }>
        ).some(
          (result) =>
            result.startedAt !== undefined && ["queued", "running"].includes(result.status ?? ""),
        );
        const waited = !leftRunning || ++gone >= GONE_LOOKS;
        return options.leftNothing?.(directory) !== false && waited;
      }
      silent = {
        heartbeat: record.heartbeat,
        looks: record.heartbeat === silent.heartbeat ? silent.looks + 1 : 1,
      };
      return silent.looks >= options.silentLooks && options.endSilent?.(record, directory) === true;
    } catch {
      return false;
    }
  };
  /** Moves the lock to `target`, which fails once another worker did the same. */
  const setAside = (target: string): boolean => {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.renameSync(lockPath, target);
      return true;
    } catch {
      return false;
    }
  };
  const abandoned = (owner: string) => path.join(artifacts, owner, "abandoned-lock");
  /** Puts a lock with its owner in place. False when there is one with an owner already. */
  const take = (): boolean => {
    const prepared = path.join(artifacts, runId, "workspace-lock");
    fs.rmSync(prepared, { recursive: true, force: true });
    fs.mkdirSync(prepared, { mode: 0o700 });
    fs.writeFileSync(path.join(prepared, "owner"), runId, { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(prepared, lockPath);
      return true;
    } catch (error) {
      fs.rmSync(prepared, { recursive: true, force: true });
      if (["ENOTEMPTY", "EEXIST"].includes(String((error as NodeJS.ErrnoException).code)))
        return false;
      throw error;
    }
  };
  return {
    /** Takes the lock if it is free, or held by nobody who is still there. */
    acquire(): boolean {
      let lock: import("node:fs").Stats;
      try {
        lock = fs.lstatSync(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return take();
      }
      if (Math.abs(Date.now() - lookedAt) < options.lookMs) return false;
      lookedAt = Date.now();
      const owner = ownerOf();
      if (owner) return ownerIsGone(owner) && setAside(abandoned(owner)) && take();
      if (Date.now() - lock.mtimeMs <= UNREADABLE_MS) return false;
      // An empty directory is replaced as it is. One with an unusable owner file
      // is moved to a name that only this lock can have.
      if (owner === null) return take();
      const name = `.validation-lock-orphan-${lock.ino}-${Math.floor(lock.mtimeMs)}`;
      return setAside(path.join(artifacts, name)) && take();
    },
    /** Gives the lock back, if it is still this run's. */
    release(): void {
      if (ownerOf() !== runId) return;
      const released = path.join(artifacts, runId, "released-lock");
      if (setAside(released)) fs.rmSync(released, { recursive: true, force: true });
    },
    /** For a run whose worker is certainly gone: nobody else gives its lock back. */
    abandon(): void {
      if (ownerOf() === runId) setAside(abandoned(runId));
    },
  };
}
