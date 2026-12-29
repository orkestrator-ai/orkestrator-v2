import type { HostTestQueueWait } from "../host-test-queue.js";

/**
 * The review worker and the checkout's cooperative runner share this mailbox.
 * The versioned suffix keeps the previous unconditional marker protocol inert.
 */
export const VALIDATION_RUN_NOW_SUFFIX = ".run-now-v2";

/** How long a Run request lasts while it waits for one cooperative queue wait. */
export const VALIDATION_RUN_NOW_MS = 5000;

/**
 * How long a startup Run request (epoch zero) lasts. A click while a
 * cooperative command waits in the review's local queue must still be there
 * when the started suite reaches its first host admission, after its shell,
 * toolchain and guard stage. It matches the worker's default first-publish
 * allowance for a cooperative child.
 */
export const VALIDATION_RUN_NOW_STARTUP_MS = 60000;

/**
 * Epoch zero targets command startup, including the first cooperative
 * admission, and may last {@link VALIDATION_RUN_NOW_STARTUP_MS}. Positive
 * epochs target one cooperative queue wait and last
 * {@link VALIDATION_RUN_NOW_MS}. Self-contained: the worker embeds its source,
 * so both bounds are repeated as literals below.
 */
export function hasValidationRunNowRequest(
  fs: typeof import("node:fs"),
  file: string,
  epoch: number,
): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64) return false;
    const bytes = Buffer.alloc(65);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== stat.size) return false;
    const request = bytes.toString("utf8", 0, length).split(":");
    const expiresAt = Number(request[1]);
    const now = Date.now();
    // VALIDATION_RUN_NOW_STARTUP_MS and VALIDATION_RUN_NOW_MS.
    const lifetime = epoch === 0 ? 60000 : 5000;
    return (
      request.length === 2 &&
      request[0] === String(epoch) &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > now &&
      expiresAt <= now + lifetime
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Why a caller of the scheduler has to ask again in a moment: the queue has no
 * free place, or another process is writing to it. Undefined for every other
 * error, which asking again does not solve. Self-contained: the validation
 * worker embeds its source.
 */
export function hostTestQueueRetryReason(error: unknown): string | undefined {
  const message = String((error as Error | null)?.message);
  if (message.startsWith("Test capacity queue is full"))
    return "Waiting for a place in this machine's test queue, which is full";
  if (message.startsWith("Test capacity queue is busy"))
    return "Waiting for this machine's test queue, which is busy";
  return undefined;
}

/** How the scheduler starts to say that its queue is broken, not busy. */
export const HOST_TEST_QUEUE_BROKEN = "This machine's test queue has not answered for";

/**
 * After this long a queue that cannot even be opened is broken as well. Whoever
 * opens it keeps this time, because every try is a scheduler of its own.
 */
export const HOST_TEST_QUEUE_STUCK_MS = 10 * 60_000;

/** What the machine is really doing, as opposed to what is reserved on it. */
export interface HostTestLoad {
  /** Cores in use on average; above `cores` when work is waiting for a processor. */
  busyCores: number;
  cores: number;
  freeMemoryMiB: number;
  totalMemoryMiB: number;
}

/**
 * Cooperative host admission. SQLite owns the cross-process transaction lock;
 * no renderer or daemon needs to stay alive to preserve a queue position.
 * Keep the factory self-contained: validation workers embed its compiled body.
 */
export function createHostTestScheduler(
  options: {
    directory?: string;
    workers?: number;
    memoryMiB?: number;
    /**
     * Tests: the hardware the default budget and its ceilings derive from, in
     * place of this host's logical cores and physical memory. A test that
     * expects a particular budget must not inherit the build host's.
     */
    hardware?: { cores: number; memoryMiB: number };
    /** Tests: the wall clock every wait and window is measured on. */
    now?: () => number;
    /** Tests: the machine's real load; undefined while it is unknown. */
    readLoad?: () => HostTestLoad | undefined;
    /** Tests: CPU milliseconds used so far by each command's process tree. */
    readTreeCpu?: (children: number[]) => Map<number, number>;
    /** Tests: the system whose files and commands report processes and load; this one by default. */
    platform?: NodeJS.Platform;
    /** Tests: how long one step waits for another process's write (250 ms by default). */
    lockWaitMs?: number;
    /** Tests: the steady clock those waits are measured on, and the pause between two tries. */
    lockClock?: { now: () => number; pause: (ms: number) => void };
    /**
     * How long opening the queue may wait for another process before it says that
     * the queue is busy (15 s by default). It blocks the process, so a caller
     * that has heartbeats to write asks for less and tries again itself.
     */
    openWaitMs?: number;
  } = {},
  runtimeRequire: NodeJS.Require = require,
) {
  // Inject the fresh worker's require when serializing this factory: bundled
  // code's default can refer to a helper belonging to the parent's bundle.
  const { Database } = runtimeRequire("bun:sqlite") as typeof import("bun:sqlite");
  const fs = runtimeRequire("node:fs") as typeof import("node:fs");
  const os = runtimeRequire("node:os") as typeof import("node:os");
  const path = runtimeRequire("node:path") as typeof import("node:path");
  const { randomUUID, createHash } = runtimeRequire("node:crypto") as typeof import("node:crypto");
  const { spawnSync } = runtimeRequire("node:child_process") as typeof import("node:child_process");
  const platform = options.platform ?? process.platform;
  const readText = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const ps = (args: string[]) =>
    spawnSync("ps", args, {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 4194304,
      env: { ...process.env, LC_ALL: "C" },
    }).stdout ?? "";
  type Seen = { born: string | null; ended: boolean };
  // A process that has ended keeps its id until its parent collects it. It uses
  // nothing any more and will never do anything, so it must not count as alive.
  const hasEnded = (state: string | undefined) => /^[ZX]/.test(state ?? "");
  /** What the system knows of these processes; `ps` is asked once for all of them. */
  const inspect = (pids: number[]): Map<number, Seen> => {
    const found = new Map<number, Seen>();
    if (!pids.length) return found;
    if (platform === "linux") {
      for (const pid of pids) {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          found.set(pid, { born: fields[19] ?? null, ended: hasEnded(fields[0]) });
        } catch {}
      }
      return found;
    }
    try {
      for (const line of ps(["-o", "pid=,stat=,lstart=", "-p", pids.join(",")]).split("\n")) {
        const match = /^\s*(\d+)\s+(\S+)\s+(.*\S)\s*$/.exec(line);
        if (match) found.set(Number(match[1]), { born: match[3]!, ended: hasEnded(match[2]) });
      }
    } catch {}
    return found;
  };
  const birth = (pid: number): string | null => inspect([pid]).get(pid)?.born ?? null;
  /** Whether a process group still has a member that can do something. True while that is unknown. */
  const groupRuns = (group: number): boolean => {
    try {
      if (platform === "linux")
        return fs.readdirSync("/proc").some((name) => {
          if (!/^\d+$/.test(name)) return false;
          const stat = readText(`/proc/${name}/stat`);
          const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
          return Number(fields?.[2]) === group && !hasEnded(fields?.[0]);
        });
      if (platform === "win32") return true;
      const lines = ps(["-axo", "pgid=,stat="]).split("\n");
      return (
        lines.length < 2 ||
        lines.some((line) => {
          const match = /^\s*(\d+)\s+(\S+)/.exec(line);
          return Number(match?.[1]) === group && !hasEnded(match?.[2]);
        })
      );
    } catch {
      return true;
    }
  };
  /**
   * Whether two birth tokens name the same process. `ps` prints the start in the
   * system's time zone, and runners of any version share the stored ones, so the
   * same process reads differently after the zone changed. Two starts that lie
   * whole quarters of an hour apart, by no more than two zones can, may be one:
   * that is unsure, and what is unsure keeps its reservation.
   */
  const compareBirths = (stored: string | null, current: string | null | undefined) => {
    if (!stored || !current) return "unsure";
    if (stored === current) return "same";
    const [left, right] = [stored, current].map((token) =>
      /^\w{3} \w{3} +\d+ [\d:]{8} \d{4}$/.test(token) ? Date.parse(`${token} UTC`) : Number.NaN,
    );
    const apart = Math.abs(left! - right!);
    return apart <= 26 * 3600_000 && apart % (15 * 60_000) === 0 ? "unsure" : "other";
  };
  const positive = (value: unknown, fallback: number, max: number) => {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? Math.min(number, max) : fallback;
  };
  const now = options.now ?? (() => Date.now());
  // Every limit of the queue's own decisions, in one place. The guide to the
  // Test step (docs/architecture/test-step.md) states and explains them.
  const timing = {
    /** A command that waited this long starts by itself when the machine has room. */
    selfStartWaitMs: 10 * 60_000,
    /** Between two such starts, so the load measured includes the previous one. */
    selfStartSpacingMs: 60_000,
    /** How long a command that just started may be missing from the measured load. */
    loadLagMs: 60_000,
    /** A project or pipeline below its share, waiting this long, stops others from growing. */
    fairWaitMs: 2 * 60_000,
    /** How long a command runs before its reservation follows its real use. */
    trimAfterMs: 5 * 60_000,
    /** One measurement of a running command; the busiest of the last five counts. */
    measureMs: 60_000,
    /** How often the whole queue is looked at, by one of those who wait in it. */
    lookMs: 1_000,
    /** A queue nobody could write to for this long is broken, not busy. */
    stuckMs: 10 * 60_000,
  };
  const TRIM_WINDOWS = 5;
  const TRIM_MARGIN = 1.25;
  // Share of the processors a self-started command may fill, the share in use
  // below which a small machine counts as idle, the load above which it is
  // overloaded, and the share of memory that always stays free.
  const ROOM_CPU = 0.8;
  const IDLE_CPU = 0.2;
  const OVERLOADED_CPU = 1.25;
  const ROOM_MEMORY = 0.1;
  // The owner pid never changes for this factory, so its birth token is read
  // once instead of spawning `ps` on every enqueue.
  const selfBorn = birth(process.pid);
  // Slots are admission estimates of average CPU use, not OS limits, so the
  // default ceiling is every logical core. Hosts may oversubscribe further
  // (up to four slots per core) when their workloads are mostly waiting.
  const cores = Math.max(1, options.hardware?.cores ?? os.availableParallelism());
  const hardwareMemory = Math.max(
    512,
    Math.floor((options.hardware?.memoryMiB ?? os.totalmem() / 1048576) * 0.65),
  );
  const workers = positive(
    options.workers ?? process.env.ORKESTRATOR_TEST_HOST_WORKERS,
    Math.min(256, cores),
    Math.min(256, cores * 4),
  );
  const memoryMiB = positive(
    options.memoryMiB ?? process.env.ORKESTRATOR_TEST_HOST_MEMORY_MIB,
    hardwareMemory,
    hardwareMemory,
  );
  const directory =
    options.directory ??
    process.env.ORKESTRATOR_TEST_SCHEDULER_DIR ??
    path.join(os.tmpdir(), `orkestrator-test-scheduler-v1-${process.getuid?.() ?? "user"}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error("Test scheduler directory is not private");
  fs.chmodSync(directory, 0o700);
  const databasePath = path.join(directory, "queue.sqlite");
  if (fs.existsSync(databasePath) && fs.lstatSync(databasePath).isSymbolicLink())
    throw new Error("Invalid test scheduler database");
  const db = new Database(databasePath, { create: true });
  fs.chmodSync(databasePath, 0o600);
  type Job = {
    sequence: number;
    id: string;
    owner: string;
    pid: number;
    pidBorn: string | null;
    child: number | null;
    childBorn: string | null;
    cohort: string | null;
    bypasses: number;
    /** Current reservation: the preferred size while queued, the grant once admitted. */
    workers: number;
    /** Elastic floor; null (older rows) means the full preferred size. */
    minWorkers: number | null;
    /**
     * 1 for a contention-tolerant job: work whose outcome does not depend on
     * how busy the host is, so it need not wait for free CPU slots (see
     * {@link TOLERANT_OVERSUBSCRIPTION}). 0 (and every older row) is
     * contention-sensitive and waits for slots as before.
     */
    tolerant: number;
    memory: number;
    /** What its smallest size needs, for a start past the reserved slots; null means all of `memory`. */
    minMemory: number | null;
    resources: string;
    state: string;
    queued: number;
    admitted: number | null;
    /** Digest shared by every worktree of one project; null means the owner alone. */
    project: string | null;
    /** What people call the holder: a pipeline or environment name. */
    label: string | null;
    /** When it was started past the reserved slots because the machine had room. */
    selfStarted: number | null;
    /** The slots it was granted, once its reservation follows its real use. */
    granted: number | null;
    /** Its last CPU measurement: when, the total so far, and the cores used per window. */
    cpuAt: number | null;
    cpuMs: number | null;
    cpuWindows: string | null;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const jobs = () => db.query<Job, []>("SELECT * FROM jobs ORDER BY sequence").all();
  const remove = (id: string) => db.query("DELETE FROM jobs WHERE id=?").run(id);
  const lockWaitMs = options.lockWaitMs ?? 250;
  // Another process's write in progress is not an error of the queue. It must
  // not hold this process's event loop for long either: a caller has heartbeats
  // to write. So every step waits a moment, and then says the queue is busy.
  const isLocked = (error: unknown) =>
    /^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code)) ||
    /^database (?:table )?is locked/.test(String((error as Error | null)?.message));
  // Changes whenever another process wrote something.
  const othersVersion = () =>
    db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
  let ownWrites = 0;
  let stuck: { since: number; version: number | undefined } | undefined;
  /** Says "still waiting" to the callers, until nobody got a write in for {@link timing.stuckMs}. */
  const busy = () => {
    const at = now();
    let version: number | undefined;
    try {
      version = othersVersion();
    } catch {}
    if (!stuck || (version !== undefined && version !== stuck.version) || at < stuck.since)
      stuck = { since: at, version };
    const broken = at - stuck.since >= timing.stuckMs;
    return Object.assign(
      new Error(
        broken
          ? `This machine's test queue has not answered for ${Math.round(timing.stuckMs / 60_000)} minutes, so this did not run; another process keeps ${databasePath} locked`
          : "Test capacity queue is busy; try again in a moment",
      ),
      { queueBusy: true, broken },
    );
  };
  const isBusy = (error: unknown) => (error as { queueBusy?: boolean } | null)?.queueBusy === true;
  const steadyNow = options.lockClock?.now ?? (() => performance.now());
  const pause =
    options.lockClock?.pause ??
    ((ms: number) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    });
  const guarded = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      throw isLocked(error) ? busy() : error;
    }
  };
  /**
   * Takes the queue's write lock, or gives up after `waitMs`. SQLite's own
   * `busy_timeout` is off, because it does not hold everywhere: on macOS Bun
   * uses the system's SQLite, which lets a process wait for many times that long
   * while others queue for the lock, and refuses nobody. The waits differ, so
   * that those who ask at the same moment do not all ask again at the same one.
   */
  const lock = (waitMs: number) => {
    const givesUpAt = steadyNow() + waitMs;
    for (let tries = 0; ; tries++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        return;
      } catch (error) {
        const left = givesUpAt - steadyNow();
        if (!isLocked(error) || left <= 0) throw error;
        pause(Math.min(left, 1 + Math.random() * (2 << Math.min(tries, 3))));
      }
    }
  };
  const transaction = <T>(fn: () => T, waitMs = lockWaitMs): T =>
    guarded(() => {
      lock(waitMs);
      let result: T;
      try {
        result = fn();
        db.exec("COMMIT");
      } catch (error) {
        if (db.inTransaction) db.exec("ROLLBACK");
        throw error;
      }
      stuck = undefined;
      ownWrites += 1;
      return result;
    });
  /** One consistent look that never waits for a writer. */
  const read = <T>(fn: () => T): T => guarded(() => db.transaction(fn).deferred());
  // Writes that say what already happened: a command started or ended. They
  // cannot be refused, so a busy queue gets them later, in the same order.
  const owed: Array<() => void> = [];
  let owedTimer: ReturnType<typeof setTimeout> | undefined;
  const settleOwed = (waitMs = lockWaitMs) => {
    while (owed.length) {
      try {
        transaction(owed[0]!, waitMs);
      } catch (error) {
        if (!isBusy(error)) {
          owed.shift();
          throw error;
        }
        owedTimer ??= setTimeout(() => {
          owedTimer = undefined;
          try {
            settleOwed();
          } catch {}
        }, 1000);
        owedTimer.unref?.();
        return;
      }
      owed.shift();
    }
  };
  const owe = (write: () => void) => {
    owed.push(write);
    settleOwed();
  };
  const COLUMNS = [
    ["childBorn", "TEXT"],
    ["cohort", "TEXT"],
    ["bypasses", "INTEGER NOT NULL DEFAULT 0"],
    ["pidBorn", "TEXT"],
    ["minWorkers", "INTEGER"],
    ["tolerant", "INTEGER NOT NULL DEFAULT 0"],
    ["project", "TEXT"],
    ["label", "TEXT"],
    ["selfStarted", "INTEGER"],
    ["granted", "INTEGER"],
    ["cpuAt", "INTEGER"],
    ["cpuMs", "INTEGER"],
    ["cpuWindows", "TEXT"],
    ["minMemory", "INTEGER"],
  ] as const;
  const missingColumns = () => {
    const columns = db
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('jobs')")
      .all()
      .map((column) => column.name);
    return COLUMNS.filter(([column]) => !columns.includes(column));
  };
  // A queue in use is only read here, so opening it does not wait for a writer.
  // The newest table comes last: when it is there, so is everything else.
  const isReady = () =>
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lastLook'").get() !== null &&
    missingColumns().length === 0;
  const prepare = () => {
    db.exec(
      `PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=1048576; PRAGMA wal_autocheckpoint=32;`,
    );
    if (read(isReady)) return;
    transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS jobs (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        owner TEXT NOT NULL, pid INTEGER NOT NULL, pidBorn TEXT, child INTEGER,
        workers INTEGER NOT NULL, memory INTEGER NOT NULL, resources TEXT NOT NULL,
        state TEXT NOT NULL, queued INTEGER NOT NULL, admitted INTEGER
      ); CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, served INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER, memory INTEGER);
      CREATE TABLE IF NOT EXISTS lastSelfStart (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (key TEXT NOT NULL, recorded INTEGER NOT NULL, parallelism REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_key ON usage (key, recorded);
      CREATE TABLE IF NOT EXISTS lastLook (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL);`);
      for (const [column, type] of missingColumns())
        db.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${type}`);
    });
  };
  /**
   * Only the very first use of a queue waits here, for whoever creates it at
   * the same moment.
   */
  const whenFree = (step: () => void) => {
    const givesUpAt = steadyNow() + (options.openWaitMs ?? 15_000);
    while (true) {
      try {
        return guarded(step);
      } catch (error) {
        if (!isBusy(error) || steadyNow() >= givesUpAt) {
          db.close();
          throw error;
        }
        pause(20);
      }
    }
  };
  whenFree(prepare);
  const reap = () => {
    // Looking at a process costs a spawn on some systems, so look at all of
    // them at once and short-circuit the common same-process owner.
    const all = jobs();
    const isOwn = (job: Job) => job.pid === process.pid && job.pidBorn === selfBorn;
    const owners = inspect([
      ...new Set(
        all
          .filter((job) => job.state !== "draining" && !isOwn(job) && alive(job.pid))
          .map((job) => job.pid),
      ),
    ]);
    for (const job of all) {
      // A bare pid is not identity: a dead owner's pid can be reused by an
      // unrelated long-lived process, which would strand this reservation
      // forever. Only trust the owner when its birth token still matches; when
      // birth is unknown on either side, retain capacity rather than risk
      // running alongside a live owner.
      if (job.state !== "draining" && alive(job.pid)) {
        if (isOwn(job)) continue;
        const owner = owners.get(job.pid);
        if (!owner?.ended && compareBirths(job.pidBorn, owner?.born) !== "other") continue;
      }
      // A runner killed mid-turn may leave its detached process group alive.
      // Drain that exact registered group before lending its capacity again.
      if (job.child && alive(process.platform === "win32" ? job.child : -job.child)) {
        const leader = alive(job.child) ? inspect([job.child]).get(job.child) : undefined;
        // A group of which only ended processes are left holds nothing, whoever
        // they are.
        const runs = (leader && !leader.ended) || groupRuns(job.child);
        if (runs && alive(job.child)) {
          const child = compareBirths(job.childBorn, leader?.born);
          // If identity is uncertain, retain capacity. If the PID was reused,
          // the old group is gone; never signal the unrelated replacement.
          if (child === "unsure") continue;
          if (child === "other") {
            remove(job.id);
            continue;
          }
        }
        if (runs) {
          try {
            process.kill(process.platform === "win32" ? job.child : -job.child, "SIGKILL");
          } catch {}
          continue;
        }
      }
      remove(job.id);
    }
    db.exec("DELETE FROM owners WHERE id NOT IN (SELECT owner FROM jobs)");
  };
  const openEpoch = () => {
    reap();
    if (!jobs().length) db.exec("DELETE FROM budget");
    db.query("INSERT OR IGNORE INTO budget VALUES (1, ?, ?)").run(workers, memoryMiB);
    // Freeze the budget for an active epoch. Lowering it underneath an already
    // queued large request would strand that request forever.
  };
  whenFree(() => {
    try {
      transaction(openEpoch);
    } catch (error) {
      // Someone else is using the queue, so its budget stands. Only a queue
      // without one has to wait here.
      if (!isBusy(error) || !read(() => db.query("SELECT 1 FROM budget WHERE id=1").get()))
        throw error;
    }
  });
  const limits = () =>
    db
      .query<{ workers: number; memory: number }, []>(
        "SELECT workers, memory FROM budget WHERE id=1",
      )
      .get()!;
  // Which of `a`'s resources `b` conflicts with: "*" when either side claims
  // the whole host or the other's whole workspace, which no one label explains.
  const conflictsOn = (a: string, b: string, aOwner: string, bOwner: string): string[] => {
    const left = JSON.parse(a) as string[],
      right = JSON.parse(b) as string[];
    if (
      left.includes("*") ||
      right.includes("*") ||
      left.includes(`workspace:${bOwner}:*`) ||
      right.includes(`workspace:${aOwner}:*`)
    )
      return ["*"];
    return left.filter((value) =>
      right.some(
        (other) =>
          value === other ||
          (value.endsWith(":*") && other.startsWith(value.slice(0, -1))) ||
          (other.endsWith(":*") && value.startsWith(other.slice(0, -1))),
      ),
    );
  };
  const sameCohort = (left: Job, right: Job) =>
    left.cohort !== null && left.cohort === right.cohort && left.owner === right.owner;
  const hostResource = (name: string) =>
    "resource:" + createHash("sha256").update(name).digest("hex");
  const aggregateResource = hostResource("aggregate-test-suite");
  const overflowResource = hostResource("aggregate-test-suite-overflow");
  const hasResource = (job: Job, resource: string) =>
    job.resources.includes(JSON.stringify(resource));
  const aggregateJob = (job: Job) =>
    hasResource(job, aggregateResource) || hasResource(job, overflowResource);
  // A zero-slot running row holds the cohort's place across gaps between
  // groups. It uses the existing owner lifetime and reaping rules.
  const cohortClaim = (job: Job) => job.workers === 0;
  const blockersOn = (candidate: Job, job: Job, allowOverlap: boolean): string[] => {
    if (sameCohort(candidate, job)) return [];
    const aggregateConflict = aggregateJob(candidate) && aggregateJob(job);
    const resources = cohortClaim(job)
      ? []
      : conflictsOn(candidate.resources, job.resources, candidate.owner, job.owner);
    if (!aggregateConflict) return resources;
    const otherResources = resources.filter(
      (resource) => resource !== aggregateResource && resource !== overflowResource,
    );
    return allowOverlap ? otherResources : [aggregateResource, ...otherResources];
  };
  const hasClaim = (job: Job, running: Job[]) =>
    running.some((other) => cohortClaim(other) && sameCohort(job, other));
  const otherAggregateCohorts = (job: Job, running: Job[]) =>
    new Set(
      running
        .filter((other) => aggregateJob(other) && !sameCohort(job, other))
        .map((other) => (other.cohort ? `${other.owner}:${other.cohort}` : other.id)),
    ).size;
  // Another complete run's suite lock holds this job back. Forcing it admits
  // this one group; it must not open the run-wide claim that would let the
  // rest of its run overlap automatically. The claim follows once that lock
  // is gone, as for any normally admitted group.
  const heldByOtherSuite = (job: Job, running: Job[]) =>
    aggregateJob(job) &&
    running.some((other) => other.id !== job.id && aggregateJob(other) && !sameCohort(job, other));
  const claimCohort = (job: Job, running: Job[]) => {
    // Legacy tickets have only one label and do not own a run-wide claim.
    if (
      !job.cohort ||
      !hasResource(job, aggregateResource) ||
      !hasResource(job, overflowResource) ||
      hasClaim(job, running)
    )
      return;
    db.query(
      "INSERT INTO jobs (id,owner,pid,pidBorn,workers,memory,resources,state,queued,admitted,cohort) VALUES (?,?,?,?,0,0,?,'running',?,?,?)",
    ).run(
      randomUUID(),
      job.owner,
      job.pid,
      job.pidBorn,
      JSON.stringify([aggregateResource, overflowResource]),
      job.queued,
      now(),
      job.cohort,
    );
  };
  // Smallest reservation a job may start with. CPU slots are elastic: a job
  // starts with whatever is free above this floor. Memory and exclusive
  // resources are not elastic and must fit whole.
  const floor = (job: Job) => Math.max(1, Math.min(job.workers, job.minWorkers ?? job.workers));
  // A blocked job may be overtaken by a competing later job this many times.
  // After that it reserves the host until it fits, so backfill cannot starve it.
  const MAX_BYPASSES = 32;
  // Contention-tolerant jobs (tests with no wall-clock budget that a busy host
  // could break) do not wait for free CPU slots: they start at once, up to
  // this multiple of the slot budget, and a slower run is the only cost. Two
  // limits remain. Memory is not elastic, so it must fit as for every job.
  // And while a contention-sensitive job runs, tolerant jobs take only the
  // slots it left free, so the quiet host it waited for stays quiet.
  // Sensitive jobs count tolerant ones like any other, so they still wait
  // until the host has room; bypasses bound how long tolerant work can
  // overtake them.
  const TOLERANT_OVERSUBSCRIPTION = 2;
  const projectOf = (job: Job) => job.project ?? job.owner;
  const slotsOf = (list: Job[]) => list.reduce((sum, job) => sum + job.workers, 0);
  // What a job reserved before its reservation followed its real use.
  const grantOf = (job: Job) => Math.max(job.workers, job.granted ?? 0);
  const hasSensitive = (running: Job[]) =>
    running.some((job) => !job.tolerant && !cohortClaim(job));
  // Slots all running jobs may hold for `job` to start beside them: the budget
  // for a sensitive job, or for a tolerant one while a sensitive job runs;
  // otherwise the tolerant ceiling.
  const ceilingFor = (job: Job, running: Job[], total: number) =>
    job.tolerant && !hasSensitive(running) ? total * TOLERANT_OVERSUBSCRIPTION : total;
  /**
   * How many slots that running commands gave back the machine can really lend
   * to `job`. A command that uses little says nothing about the rest of the
   * host, so these slots are lent only while processors and memory have room.
   * What started a moment ago is not in the measured load yet and is added.
   */
  const lendable = (job: Job, running: Job[]) => {
    const real = readLoad();
    if (!real || !fitsMemory(job.memory, real)) return 0;
    const at = now();
    const starting = slotsOf(
      running.filter((other) => other.admitted !== null && at - other.admitted < timing.loadLagMs),
    );
    const room = Math.max(0, Math.floor(real.cores - real.busyCores - starting));
    // On a small machine the little that always runs would round down to nothing.
    return !starting && real.busyCores <= real.cores * IDLE_CPU ? Math.max(room, floor(job)) : room;
  };
  /** Slots `job` may still take: those never reserved, and those the machine can lend. */
  const freeWorkersFor = (job: Job, running: Job[], total: number) => {
    const ceiling = ceilingFor(job, running, total);
    const free = ceiling - slotsOf(running);
    const unreserved = ceiling - running.reduce((sum, other) => sum + grantOf(other), 0);
    return free === unreserved
      ? free
      : Math.max(unreserved, Math.min(free, lendable(job, running)));
  };
  // Held back by capacity alone: no running job has a resource it needs.
  const waitsForCapacity = (job: Job, running: Job[]) =>
    !running.some((other) => blockersOn(job, other, hasClaim(job, running)).length > 0);
  /**
   * How many more slots a job may take while another project, or another
   * pipeline of its own project, waits below its equal share. Unlimited when
   * nobody does, so an uncontested machine is used in full. Below its share a
   * project or pipeline may always start one more command at its smallest size,
   * so slots left over by the division are not wasted.
   */
  const fairRoom = (all: Job[], running: Job[], pending: Job[], total: number) => {
    const at = now();
    const waiting = pending.filter(
      (job) => at - job.queued >= timing.fairWaitMs && waitsForCapacity(job, running),
    );
    return (job: Job): number => {
      if (!waiting.length || hasClaim(job, running)) return Infinity;
      const within = (pool: Job[], partyOf: (job: Job) => string, slots: number) => {
        const share = Math.max(1, Math.floor(slots / new Set(pool.map(partyOf)).size));
        const used = (party: string) =>
          slotsOf(running.filter((other) => pool.includes(other) && partyOf(other) === party));
        const own = partyOf(job);
        const contested = waiting.some(
          (other) => pool.includes(other) && partyOf(other) !== own && used(partyOf(other)) < share,
        );
        const room = !contested
          ? Infinity
          : used(own) < share
            ? Math.max(share - used(own), floor(job))
            : 0;
        return { room, share: contested ? share : slots };
      };
      const project = within(all, projectOf, total);
      const pipeline = within(
        all.filter((other) => projectOf(other) === projectOf(job)),
        (other) => other.owner,
        project.share,
      );
      return Math.min(project.room, pipeline.room);
    };
  };
  const serve = (owner: string) => {
    const served = db
      .query<{ served: number | null }, []>("SELECT MAX(served) AS served FROM owners")
      .get();
    db.query("UPDATE owners SET served=? WHERE id=?").run((served?.served ?? 0) + 1, owner);
  };
  const admit = (overlapId?: string) => {
    reap();
    let grantedOverlap = false;
    while (true) {
      const all = jobs(),
        running = all.filter((job) => job.state !== "queued");
      const pending = all.filter((job) => job.state === "queued");
      if (!pending.length) return grantedOverlap;
      const served = new Map(
        db
          .query<{ id: string; served: number }, []>("SELECT * FROM owners")
          .all()
          .map((row) => [row.id, row.served]),
      );
      // Round robin across projects, then across the worktrees of one project,
      // FIFO within each worktree.
      const projectServed = new Map<string, number>();
      for (const job of all)
        projectServed.set(
          projectOf(job),
          Math.max(projectServed.get(projectOf(job)) ?? 0, served.get(job.owner) ?? 0),
        );
      pending.sort(
        (a, b) =>
          projectServed.get(projectOf(a))! - projectServed.get(projectOf(b))! ||
          served.get(a.owner)! - served.get(b.owner)! ||
          a.sequence - b.sequence,
      );
      const budget = limits();
      const roomFor = fairRoom(all, running, pending, budget.workers);
      const freeMemory = budget.memory - running.reduce((sum, job) => sum + job.memory, 0);
      const freeFor = (job: Job) => freeWorkersFor(job, running, budget.workers);
      const starved = (job: Job) => freeFor(job) < floor(job) || freeMemory < job.memory;
      const allowsOverlap = (job: Job) =>
        aggregateJob(job) &&
        (hasClaim(job, running) ||
          (job.id === overlapId && otherAggregateCohorts(job, running) === 1));
      const grant = (candidate: Job, allowOverlap: boolean) =>
        starved(candidate) ||
        running.some((job) => blockersOn(candidate, job, allowOverlap).length > 0)
          ? 0
          : Math.min(candidate.workers, freeFor(candidate), roomFor(candidate));
      // Later jobs backfill around blocked ones. Overtaking only counts against
      // a blocked job when it competes: for capacity the blocked job is short
      // of, or for one of its exclusive resources. A job waiting on a lock that
      // the backfill does not touch loses nothing.
      const skipped: Job[] = [];
      let next: Job | undefined,
        granted = 0,
        charged: Job[] = [];
      for (const candidate of pending) {
        // Its project or pipeline already has its share. It neither starts nor
        // keeps capacity from the one that waits below its own.
        if (roomFor(candidate) < floor(candidate)) continue;
        const allowOverlap = allowsOverlap(candidate);
        const size = grant(candidate, allowOverlap);
        const continuing = hasClaim(candidate, running);
        const competing = skipped.filter(
          (job) =>
            // A waiter blocked by this cohort cannot reserve capacity that
            // the cohort needs to finish and release its claim.
            !(continuing && aggregateJob(job) && !hasClaim(job, running)) &&
            (starved(job) || blockersOn(candidate, job, allowOverlap).length > 0),
        );
        if (size && competing.every((job) => job.bypasses < MAX_BYPASSES)) {
          next = candidate;
          granted = size;
          charged = competing;
          break;
        }
        skipped.push(candidate);
      }
      if (!next) return grantedOverlap;
      if (next.id === overlapId && allowsOverlap(next)) grantedOverlap = true;
      claimCohort(next, running);
      for (const job of charged)
        db.query("UPDATE jobs SET bypasses=bypasses+1 WHERE id=?").run(job.id);
      db.query("UPDATE jobs SET state='running', admitted=?, workers=? WHERE id=?").run(
        now(),
        granted,
        next.id,
      );
      serve(next.owner);
    }
  };
  // The container's own limit, when it has one: a container with two of the
  // machine's sixteen cores is full when those two are.
  const readContainerCpu = () => {
    const [quota, period] = (readText("/sys/fs/cgroup/cpu.max") ?? "max").split(" ").map(Number);
    const usage = /^usage_usec (\d+)/m.exec(readText("/sys/fs/cgroup/cpu.stat") ?? "");
    return usage && quota! > 0 && period! > 0
      ? { cores: quota! / period!, usedMs: Number(usage[1]) / 1000 }
      : undefined;
  };
  const readMemory = () => {
    const mib = 1048576;
    let total = os.totalmem() / mib;
    let free = os.freemem() / mib;
    if (platform === "linux") {
      const kib = Number(/^MemAvailable:\s+(\d+) kB/m.exec(readText("/proc/meminfo") ?? "")?.[1]);
      if (Number.isFinite(kib)) free = kib / 1024;
      const limit = Number(readText("/sys/fs/cgroup/memory.max"));
      const used = Number(readText("/sys/fs/cgroup/memory.current"));
      if (limit > 0 && limit / mib < total && Number.isFinite(used)) {
        const cache = Number(
          /^inactive_file (\d+)/m.exec(readText("/sys/fs/cgroup/memory.stat") ?? "")?.[1] ?? 0,
        );
        total = limit / mib;
        free = Math.min(free, (limit - Math.max(0, used - cache)) / mib);
      }
    } else if (platform === "darwin") {
      // freemem() leaves out memory macOS gives back at once when asked: what was
      // not used lately, and copies of files, which are often in active use. The
      // two overlap by an unknown part, so only the larger one counts. Purgeable
      // pages are left out for the same reason.
      const result = spawnSync("vm_stat", [], { encoding: "utf8", timeout: 1000 });
      const text = result.status === 0 ? result.stdout : "";
      const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
      const pages = (name: string) =>
        Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1]) || 0;
      const reclaimable = Math.max(
        pages("Pages inactive") + pages("Pages speculative"),
        pages("File-backed pages"),
      );
      if (page > 0) free = ((pages("Pages free") + reclaimable) * page) / mib;
    }
    return { freeMemoryMiB: free, totalMemoryMiB: total };
  };
  let loadSample:
    | { at: number; busy: number; total: number; container: ReturnType<typeof readContainerCpu> }
    | undefined;
  let load: HostTestLoad | undefined;
  /** The load over the last few seconds. Unknown until two samples lie apart. */
  const readHostLoad = (): HostTestLoad | undefined => {
    const at = now();
    const previous = loadSample;
    if (previous && at - previous.at < 5000) return load;
    let busy = 0,
      total = 0;
    const processors = os.cpus();
    for (const { times } of processors) {
      const all = times.user + times.nice + times.sys + times.idle + times.irq;
      busy += all - times.idle;
      total += all;
    }
    const container = readContainerCpu();
    loadSample = { at, busy, total, container };
    if (!previous || at - previous.at > 60_000 || total <= previous.total) {
      load = undefined;
      return load;
    }
    const count = Math.max(1, processors.length);
    // The processors' own figure never exceeds their number; the load average
    // also counts what waits for one.
    let busyCores = Math.max(
      ((busy - previous.busy) / (total - previous.total)) * count,
      os.loadavg()[0] ?? 0,
    );
    let available = count;
    if (container && previous.container) {
      const used = (container.usedMs - previous.container.usedMs) / (at - previous.at);
      if (container.cores - used < available - busyCores) {
        busyCores = used;
        available = container.cores;
      }
    }
    load = { busyCores, cores: available, ...readMemory() };
    return load;
  };
  const readLoad = options.readLoad ?? readHostLoad;
  const fitsMemory = (memory: number, real: HostTestLoad) =>
    real.freeMemoryMiB >= memory + real.totalMemoryMiB * ROOM_MEMORY;
  /** Whether there is memory for the smallest size of a job, the one it starts itself with. */
  const fitsSmallest = (job: Job, real: HostTestLoad) =>
    fitsMemory(Math.min(job.memory, job.minMemory ?? job.memory), real);
  const hasRoom = (job: Job, real: HostTestLoad) =>
    fitsSmallest(job, real) &&
    (real.busyCores + floor(job) <= real.cores * ROOM_CPU ||
      real.busyCores <= real.cores * IDLE_CPU);
  /**
   * Starts one command that has waited long enough although the reserved slots
   * say the machine is full, when its real load says otherwise. It gets its
   * smallest size, and so needs only that size's memory to be free; what it
   * reserves stays its full estimate. A pipeline with nothing running at all may also start one
   * on a machine that is full but not overloaded, which is what gives it a
   * share while others hold every slot. Exclusive resources and the
   * complete-run lock are never bypassed.
   */
  const pickSelfStart = (): { next: Job; running: Job[] } | undefined => {
    const at = now();
    const all = jobs();
    const running = all.filter((job) => job.state !== "queued");
    const due = all.filter(
      (job) =>
        job.state === "queued" &&
        at - job.queued >= timing.selfStartWaitMs &&
        waitsForCapacity(job, running),
    );
    if (!due.length) return;
    const real = readLoad();
    if (!real) return;
    const started = running.filter((job) => job.selfStarted !== null);
    if (started.length >= Math.max(1, Math.floor(real.cores / 4))) return;
    // Kept apart from the jobs: a start counts also after its command ended,
    // because the load measured may still be the one from before it.
    const last = db.query<{ at: number }, []>("SELECT at FROM lastSelfStart WHERE id=1").get()?.at;
    if (
      [last ?? null, ...started.map((job) => job.selfStarted)].some(
        // A time ahead of the clock was written before the clock was set back.
        (start) => start !== null && start <= at && at - start < timing.selfStartSpacingMs,
      )
    )
      return;
    const shareless = (job: Job) =>
      !running.some((other) => other.owner === job.owner && !cohortClaim(other));
    due.sort((a, b) => Number(shareless(b)) - Number(shareless(a)) || a.queued - b.queued);
    const next = due.find(
      (job) =>
        hasRoom(job, real) ||
        (shareless(job) &&
          real.busyCores <= real.cores * OVERLOADED_CPU &&
          fitsSmallest(job, real)),
    );
    return next && { next, running };
  };
  const selfStart = () => {
    const picked = pickSelfStart();
    if (!picked) return;
    const { next, running } = picked;
    const at = now();
    claimCohort(next, running);
    db.query(
      "UPDATE jobs SET state='running', admitted=?, workers=?, selfStarted=? WHERE id=?",
    ).run(at, floor(next), at, next.id);
    db.query("INSERT OR REPLACE INTO lastSelfStart VALUES (1, ?)").run(at);
    serve(next.owner);
  };
  /**
   * CPU used so far by each command, with everything it started: its process
   * group and session, and all their descendants. Unlike the shell's own
   * `times`, it can be read while the command runs, so a command that is about
   * to be killed is measured too.
   */
  const readProcessTreeCpu = (children: number[]): Map<number, number> => {
    type Process = { pid: number; parent: number; groups: number[]; ms: number };
    const processes: Process[] = [];
    if (process.platform === "linux") {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const stat = readText(`/proc/${name}/stat`);
        if (!stat) continue;
        const fields = stat
          .slice(stat.lastIndexOf(")") + 2)
          .split(" ")
          .map(Number);
        // ppid, pgrp, session; utime, stime, cutime and cstime in 1/100 s.
        processes.push({
          pid: Number(name),
          parent: fields[1]!,
          groups: [fields[2]!, fields[3]!],
          ms: (fields[11]! + fields[12]! + fields[13]! + fields[14]!) * 10,
        });
      }
    } else if (process.platform !== "win32") {
      const flags = process.platform === "darwin" ? ["-S"] : [];
      const result = spawnSync("ps", [...flags, "-axo", "pid=,ppid=,pgid=,time="], {
        encoding: "utf8",
        timeout: 2000,
        maxBuffer: 4194304,
        env: { ...process.env, LC_ALL: "C" },
      });
      for (const line of (result.stdout ?? "").split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?([\d:.]+)\s*$/.exec(line);
        if (!match) continue;
        const seconds = match[5]!.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
        processes.push({
          pid: Number(match[1]),
          parent: Number(match[2]),
          groups: [Number(match[3])],
          ms: (Number(match[4] ?? 0) * 86400 + seconds) * 1000,
        });
      }
    }
    const byParent = new Map<number, Process[]>();
    for (const entry of processes)
      byParent.set(entry.parent, [...(byParent.get(entry.parent) ?? []), entry]);
    const measured = new Map<number, number>();
    for (const child of children) {
      const open = processes.filter((entry) => entry.pid === child || entry.groups.includes(child));
      const seen = new Set<number>();
      let ms = 0;
      while (open.length) {
        const entry = open.pop()!;
        if (seen.has(entry.pid)) continue;
        seen.add(entry.pid);
        ms += entry.ms;
        open.push(...(byParent.get(entry.pid) ?? []));
      }
      if (seen.size) measured.set(child, ms);
    }
    return measured;
  };
  const readTreeCpu = options.readTreeCpu ?? readProcessTreeCpu;
  /**
   * Lowers the slots of long-running commands to what they really use, and
   * raises them again when they use more: up to the original grant, and only
   * into slots nobody else holds. Whoever waits in the queue does the
   * measuring, once a minute for the whole host; nobody measures while nobody
   * waits. Memory is not returned: a process keeps what it has allocated.
   */
  const trimReservations = () => {
    const at = now();
    const due = jobs().filter(
      (job) =>
        job.state === "running" &&
        job.child !== null &&
        job.admitted !== null &&
        !cohortClaim(job) &&
        at - job.admitted >= timing.trimAfterMs - 2 * timing.measureMs &&
        at - (job.cpuAt ?? 0) >= timing.measureMs,
    );
    if (!due.length) return;
    let measured: Map<number, number>;
    try {
      measured = readTreeCpu(due.map((job) => job.child!));
    } catch {
      return;
    }
    let reserved = slotsOf(jobs().filter((job) => job.state !== "queued"));
    const budget = limits().workers;
    for (const job of due) {
      const total = measured.get(job.child!);
      if (total === undefined) continue;
      const elapsed = at - (job.cpuAt ?? at);
      const windows =
        job.cpuMs === null || elapsed > 3 * timing.measureMs
          ? []
          : [
              ...(JSON.parse(job.cpuWindows ?? "[]") as number[]),
              Math.max(0, total - job.cpuMs) / elapsed,
            ].slice(-TRIM_WINDOWS);
      const granted = job.granted ?? job.workers;
      const wanted =
        windows.length >= 2 && at - job.admitted! >= timing.trimAfterMs
          ? Math.min(granted, Math.max(1, Math.ceil(Math.max(...windows) * TRIM_MARGIN)))
          : job.workers;
      const workers = Math.min(wanted, job.workers + Math.max(0, budget - reserved));
      reserved += workers - job.workers;
      db.query(
        "UPDATE jobs SET workers=?, granted=?, cpuAt=?, cpuMs=?, cpuWindows=? WHERE id=?",
      ).run(workers, granted, at, Math.round(total), JSON.stringify(windows), job.id);
    }
  };
  const MAX_HOLDERS = 4;
  const holdersOf = (list: Job[]) => {
    const holders = new Map<string, HostTestQueueWait["holders"][number]>();
    for (const job of list) {
      if (cohortClaim(job)) continue;
      const name = job.label ?? `Another test run (worktree ${job.owner.slice(0, 12)})`;
      const since = job.admitted ?? job.queued;
      const holder = holders.get(name);
      if (!holder) holders.set(name, { name, workers: job.workers, commands: 1, since });
      else {
        holder.workers += job.workers;
        holder.commands += 1;
        holder.since = Math.min(holder.since, since);
      }
    }
    return [...holders.values()].sort((a, b) => b.workers - a.workers || a.since - b.since);
  };
  /** What a ticket's holder sees. Reads only. */
  const statusOf = (id: string) => {
    const job = jobs().find((job) => job.id === id && job.pid === process.pid);
    if (!job)
      throw new Error("Validation reservation is unavailable; execution will not be repeated");
    const running = jobs().filter((candidate) => candidate.state !== "queued");
    const budget = limits();
    const ceiling = ceilingFor(job, running, budget.workers);
    // Slots given back that the machine is too busy to lend still count as
    // held by the commands that reserved them.
    const withheld =
      job.state === "queued" &&
      ceiling - slotsOf(running) >= floor(job) &&
      freeWorkersFor(job, running, budget.workers) < floor(job);
    const reserving = withheld
      ? running.map((candidate) => ({ ...candidate, workers: grantOf(candidate) }))
      : running;
    const usedWorkers = slotsOf(reserving);
    const usedMemory = running.reduce((sum, candidate) => sum + candidate.memory, 0);
    const continuing = hasClaim(job, running);
    const blockers = running.filter(
      (candidate) => blockersOn(job, candidate, continuing).length > 0,
    );
    const blocker = blockers[0];
    const sensitiveRunning = hasSensitive(running);
    const kind: HostTestQueueWait["kind"] = blocker
      ? "resource"
      : usedWorkers + floor(job) > ceiling
        ? "slots"
        : usedMemory + job.memory > budget.memory
          ? "memory"
          : "turn";
    const holders = holdersOf(kind === "resource" ? blockers : reserving);
    const selfStartsAt = job.queued + timing.selfStartWaitMs;
    const reason = blocker
      ? `exclusive resource held by worktree ${blocker.owner.slice(0, 12)} (PID ${blocker.pid})`
      : usedWorkers + floor(job) > ceiling
        ? withheld
          ? "worker slots; the machine is too busy to lend those running commands do not use"
          : job.tolerant && sensitiveRunning
            ? "worker slots a running contention-sensitive job needs"
            : job.tolerant
              ? "the contention-tolerant oversubscription ceiling"
              : "worker slots"
        : usedMemory + job.memory > budget.memory
          ? "estimated memory budget"
          : "an earlier request's fair turn";
    const needs = floor(job) < job.workers ? `${floor(job)}-${job.workers}` : String(job.workers);
    return {
      state: job.state as "queued" | "running",
      /** Slots held once running; the preferred size while queued. */
      workers: job.workers,
      /** Whether it started with its smallest size because the machine had room. */
      selfStarted: job.selfStarted !== null,
      queuedMs: (job.admitted ?? now()) - job.queued,
      queueReason:
        job.state === "queued"
          ? `Waiting for ${reason}; ${usedWorkers}/${budget.workers} slots and ${usedMemory}/${budget.memory} MiB reserved; needs ${needs} slots and ${job.memory} MiB.`
          : undefined,
      queueWait:
        job.state === "queued"
          ? ({
              kind,
              usedWorkers,
              totalWorkers: budget.workers,
              neededWorkers: floor(job),
              usedMemoryMiB: usedMemory,
              totalMemoryMiB: budget.memory,
              neededMemoryMiB: job.memory,
              holders: holders.slice(0, MAX_HOLDERS),
              ...(holders.length > MAX_HOLDERS
                ? { otherHolders: holders.length - MAX_HOLDERS }
                : {}),
              ...(kind === "resource"
                ? {}
                : now() < selfStartsAt
                  ? { startsItselfAt: selfStartsAt }
                  : { startsWhenRoom: true as const }),
            } satisfies HostTestQueueWait)
          : undefined,
      /**
       * While queued, every resource of this job that a running job of
       * another cohort holds ("*" for a whole-host or whole-workspace
       * claim); empty when nothing exclusive is in the way.
       */
      blockedOn:
        job.state === "queued"
          ? [...new Set(blockers.flatMap((candidate) => blockersOn(job, candidate, continuing)))]
          : [],
    };
  };
  type Status = ReturnType<typeof statusOf>;
  /**
   * Everything that moves the queue on when nobody enters or leaves it: the
   * tickets of dead processes, reservations that follow their real use, and
   * starts the machine's load allows.
   */
  const look = () => {
    trimReservations();
    admit();
    selfStart();
  };
  const lookDue = () => {
    const last = db.query<{ at: number }, []>("SELECT at FROM lastLook WHERE id=1").get()?.at;
    // A time ahead of the clock was written before the clock was set back.
    return last === undefined || last > now() || now() - last >= timing.lookMs;
  };
  /**
   * One of those who wait looks for all of them, at most once per
   * {@link timing.lookMs}. The turn is taken in a write of its own, so the
   * others do not queue for the lock while it looks. Without the lock there is
   * nothing to do: whoever has it moves the queue on, or the next poll looks.
   */
  const lookForAll = () => {
    const mine = transaction(() => {
      if (!lookDue()) return false;
      db.query("INSERT OR REPLACE INTO lastLook VALUES (1, ?)").run(now());
      return true;
    }, 0);
    if (mine) transaction(look);
  };
  const seen = new Map<string, { version: string; at: number; status: Status }>();
  return {
    directory,
    timing,
    capacity: () => guarded(() => ({ workers: limits().workers, memoryMiB: limits().memory })),
    owner: (workspace: string) =>
      createHash("sha256").update(fs.realpathSync(workspace)).digest("hex"),
    /** One digest for every worktree of a repository; undefined outside one. */
    project(workspace: string): string | undefined {
      const common = spawnSync(
        "git",
        ["-C", workspace, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        {
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: 65536,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        },
      );
      const directory = common.status === 0 ? common.stdout.trim() : "";
      try {
        return directory
          ? createHash("sha256").update(fs.realpathSync(directory)).digest("hex")
          : undefined;
      } catch {
        return undefined;
      }
    },
    resources(owner: string, labels: string[]) {
      return labels.map((label) => {
        // Preserve the meaning of already-discovered legacy plans. New plans
        // and repository profiles explicitly opt into workspace scope.
        if (label === "*" || label === "host:*") return "*";
        if (!label.startsWith("workspace:")) {
          const host = label.startsWith("host:") ? label.slice(5) : label;
          return "resource:" + createHash("sha256").update(host).digest("hex");
        }
        const local = label.slice(10);
        return (
          "workspace:" +
          owner +
          ":" +
          (local === "*" ? "*" : createHash("sha256").update(local).digest("hex"))
        );
      });
    },
    enqueue(request: {
      owner: string;
      /** Preferred slots; the job may start with fewer, down to minWorkers. */
      workers: number;
      /** Elastic floor. Omitted means the job needs all of `workers`. */
      minWorkers?: number;
      memoryMiB: number;
      /**
       * What the command needs at `minWorkers`. Only a start past the reserved
       * slots uses it. Omitted means that fewer workers need no less memory.
       */
      minMemoryMiB?: number;
      resources?: string[];
      cohort?: string;
      /** Contention-tolerant: may start without free CPU slots (see admit). */
      tolerant?: boolean;
      /** Digest from `project()`: worktrees of one project share its part of the host. */
      project?: string;
      /** What people call this pipeline or environment, for whoever waits behind it. */
      label?: string;
    }) {
      // Shown to others, so it is one bounded line of printable text.
      const label = request.label
        ?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim()
        .slice(0, 120);
      const id = randomUUID();
      transaction(() => {
        reap();
        const budget = limits();
        if (jobs().length >= 256)
          throw new Error("Test capacity queue is full; validation is unavailable");
        if (
          !/^[a-f0-9]{64}$/.test(request.owner) ||
          !Number.isSafeInteger(request.workers) ||
          request.workers < 1 ||
          request.workers > budget.workers ||
          (request.minWorkers !== undefined &&
            (!Number.isSafeInteger(request.minWorkers) ||
              request.minWorkers < 1 ||
              request.minWorkers > request.workers)) ||
          !Number.isSafeInteger(request.memoryMiB) ||
          request.memoryMiB < 1 ||
          request.memoryMiB > budget.memory ||
          (request.minMemoryMiB !== undefined &&
            (!Number.isSafeInteger(request.minMemoryMiB) ||
              request.minMemoryMiB < 1 ||
              request.minMemoryMiB > request.memoryMiB)) ||
          (request.resources ?? []).length > 64 ||
          (request.cohort !== undefined && !/^[a-f0-9-]{36}$/.test(request.cohort)) ||
          (request.project !== undefined && !/^[a-f0-9]{64}$/.test(request.project)) ||
          (request.tolerant !== undefined && typeof request.tolerant !== "boolean") ||
          (request.resources ?? []).some((r) => !/^(\*|[a-zA-Z0-9:_-]{1,158}(?::\*)?)$/.test(r))
        )
          throw new Error("Validation resource request exceeds the host budget");
        // New worktrees join the current virtual round, not round zero; an
        // endless stream of newcomers must not starve an existing waiter.
        db.query("INSERT OR IGNORE INTO owners SELECT ?, COALESCE(MIN(served), 0) FROM owners").run(
          request.owner,
        );
        db.query(
          "INSERT INTO jobs (id,owner,pid,pidBorn,workers,minWorkers,memory,minMemory,resources,state,queued,cohort,tolerant,project,label) VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?)",
        ).run(
          id,
          request.owner,
          process.pid,
          selfBorn,
          request.workers,
          request.minWorkers ?? null,
          request.memoryMiB,
          request.minMemoryMiB ?? null,
          JSON.stringify(request.resources ?? []),
          now(),
          request.cohort ?? null,
          request.tolerant ? 1 : 0,
          request.project ?? null,
          label || null,
        );
        admit();
      });
      return id;
    },
    /**
     * How a ticket stands. A queue changes only when someone writes to it, so
     * a poll reads, and mostly not even the whole queue; see {@link lookForAll}
     * for the write that some polls make.
     */
    poll(id: string): Status {
      if (owed.length) settleOwed(0);
      const at = now();
      const version = guarded(() => `${othersVersion()}:${ownWrites}`);
      const known = seen.get(id);
      if (known?.version === version && at >= known.at && at - known.at < timing.lookMs)
        return known.status;
      const first = read(() => {
        const status = statusOf(id);
        const waits = status.state === "queued";
        return { status, due: waits && lookDue(), starts: waits && pickSelfStart() !== undefined };
      });
      let { status } = first;
      if (first.due || first.starts) {
        try {
          if (first.due) lookForAll();
          // Reads its own load, so whoever sees room starts the command.
          else transaction(selfStart, 0);
        } catch (error) {
          if (!isBusy(error) || (error as { broken?: boolean }).broken) throw error;
        }
        status = read(() => statusOf(id));
      }
      if (status.state === "running") {
        seen.delete(id);
        const unclaimed = () => {
          const all = jobs();
          const job = all.find((candidate) => candidate.id === id);
          const running = all.filter((candidate) => candidate.state !== "queued");
          // An older scheduler sharing this database may have granted the job
          // without creating the new cohort's run-wide claim.
          // A forced group admitted past another run's suite lock gets none.
          return job?.cohort && !hasClaim(job, running) && !heldByOtherSuite(job, running)
            ? { job, running }
            : undefined;
        };
        if (read(unclaimed))
          transaction(() => {
            const found = unclaimed();
            if (found) claimCohort(found.job, found.running);
          });
        return status;
      }
      seen.set(id, { version: guarded(() => `${othersVersion()}:${ownWrites}`), at, status });
      return status;
    },
    /**
     * A fresh pressure sample authorizes only this transaction. If capacity
     * or fairness prevents a grant, the original ticket stays queued.
     */
    tryAggregateOverlap(id: string) {
      return transaction(() => {
        reap();
        const all = jobs();
        const job = all.find((candidate) => candidate.id === id && candidate.pid === process.pid);
        if (!job || job.state !== "queued" || !aggregateJob(job)) return "unchanged";
        const running = all.filter((candidate) => candidate.state !== "queued");
        const peers = otherAggregateCohorts(job, running);
        if (peers >= 2) return "full";
        if (peers !== 1 || hasClaim(job, running)) return "unchanged";
        return admit(id) ? "running" : "unchanged";
      });
    },
    releaseAggregateCohort(cohort: string) {
      owe(() => {
        db.query("DELETE FROM jobs WHERE pid=? AND cohort=? AND workers=0").run(
          process.pid,
          cohort,
        );
        admit();
      });
    },
    /**
     * Records one command's observed average CPU parallelism (CPU time over
     * wall time) under an opaque digest. History is bounded per key and host.
     */
    recordUsage(key: string, parallelism: number) {
      if (!/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(parallelism) || parallelism < 0) return;
      const at = now();
      owe(() => {
        db.query("INSERT INTO usage VALUES (?,?,?)").run(key, at, Math.min(1024, parallelism));
        db.query(
          "DELETE FROM usage WHERE key=? AND rowid NOT IN (SELECT rowid FROM usage WHERE key=? ORDER BY recorded DESC, rowid DESC LIMIT 10)",
        ).run(key, key);
        db.exec(
          "DELETE FROM usage WHERE rowid NOT IN (SELECT rowid FROM usage ORDER BY recorded DESC, rowid DESC LIMIT 4096)",
        );
      });
    },
    /** Slots a measured command needs: its busiest recent run, rounded up. */
    estimateWorkers(key: string): number | undefined {
      if (!/^[a-f0-9]{64}$/.test(key)) return undefined;
      const row = db
        .query<{ peak: number | null }, [string]>(
          "SELECT MAX(parallelism) AS peak FROM (SELECT parallelism FROM usage WHERE key=? ORDER BY recorded DESC, rowid DESC LIMIT 5)",
        )
        .get(key);
      return row?.peak == null ? undefined : Math.max(1, Math.ceil(row.peak));
    },
    /**
     * Admits one of this process's queued jobs now, at the user's request,
     * bypassing budgets and resource conflicts. It keeps its full reservation,
     * so the host may be oversubscribed until it finishes, and it still counts
     * against later admissions like any running job. Past another complete
     * run's suite lock it admits only this group: the rest of its run still
     * waits for that lock or another Run. Returns whether the job is running
     * afterwards.
     */
    forceAdmit(id: string): boolean {
      return transaction(() => {
        reap();
        const all = jobs();
        const job = all.find((job) => job.id === id && job.pid === process.pid);
        if (!job) return false;
        if (job.state !== "queued") return job.state === "running";
        const running = all.filter((candidate) => candidate.state !== "queued");
        if (!heldByOtherSuite(job, running)) claimCohort(job, running);
        db.query("UPDATE jobs SET state='running', admitted=? WHERE id=?").run(now(), id);
        serve(job.owner);
        return true;
      });
    },
    /** The machine's real load as the queue sees it; undefined while it is unknown. */
    hostLoad: () => readLoad(),
    /** CPU milliseconds a running command and everything it started have used so far. */
    treeCpuMs(child: number): number | undefined {
      try {
        return readTreeCpu([child]).get(child);
      } catch {
        return undefined;
      }
    },
    registerChild(id: string, child: number) {
      if (!Number.isSafeInteger(child) || child <= 1) throw new Error("Invalid child process");
      const born = birth(child);
      owe(() => {
        db.query(
          "UPDATE jobs SET child=?, childBorn=? WHERE id=? AND pid=? AND state='running'",
        ).run(child, born, id, process.pid);
      });
    },
    release(id: string) {
      seen.delete(id);
      owe(() => {
        db.query("UPDATE jobs SET state='draining' WHERE id=? AND pid=?").run(id, process.pid);
        admit();
      });
    },
    /**
     * Gives back what another process holds here for one workspace. For a worker
     * whose work was given away: it can stay frozen for ever, and its tickets
     * would stay with it. A command of it that still runs keeps its place until
     * it has ended, like any other whose ticket was released.
     */
    releaseWorker(owner: string, pid: number) {
      transaction(() => {
        db.query("UPDATE jobs SET state='draining' WHERE owner=? AND pid=?").run(owner, pid);
        admit();
      });
    },
    close() {
      if (owedTimer) clearTimeout(owedTimer);
      try {
        // The last chance. A ticket that stays behind is reaped with this process.
        settleOwed(5000);
      } catch {}
      if (owedTimer) clearTimeout(owedTimer);
      db.close();
    },
  };
}

export const HOST_TEST_SCHEDULER_SOURCE = `(options) => (${createHostTestScheduler.toString()})(options, require)`;

/** Exact, repository-owned declarations; never infer coverage from command names. */
export function testSchedulingPolicy(config: unknown) {
  type Profile = {
    resources?: string[];
    workers?: number;
    /** Elastic floor for `workers`; the command may start with this many. */
    minWorkers?: number;
    memoryMiB?: number;
    covers?: string[];
    noProgressTimeoutMs?: number;
    /**
     * `tolerant` when the command's outcome does not depend on how busy the
     * host is (no wall-clock budget a slow run could miss): it then starts
     * without waiting for free CPU slots. Omitted means contention-sensitive.
     */
    contention?: "tolerant" | "sensitive";
    /**
     * Automated review validation runs this suite only when the change
     * touches a path matching one of `when` (`*` within a segment, `**`
     * across segments). Otherwise it runs `instead`, or nothing.
     */
    onDemand?: { when: string[]; instead?: string };
  };
  const profiles: Record<string, Profile> = Object.create(null);
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Invalid test scheduling configuration");
  const value = config as Record<string, unknown>;
  const strings = (input: unknown): input is string[] =>
    Array.isArray(input) &&
    input.length <= 32 &&
    input.every((item) => typeof item === "string" && item.length > 0 && item.length <= 1024);
  if (value.version !== 1 || !strings(value.cooperativeCommands))
    throw new Error("Invalid cooperative test commands");
  if (value.commandProfiles !== undefined) {
    if (
      !value.commandProfiles ||
      typeof value.commandProfiles !== "object" ||
      Array.isArray(value.commandProfiles) ||
      Object.keys(value.commandProfiles).length > 32
    )
      throw new Error("Invalid test command profiles");
    for (const [command, entry] of Object.entries(value.commandProfiles)) {
      if (
        !command ||
        command.length > 1024 ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry)
      )
        throw new Error("Invalid test command profile");
      const profile = entry as Profile;
      if (
        (profile.resources !== undefined && !strings(profile.resources)) ||
        (profile.covers !== undefined && !strings(profile.covers)) ||
        (profile.workers !== undefined &&
          (!Number.isSafeInteger(profile.workers) ||
            profile.workers < 1 ||
            profile.workers > 64)) ||
        (profile.minWorkers !== undefined &&
          (!Number.isSafeInteger(profile.minWorkers) ||
            profile.minWorkers < 1 ||
            profile.minWorkers > (profile.workers ?? 64))) ||
        (profile.memoryMiB !== undefined &&
          (!Number.isSafeInteger(profile.memoryMiB) ||
            profile.memoryMiB < 1 ||
            profile.memoryMiB > 1048576)) ||
        (profile.contention !== undefined &&
          profile.contention !== "tolerant" &&
          profile.contention !== "sensitive") ||
        (profile.noProgressTimeoutMs !== undefined &&
          (!Number.isSafeInteger(profile.noProgressTimeoutMs) ||
            profile.noProgressTimeoutMs < 1000 ||
            profile.noProgressTimeoutMs > 7200000)) ||
        (profile.onDemand !== undefined &&
          (!profile.onDemand ||
            typeof profile.onDemand !== "object" ||
            Array.isArray(profile.onDemand) ||
            !Array.isArray(profile.onDemand.when) ||
            profile.onDemand.when.length > 32 ||
            !profile.onDemand.when.every(
              (pattern) =>
                typeof pattern === "string" && pattern.length > 0 && pattern.length <= 1024,
            ) ||
            (profile.onDemand.instead !== undefined &&
              (typeof profile.onDemand.instead !== "string" ||
                profile.onDemand.instead.length === 0 ||
                profile.onDemand.instead.length > 1024 ||
                profile.onDemand.instead === command))))
      )
        throw new Error("Invalid test command profile");
      profiles[command] = profile;
    }
  }
  return { cooperativeCommands: value.cooperativeCommands, profiles };
}

export const TEST_SCHEDULING_POLICY_SOURCE = testSchedulingPolicy.toString();
