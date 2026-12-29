import path from "node:path";
import * as fs from "node:fs";
import {
  createHostTestScheduler,
  hasValidationRunNowRequest,
  HOST_TEST_QUEUE_BROKEN,
  HOST_TEST_QUEUE_STUCK_MS,
  hostTestQueueRetryReason,
  VALIDATION_RUN_NOW_SUFFIX,
} from "../packages/protocol/src/node/host-test-scheduler";
import type { HostTestQueueWait } from "../packages/protocol/src/host-test-queue";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import type { CommandResult, TestGroup } from "./test-all";
import { TEST_WAIT_STATE_ENV, writeTestWaitState } from "./test-wait-state";

/**
 * Host resource held by every contention-sensitive group of a complete
 * aggregate run. Groups of one run share their cohort's claim, and the
 * default mutex makes other runs wait until that cohort closes. Overlapping
 * full suites made each slower than running them back to back and pushed
 * subprocess tests into timeouts. Contention-tolerant groups (`test-tiers.ts`)
 * never take it: they are admitted at once, without waiting for free CPU
 * slots, and a busy host only makes them slower.
 */
export const AGGREGATE_SUITE_RESOURCE = "host:aggregate-test-suite";
export const AGGREGATE_SUITE_OVERFLOW_RESOURCE = "host:aggregate-test-suite-overflow";

/**
 * Opt-in per host, default off. `1` lets a complete run that is queued behind
 * another complete run start anyway once the host has been calm for a while,
 * on hosts with at least {@link AGGREGATE_PRESSURE_GATE_MIN_CORES} logical
 * cores. At most two complete runs overlap; the mutex stays the default and
 * the fallback. Maintainer decision of 2026-12-09 on the figures the testing
 * guide summarises ("Overlapping complete runs: the CPU-pressure gate").
 */
export const AGGREGATE_PRESSURE_GATE_ENV = "ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE";
/**
 * Fewest logical cores on which the gate admits a second complete run. Two
 * overlapped runs were measured only on a 16-core host (load averaged about
 * 22); on fewer cores the gate stays off and complete runs keep the mutex.
 */
export const AGGREGATE_PRESSURE_GATE_MIN_CORES = 16;
/**
 * CPU `some avg10` (percent of time some task waited for a CPU) must stay below
 * this. The default, 20, is at the bottom of the 19-24 % that two overlapped
 * runs averaged, so a host already carrying two runs does not look calm.
 */
export const AGGREGATE_PRESSURE_MAX_ENV = "ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MAX_PERCENT";
/** Calm must hold this long without a single hot or unreadable sample. */
export const AGGREGATE_PRESSURE_SETTLE_ENV = "ORKESTRATOR_TEST_AGGREGATE_PRESSURE_SETTLE_MS";
/** `MemAvailable` must be at least this percentage of `MemTotal`. */
export const AGGREGATE_PRESSURE_MIN_MEMORY_ENV =
  "ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MIN_MEMORY_AVAILABLE_PERCENT";
/**
 * Default off. `1` sizes each group's reservation from what its previous
 * runs measured (see {@link groupUsageKey}) instead of the static
 * worker plan, and lets it start on a busy host with a quarter of that.
 */
export const ADAPTIVE_RESERVATION_ENV = "ORKESTRATOR_TEST_ADAPTIVE_RESERVATION";
export const DEFAULT_AGGREGATE_PRESSURE_MAX_PERCENT = 20;
export const DEFAULT_AGGREGATE_PRESSURE_SETTLE_MS = 15_000;
export const DEFAULT_AGGREGATE_PRESSURE_MIN_MEMORY_PERCENT = 25;
/** Memory `some avg10` ceiling: stalls on memory mean the host is already short. */
export const AGGREGATE_PRESSURE_MAX_MEMORY_PERCENT = 5;

/**
 * How long a group must have run before a cut-off run says what it uses: a
 * second when its time limit ended it, as for a finished one, and longer when
 * something else did, since it may not have left its setup.
 */
export const LEARN_AFTER_MS = 1_000;
export const LEARN_STOPPED_AFTER_MS = 30_000;

/** What the pressure gate needs to know about the host right now. */
export interface HostPressure {
  /** `/proc/pressure/cpu` `some avg10`, percent. */
  cpuSomeAvg10: number;
  /** `/proc/pressure/memory` `some avg10`, percent. */
  memorySomeAvg10: number;
  /** `MemAvailable` as a percentage of `MemTotal`. */
  memoryAvailablePercent: number;
}

/**
 * Reads Linux pressure stall information. Anything missing, unreadable or
 * malformed yields `undefined`, which the gate treats as "not calm" (fail
 * closed). `procRoot` and `platform` are injectable for tests.
 */
export function readHostPressure(
  procRoot = "/proc",
  platform: NodeJS.Platform = process.platform,
): HostPressure | undefined {
  if (platform !== "linux") return undefined;
  try {
    const some = (name: string) => {
      const match = /^some avg10=(\d+(?:\.\d+)?) /m.exec(
        readFileSync(`${procRoot}/pressure/${name}`, "utf8"),
      );
      const value = match ? Number(match[1]) : Number.NaN;
      if (!Number.isFinite(value)) throw new Error("unreadable pressure");
      return value;
    };
    const meminfo = readFileSync(`${procRoot}/meminfo`, "utf8");
    const kib = (field: string) =>
      Number(new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1]);
    const total = kib("MemTotal"),
      available = kib("MemAvailable");
    if (!(total > 0) || !Number.isFinite(available)) return undefined;
    return {
      cpuSomeAvg10: some("cpu"),
      memorySomeAvg10: some("memory"),
      memoryAvailablePercent: (available / total) * 100,
    };
  } catch {
    return undefined;
  }
}

/**
 * Opaque digest naming a group's identity for the host `usage` table, shared by
 * every worktree of one repository. The host's budget, tier, worker plan and
 * exact command all change how much CPU a group uses, so all of them are part
 * of it; a worktree-specific timings path is not.
 */
export function groupUsageKey(
  scope: string,
  group: Pick<TestGroup, "name" | "cwd" | "command" | "args" | "env" | "workers">,
  tier: string,
): string {
  const args = group.args.map((arg) =>
    arg.includes("orkestrator-test-timings.") ? "<timings>" : arg,
  );
  const env = Object.entries(group.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(
      JSON.stringify([
        "aggregate-group-v1",
        scope,
        tier,
        group.name,
        group.cwd ?? ".",
        group.command,
        args,
        env,
        group.workers ?? 1,
      ]),
    )
    .digest("hex");
}

/** Per-invocation projection; the host database remains admission authority. */
export function createTestAdmission(
  root: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  options: {
    clock?: () => number;
    /** Use the complete-run mutex and its opt-in pressure gate. */
    exclusiveSuite?: boolean;
    /** Wall clock for queue waits and their deadlines; `Date.now` by default. */
    now?: () => number;
    /** Host pressure reader for the opt-in pressure gate; the real `/proc` by default. */
    readPressure?: () => HostPressure | undefined;
    /** Identity scope for learned group CPU; the repository's Git common directory by default. */
    usageScope?: string;
    /** Tests: how long one step waits for another process's write to the queue. */
    lockWaitMs?: number;
    /** Tests: how long one try to open the queue waits for another process (1 s by default). */
    openWaitMs?: number;
    /** Tests: how often a queued group re-checks admission (100 ms by default). */
    queuePollMs?: number;
    /** Tests: the shortest gap between two pressure-gate reads (250 ms by default). */
    pressureCheckMs?: number;
    /**
     * Tests: the hardware the host budget and the pressure gate's core floor
     * derive from; this host's by default.
     */
    hardware?: { cores: number; memoryMiB: number };
    /** Tests: CPU milliseconds used so far by each running group's process tree. */
    readTreeCpu?: (children: number[]) => Map<number, number>;
  } = {},
) {
  const clock = options.clock ?? (() => performance.now());
  const now = options.now ?? (() => Date.now());
  const queuePollMs = options.queuePollMs ?? 100;
  const pressureCheckMs = options.pressureCheckMs ?? 250;
  if (env.ORKESTRATOR_TEST_PARENT_RESERVATION) {
    throw new Error(
      "Nested aggregate validation requires this exact command in .orkestrator-test-scheduler.json; no tests were started (avoided double reservation)",
    );
  }
  const inherited = env.ORKESTRATOR_VALIDATION_RESOURCES ?? "[]";
  if (inherited.length > 8192)
    throw new Error("Validation resource declarations exceed their bound");
  const resources: unknown = JSON.parse(inherited);
  if (
    !Array.isArray(resources) ||
    resources.length > 32 ||
    resources.some(
      (resource) =>
        typeof resource !== "string" ||
        !/^(\*|resource:[a-f0-9]{64}|workspace:[a-f0-9]{64}:(?:[a-f0-9]{64}|\*))$/.test(resource),
    )
  )
    throw new Error("Invalid validation resource declarations");
  // Automatic admission allows constituents of one command to share its
  // exclusive resources only within their own cohort.
  const cohort = randomUUID();
  // Opt-in pressure gate: off unless explicitly enabled, and only on a host
  // large enough for two complete runs. Without a complete-run lock there is
  // nothing to relax.
  const gateRequested = Boolean(options.exclusiveSuite) && env[AGGREGATE_PRESSURE_GATE_ENV] === "1";
  const logicalCores = options.hardware?.cores ?? availableParallelism();
  const gateEnabled = gateRequested && logicalCores >= AGGREGATE_PRESSURE_GATE_MIN_CORES;
  if (gateRequested && !gateEnabled)
    log(
      `NOTE ${AGGREGATE_PRESSURE_GATE_ENV}=1 is ignored: this host has ${logicalCores} logical cores and the gate needs ${AGGREGATE_PRESSURE_GATE_MIN_CORES}; complete runs keep the one-run-per-host lock`,
    );
  const nonNegative = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return env[name] !== undefined && env[name] !== "" && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  };
  const gateMaxCpu = nonNegative(
    AGGREGATE_PRESSURE_MAX_ENV,
    DEFAULT_AGGREGATE_PRESSURE_MAX_PERCENT,
  );
  const gateSettleMs = nonNegative(
    AGGREGATE_PRESSURE_SETTLE_ENV,
    DEFAULT_AGGREGATE_PRESSURE_SETTLE_MS,
  );
  const gateMinMemory = nonNegative(
    AGGREGATE_PRESSURE_MIN_MEMORY_ENV,
    DEFAULT_AGGREGATE_PRESSURE_MIN_MEMORY_PERCENT,
  );
  const readPressure = options.readPressure ?? (() => readHostPressure());
  // Pressure sampling is shared by every waiting group of this run.
  let calmSince: number | undefined,
    lastGateCheck = Number.NEGATIVE_INFINITY,
    thirdRunLogged = false;
  const gateOpens = () => {
    const at = now();
    // PSI averages move over seconds; polling it per group per 100 ms is noise.
    if (at - lastGateCheck < pressureCheckMs) return false;
    lastGateCheck = at;
    let pressure: HostPressure | undefined;
    try {
      pressure = readPressure();
    } catch {
      pressure = undefined;
    }
    const calm =
      pressure !== undefined &&
      [pressure.cpuSomeAvg10, pressure.memorySomeAvg10, pressure.memoryAvailablePercent].every(
        Number.isFinite,
      ) &&
      pressure.cpuSomeAvg10 < gateMaxCpu &&
      pressure.memorySomeAvg10 < AGGREGATE_PRESSURE_MAX_MEMORY_PERCENT &&
      pressure.memoryAvailablePercent >= gateMinMemory;
    // Fail closed: one hot or unreadable sample restarts the settle window,
    // because avg10 lags the load a second concurrent run would add.
    if (!calm) calmSince = undefined;
    else calmSince ??= at;
    return calm && at - (calmSince ?? at) >= gateSettleMs;
  };
  let usageScope = options.usageScope;
  const resolveUsageScope = () => {
    if (usageScope === undefined) {
      const common = spawnSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: root,
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 65536,
        stdio: ["ignore", "pipe", "ignore"],
      });
      usageScope =
        common.status === 0 && common.stdout.trim()
          ? path.resolve(root, common.stdout.trim())
          : root;
      try {
        usageScope = realpathSync(usageScope);
      } catch {}
    }
    return usageScope;
  };
  const adaptiveReservation = env[ADAPTIVE_RESERVATION_ENV] === "1";
  type AdmissionJob = {
    state: "queued" | "running";
    queueReason?: string;
    queueWait?: HostTestQueueWait;
  };
  const jobs = new Map<string, AdmissionJob>();
  const channel = env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE;
  const waitState = env[TEST_WAIT_STATE_ENV];
  const runNowPath = channel && channel + VALIDATION_RUN_NOW_SUFFIX;
  let runNowEpoch = 1;
  let runNowAcceptedEpoch: number | undefined;
  const queueTimeout = Math.max(
    1000,
    Math.min(86400000, Number(env.ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS) || 1800000),
  );
  // Whoever waits behind this run sees whose it is: the pipeline or environment
  // that started it, or the folder a person runs it in.
  const label = env.ORKESTRATOR_VALIDATION_LABEL || path.basename(root);
  let cancelled = false,
    queueExpired = false,
    queueBroken = false,
    groupFailed = false,
    groupTimedOut = false,
    incomplete = false,
    sequence = 0;
  // Integrate wall time once, before every state transition. Parallel groups
  // do not multiply either deadline. Running takes precedence over queued;
  // individual tickets separately enforce their own queue wait deadline.
  let executionMs = 0,
    queuedMs = 0,
    clockAt = clock();
  const advanceClock = () => {
    const now = clock();
    const elapsed = Math.max(0, now - clockAt);
    if (Array.from(jobs.values()).some((job) => job.state === "running")) executionMs += elapsed;
    else if (jobs.size) queuedMs += elapsed;
    clockAt = now;
  };
  const settle = (key: string) => {
    advanceClock();
    jobs.delete(key);
  };
  // Running groups whose CPU use can still be read, by their key in `jobs`.
  const measurable = new Map<string, { usageKey: string; child: number; startedAt: number }>();
  let cutOff: Array<{ usageKey: string; cores: number }> = [];
  const learn = (usageKey: string, cores: number) => {
    try {
      scheduler.recordUsage(usageKey, cores);
    } catch {
      // Measurement can never change a group's result.
    }
  };
  function publish(done = false) {
    advanceClock();
    const now = Date.now();
    const running = Array.from(jobs.values()).some((job) => job.state === "running");
    const state = done ? (incomplete ? "incomplete" : "completed") : running ? "running" : "queued";
    const waiting = done
      ? undefined
      : Array.from(jobs.values()).find((job) => job.queueReason !== undefined);
    // A wrapper's limit leaves this wait out; it never cancels the run.
    if (waitState)
      writeTestWaitState(waitState, {
        waiting: state === "queued" && jobs.size > 0,
        waitedMs: Math.floor(queuedMs),
        heartbeat: now,
      });
    if (!channel) return;
    const temp = channel + "." + process.pid + "." + ++sequence;
    writeFileSync(
      temp,
      JSON.stringify({
        version: 1,
        timing: "wall",
        pid: process.pid,
        state,
        queueReason: waiting?.queueReason,
        queueWait: waiting?.queueWait,
        ...(queueExpired ? { queueExpired } : {}),
        ...(queueBroken ? { queueBroken } : {}),
        // What failed stays a failure, whatever keeps the other groups from running.
        ...(groupFailed ? { groupFailed } : {}),
        ...(groupTimedOut ? { groupTimedOut } : {}),
        runNowEpoch,
        runNowAcceptedEpoch,
        heartbeat: now,
        executionMs: Math.floor(executionMs),
        queuedMs: Math.floor(queuedMs),
      }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(temp, channel);
  }
  publish();
  const openScheduler = () => {
    const queue = createHostTestScheduler({
      directory: env.ORKESTRATOR_TEST_SCHEDULER_DIR,
      workers: Number(env.ORKESTRATOR_TEST_HOST_WORKERS),
      memoryMiB: Number(env.ORKESTRATOR_TEST_HOST_MEMORY_MIB),
      openWaitMs: options.openWaitMs ?? 1000,
      ...(options.hardware ? { hardware: options.hardware } : {}),
      ...(options.readTreeCpu ? { readTreeCpu: options.readTreeCpu } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {}),
    });
    try {
      return { scheduler: queue, capacity: queue.capacity() };
    } catch (error) {
      queue.close();
      throw error;
    }
  };
  /**
   * Opens the queue. One that another process keeps locked is a wait like any
   * other: this run stays queued, reports it, and ends as expired or broken,
   * never as a failure of the tests. It blocks, since nothing else can happen
   * before the budget is known; a signal still ends the process at once.
   */
  const openWhenFree = () => {
    const openingSince = now();
    const opening: AdmissionJob = { state: "queued" };
    const giveUp = (message: string) => {
      incomplete = true;
      publish(true);
      return new Error(message);
    };
    while (true) {
      try {
        const opened = openScheduler();
        settle("open");
        return opened;
      } catch (error) {
        const reason = hostTestQueueRetryReason(error);
        if (reason === undefined) throw error;
        if (!jobs.has("open")) {
          advanceClock();
          jobs.set("open", opening);
          log(`QUEUED: ${reason}`);
        }
        opening.queueReason = reason;
        publish();
        const waited = now() - openingSince;
        if (waited >= queueTimeout) {
          queueExpired = true;
          throw giveUp("Host capacity wait expired; tests did not run");
        }
        if (waited >= HOST_TEST_QUEUE_STUCK_MS) {
          queueBroken = true;
          throw giveUp(
            `${HOST_TEST_QUEUE_BROKEN} ${Math.round(HOST_TEST_QUEUE_STUCK_MS / 60_000)} minutes, so the tests did not run`,
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, queuePollMs * 10);
      }
    }
  };
  const { scheduler, capacity } = openWhenFree();
  const owner = scheduler.owner(root);
  const project = scheduler.project(root);
  // Claim both labels so older worktrees sharing this scheduler obey the
  // mutex even if they still use separate primary and overflow tickets.
  const suiteResources = options.exclusiveSuite
    ? scheduler.resources(owner, [AGGREGATE_SUITE_RESOURCE, AGGREGATE_SUITE_OVERFLOW_RESOURCE])
    : [];
  const heartbeat = setInterval(() => {
    try {
      publish();
    } catch {
      cancelled = true;
    }
  }, 500);
  return {
    capacity,
    /**
     * Reads what the running groups used so far. Called right before they are
     * stopped, because nothing is left to read afterwards; `cancel` records it.
     */
    measureBeforeStop() {
      cutOff = [...measurable.values()].flatMap(({ usageKey, child, startedAt }) => {
        const ranMs = clock() - startedAt;
        if (ranMs < LEARN_STOPPED_AFTER_MS) return [];
        const cpuMs = scheduler.treeCpuMs(child);
        return cpuMs === undefined ? [] : [{ usageKey, cores: cpuMs / ranMs }];
      });
    },
    cancel() {
      cancelled = true;
      for (const { usageKey, cores } of cutOff) learn(usageKey, cores);
      cutOff = [];
    },
    async run(
      group: TestGroup,
      execute: (group: TestGroup) => Promise<CommandResult>,
      /** The reservation serves a second group too, so one group's CPU use does not size it. */
      { shared = false }: { shared?: boolean } = {},
    ): Promise<CommandResult> {
      // The queue's ticket; none while the queue has no place for one.
      let id: string | undefined;
      const key = randomUUID();
      let queuedAt: number | undefined;
      try {
        if (cancelled) throw new Error("Validation was cancelled before admission");
        const planned = Math.min(capacity.workers, group.workers ?? 1);
        // Contention-tolerant groups take no complete-run lock and need no
        // free CPU slots (the scheduler's admit()); everything else waits.
        const tolerant = group.contention === "tolerant" && !group.exclusive;
        // Opt-in: reserve what earlier runs of this exact group
        // used, never more than the plan, with an elastic floor so a mostly
        // waiting group can start on a busy host. No history keeps the plan.
        const usageKey = groupUsageKey(
          resolveUsageScope(),
          group,
          env.ORKESTRATOR_TEST_TIER || "default",
        );
        let workers = planned,
          minWorkers: number | undefined,
          learned: number | undefined;
        if (adaptiveReservation && !group.exclusive) {
          learned = scheduler.estimateWorkers(usageKey);
          if (learned !== undefined) {
            workers = Math.max(1, Math.min(planned, learned));
            minWorkers = Math.max(1, Math.ceil(workers / 4));
          }
        }
        // Memory is not elastic: the group still starts every planned Bun
        // worker however few CPU slots it learned it needs, so its memory
        // estimate stays that of the plan.
        const memoryMiB = group.exclusive
          ? capacity.memoryMiB
          : Math.min(capacity.memoryMiB, planned * 1024);
        const request = {
          owner,
          cohort,
          workers,
          ...(minWorkers !== undefined ? { minWorkers } : {}),
          memoryMiB,
          resources: group.exclusive
            ? ["*"]
            : [
                "worktree:" + owner + ":" + group.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 70),
                ...(group.workspaceBuild ? [`worktree:${owner}:workspace-build`] : []),
                ...resources,
                ...(tolerant ? [] : suiteResources),
              ],
          ...(tolerant ? { tolerant: true } : {}),
          ...(project ? { project } : {}),
          label,
        };
        advanceClock();
        const job: AdmissionJob = { state: "queued" };
        jobs.set(key, job);
        log(
          `QUEUED ${group.name}: ${tolerant ? "contention-tolerant, starts without free CPU slots" : "waiting for host capacity"}`,
        );
        queuedAt = now();
        const { queueDeadline } = group;
        let lastReason: string | undefined;
        let granted: number;
        let queuedMs: number;
        while (true) {
          let status: ReturnType<typeof scheduler.poll>;
          try {
            if (!id) {
              id = scheduler.enqueue(request);
              delete job.queueReason;
              publish();
            }
            status = scheduler.poll(id);
            if (
              !cancelled &&
              status.state === "queued" &&
              runNowPath &&
              !Array.from(jobs.values()).some((job) => job.state === "running") &&
              (queueDeadline === undefined || now() < queueDeadline) &&
              now() - queuedAt < queueTimeout &&
              // A click in the worker's local queue also covers the first
              // host admission. Later groups require a fresh click.
              (hasValidationRunNowRequest(fs, runNowPath, runNowEpoch) ||
                (runNowEpoch === 1 && hasValidationRunNowRequest(fs, runNowPath, 0))) &&
              scheduler.forceAdmit(id)
            ) {
              runNowAcceptedEpoch = runNowEpoch;
              status = scheduler.poll(id);
            }
          } catch (error) {
            // A full or busy queue is one more reason to wait, not a failed group.
            const reason = hostTestQueueRetryReason(error);
            if (reason === undefined) {
              queueBroken ||= String((error as Error)?.message).startsWith(HOST_TEST_QUEUE_BROKEN);
              throw error;
            }
            if (job.queueReason !== reason) {
              lastReason = job.queueReason = reason;
              delete job.queueWait;
              log(`QUEUED ${group.name}: ${reason}`);
              publish();
            }
            if (cancelled) throw new Error("Validation was cancelled while queued");
            if (queueDeadline !== undefined && now() >= queueDeadline)
              throw new Error("No time left to wait for host capacity; tests did not run");
            if (now() - queuedAt >= queueTimeout) {
              queueExpired = true;
              throw new Error("Host capacity wait expired; tests did not run");
            }
            // Asking for a place takes the queue's lock, so it asks less often.
            await new Promise((resolve) => setTimeout(resolve, queuePollMs * 10));
            continue;
          }
          job.queueReason = status.queueReason;
          job.queueWait = status.queueWait;
          // Before the grant: capacity freed between two polls does not start a
          // group whose time to wait has passed. The ticket is released below.
          if (!cancelled && queueDeadline !== undefined && now() >= queueDeadline)
            throw new Error("No time left to wait for host capacity; tests did not run");
          if (status.state === "running") {
            // Ordinary admission also ends this queue wait. A Run request for
            // this epoch cannot spill over into another group.
            runNowEpoch++;
            queuedMs = Math.max(0, Math.floor(now() - queuedAt));
            granted = status.workers;
            advanceClock();
            job.state = "running";
            delete job.queueReason;
            delete job.queueWait;
            publish();
            break;
          }
          if (status.queueReason !== lastReason) {
            lastReason = status.queueReason;
            log(`QUEUED ${group.name}: ${lastReason}`);
          }
          if (cancelled) throw new Error("Validation was cancelled while queued");
          if (now() - queuedAt >= queueTimeout) {
            queueExpired = true;
            throw new Error("Host capacity wait expired; tests did not run");
          }
          // Opt-in gate: only a wait on another complete run's suite lock can
          // be excused, and only while the host has been calm. A wait on any
          // other exclusive resource (an inherited host resource, a whole-host
          // reservation) is not one the overflow lock relieves.
          if (
            gateEnabled &&
            !group.exclusive &&
            !tolerant &&
            status.blockedOn.length > 0 &&
            status.blockedOn.every((resource) => suiteResources.includes(resource)) &&
            gateOpens()
          ) {
            let overlap: ReturnType<typeof scheduler.tryAggregateOverlap> = "unchanged";
            try {
              overlap = scheduler.tryAggregateOverlap(id);
            } catch (error) {
              if (hostTestQueueRetryReason(error) === undefined) throw error;
            }
            if (overlap === "running") {
              log(
                `ADMITTING ${group.name} alongside another complete run: CPU pressure stayed below ${gateMaxCpu}% on ${logicalCores} logical cores (opt-in ${AGGREGATE_PRESSURE_GATE_ENV})`,
              );
              continue;
            }
            if (overlap === "full" && !thirdRunLogged) {
              thirdRunLogged = true;
              log(
                `QUEUED ${group.name}: two complete runs already hold the host; the ${AGGREGATE_PRESSURE_GATE_ENV} gate admits at most two`,
              );
            }
          }
          await new Promise((resolve) => setTimeout(resolve, queuePollMs));
        }
        if (cancelled) throw new Error("Validation was cancelled before execution");
        if (env.ORKESTRATOR_VALIDATION_HEAD_REF) {
          const options = {
            cwd: root,
            encoding: "utf8" as const,
            timeout: 10000,
            maxBuffer: 1024 * 1024,
          };
          const head = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], options);
          if (head.status !== 0 || head.stdout.trim() !== env.ORKESTRATOR_VALIDATION_HEAD_REF)
            throw new Error(
              "Repository changed while queued; group did not run against a stale snapshot",
            );
          const status = spawnSync(
            "git",
            ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            options,
          );
          if (status.status !== 0)
            throw new Error(
              "Repository changed while queued; group did not run against a stale snapshot",
            );
          if (status.stdout.replaceAll("\0", "").trim())
            log("NOTE worktree is dirty while queued; continuing with recorded environment drift");
        }
        log(
          `RUNNING ${group.name} (${granted} worker slots; waited ${(queuedMs / 1000).toFixed(1)}s${learned !== undefined ? `; adaptive: learned ${learned} of ${planned} planned` : ""})`,
        );
        const ticket = id;
        const executed = await execute({
          ...group,
          measureCpu: true,
          onSpawn: (pid) => {
            if (!shared) measurable.set(key, { usageKey, child: pid, startedAt: clock() });
            scheduler.registerChild(ticket, pid);
          },
        });
        measurable.delete(key);
        const result = { ...executed, queuedMs };
        if (result.infrastructureError || result.timeoutReason || result.outputLimitExceeded)
          incomplete = true;
        else if (result.status !== 0 && !cancelled) groupFailed = true;
        // One that spent its limit waiting for the machine did not run too long.
        if (result.timeoutReason && result.timeoutReason !== "waiting") groupTimedOut = true;
        // Learn from an undisturbed run, and from one that ran long enough
        // before a limit ended it: a group that always reaches its limit would
        // otherwise reserve the same guess every time. A failed group
        // understates what a healthy one uses, one that waited for the machine
        // says nothing, and a short sample is noise. A cancelled run was
        // measured before it was stopped. Measurement can never change the
        // group's verdict.
        const { cpu } = result;
        if (
          cpu &&
          !cancelled &&
          !result.infrastructureError &&
          result.timeoutReason !== "waiting" &&
          (result.timeoutReason || result.outputLimitExceeded)
        ) {
          const enough =
            result.timeoutReason === "absolute" ? LEARN_AFTER_MS : LEARN_STOPPED_AFTER_MS;
          if (cpu.spanMs >= enough) learn(usageKey, cpu.ms / cpu.spanMs);
        }
        if (
          cpu &&
          cpu.spanMs >= LEARN_AFTER_MS &&
          result.status === 0 &&
          !result.infrastructureError &&
          !result.timeoutReason &&
          !result.outputLimitExceeded &&
          !cancelled
        ) {
          const observedCores = cpu.ms / cpu.spanMs;
          try {
            scheduler.recordUsage(usageKey, observedCores);
            return { ...result, observedCores, reservedSlots: granted };
          } catch {
            return result;
          }
        }
        return result;
      } catch (error) {
        incomplete = true;
        return {
          status: 75,
          infrastructureError: true,
          output: error instanceof Error ? error.message : String(error),
          // Still queued: all of this time was waiting.
          ...(jobs.get(key)?.state === "queued" && queuedAt !== undefined
            ? { queuedMs: Math.max(0, Math.floor(now() - queuedAt)) }
            : {}),
        };
      } finally {
        // Releasing or publishing must never replace the group's real result: a
        // failed release or artifact write is incomplete evidence, not a lost
        // run. Without this guard a throw here rejects Promise.all in runAllTests.
        measurable.delete(key);
        try {
          if (id) scheduler.release(id);
          settle(key);
          publish();
        } catch {
          incomplete = true;
        }
      }
    },
    close() {
      clearInterval(heartbeat);
      try {
        try {
          if (suiteResources.length) scheduler.releaseAggregateCohort(cohort);
          publish(true);
        } catch {
          incomplete = true;
        }
      } finally {
        scheduler.close();
      }
    },
  };
}
