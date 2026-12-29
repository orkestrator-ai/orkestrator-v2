/** A process, and what tells it from a later one with the same id. */
export interface NamedProcess {
  pid: number;
  identity: string | null;
}

/** What a validation worker started and has not seen the end of. */
export interface WorkerProcesses {
  /** Process groups, by the process that leads each. */
  groups: NamedProcess[];
  /** Processes that were about to be ended together with the worker. */
  processes: NamedProcess[];
}

export interface WorkerRecord extends NamedProcess, WorkerProcesses {
  /** The run's own directory, which the record belongs to. */
  directory: string;
  /** When this was written (epoch ms). */
  at: number;
  /** The boot it was written in, on Linux. */
  boot: string | null;
}

/**
 * Which process works on a run, as that worker said itself, in a directory
 * outside the workspace. The state in the workspace says it too, but whatever
 * runs there can write to it, so a signal never goes by it: a copied or edited
 * state could name any process of the user. Self-contained: the validation
 * worker and its control embed the source.
 */
export function createWorkerRecords(
  runtimeRequire: NodeJS.Require,
  /** Tests keep theirs beside their own workspace. */
  folder = process.env.ORKESTRATOR_VALIDATION_WORKERS_DIR,
) {
  const fs = runtimeRequire("node:fs") as typeof import("node:fs");
  const os = runtimeRequire("node:os") as typeof import("node:os");
  const path = runtimeRequire("node:path") as typeof import("node:path");
  const { createHash } = runtimeRequire("node:crypto") as typeof import("node:crypto");
  const uid = process.getuid?.();
  const home =
    folder || path.join(os.tmpdir(), `orkestrator-validation-workers-v1-${uid ?? "user"}`);
  const MAX_BYTES = 1024 * 1024;
  /** A crash can leave a record behind. No run lasts this long. */
  const STALE_MS = 7 * 24 * 3600_000;
  const fileOf = (directory: string) =>
    path.join(home, `${createHash("sha256").update(directory).digest("hex")}.json`);
  const isMissing = (error: unknown) =>
    ["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code));
  /** Only a directory that nobody else can write to says who a worker is. */
  const isPrivate = (): boolean => {
    const info = fs.lstatSync(home);
    return (
      info.isDirectory() && (uid === undefined || (info.uid === uid && (info.mode & 0o077) === 0))
    );
  };
  const boot = (): string | null => {
    try {
      return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {
      return null;
    }
  };
  const isNamed = (value: Partial<NamedProcess> | null): boolean =>
    Number.isSafeInteger(value?.pid) &&
    value!.pid! > 1 &&
    (value!.identity === null || typeof value!.identity === "string");
  return {
    /** Undefined when there is none, as for a worker of an older version. */
    read(directory: string): WorkerRecord | undefined {
      let fd: number;
      try {
        if (!isPrivate()) return undefined;
        fd = fs.openSync(
          fileOf(directory),
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
        );
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
      let text: string;
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.size > MAX_BYTES || (uid !== undefined && info.uid !== uid))
          return undefined;
        text = fs.readFileSync(fd, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      let record: WorkerRecord;
      try {
        record = JSON.parse(text);
      } catch {
        return undefined;
      }
      return isNamed(record) &&
        record.directory === directory &&
        Number.isFinite(record.at) &&
        [record.groups, record.processes].every(
          (list) => Array.isArray(list) && list.every(isNamed),
        )
        ? record
        : undefined;
    },
    write(directory: string, worker: NamedProcess & WorkerProcesses): void {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      if (!isPrivate()) throw new Error("The directory of validation workers is not private");
      const { pid, identity, groups, processes } = worker;
      const record: WorkerRecord = {
        directory,
        pid,
        identity,
        at: Date.now(),
        boot: boot(),
        groups,
        processes,
      };
      const file = fileOf(directory);
      const temp = `${file}.${process.pid}`;
      fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(temp, file);
    },
    forget(directory: string): void {
      try {
        fs.rmSync(fileOf(directory), { force: true });
      } catch {
        // It is removed with the other old ones.
      }
    },
    forgetOld(): void {
      try {
        for (const name of fs.readdirSync(home)) {
          const file = path.join(home, name);
          if (Date.now() - fs.lstatSync(file).mtimeMs > STALE_MS) fs.rmSync(file, { force: true });
        }
      } catch {
        // The next worker tries again.
      }
    },
    /** Whether the machine started anew since then, which ended everything on record. */
    isFromEarlierBoot(record: WorkerRecord): boolean {
      const current = boot();
      if (current !== null) return record.boot !== null && record.boot !== current;
      // A clock that is set anew moves this moment too, by seconds at most.
      return record.at < Date.now() - os.uptime() * 1000 - 60_000;
    },
  };
}
