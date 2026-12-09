import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { createHostTestScheduler } from "../../packages/protocol/src/node/host-test-scheduler";
import {
  AGGREGATE_PRESSURE_GATE_ENV,
  AGGREGATE_PRESSURE_GATE_MIN_CORES,
  AGGREGATE_PRESSURE_MAX_ENV,
  AGGREGATE_PRESSURE_SETTLE_ENV,
  AGGREGATE_SUITE_OVERFLOW_RESOURCE,
  AGGREGATE_SUITE_RESOURCE,
  createTestAdmission,
  DEFAULT_AGGREGATE_PRESSURE_MAX_PERCENT,
  type HostPressure,
} from "../../scripts/test-admission";

// Admission tests for the opt-in pressure gate that lets a second complete
// aggregate run overlap the first (efficiency item 3004, V-1; maintainer
// decision of 2026-12-09). Everything runs against a scheduler in a temporary
// directory with injected hardware and an injected pressure reader: no test
// reads this host's /proc, its core count or the real scheduler.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const SCOPE = "test-scope";
/** Host-scoped lock names do not depend on the owner they are resolved for. */
const SUITE_LOCKS = [AGGREGATE_SUITE_RESOURCE, AGGREGATE_SUITE_OVERFLOW_RESOURCE];
const SCOPE_OWNER = "c".repeat(64);
/** A host large enough for the gate: exactly its core floor. */
const LARGE_HOST = { cores: AGGREGATE_PRESSURE_GATE_MIN_CORES, memoryMiB: 32768 };

function schedulerDirectory(workers: number, memoryMiB: number) {
  const directory = mkdtempSync(path.join(tmpdir(), "test-admission-gate-"));
  const scheduler = createHostTestScheduler({
    directory,
    workers,
    memoryMiB,
    hardware: LARGE_HOST,
  });
  cleanups.push(() => {
    scheduler.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}
const until = async (condition: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await Bun.sleep(10);
  return condition();
};
const queuedJobs = (directory: string, includeClaims = false) => {
  const db = new Database(path.join(directory, "queue.sqlite"), { readonly: true });
  try {
    return db
      .query<{ id: string; resources: string; state: string }, []>(
        includeClaims
          ? "SELECT id, resources, state FROM jobs ORDER BY sequence"
          : "SELECT id, resources, state FROM jobs WHERE workers > 0 ORDER BY sequence",
      )
      .all();
  } finally {
    db.close();
  }
};
const worktreeRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), "test-admission-gate-worktree-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

describe("opt-in aggregate pressure gate", () => {
  const calm: HostPressure = { cpuSomeAvg10: 2, memorySomeAvg10: 0, memoryAvailablePercent: 60 };

  /** A pressure reader that counts how often the gate consulted it. */
  const watched = (sample: () => HostPressure | undefined) => {
    let reads = 0;
    return { read: () => (reads++, sample()), reads: () => reads };
  };
  /** Waits for the gate to have judged the host a few more times. */
  const judged = (probe: ReturnType<typeof watched>, more = 3) => {
    const target = probe.reads() + more;
    return until(() => probe.reads() >= target, 10_000);
  };
  /**
   * A wall clock that counts its reads. The queue loop reads it on every pass,
   * so a few more reads prove the gate condition was weighed a few more times.
   */
  const countedClock = () => {
    let reads = 0;
    const read = () => (reads++, Date.now());
    const passes = (more = 5) => {
      const target = reads + more;
      return until(() => reads >= target, 10_000);
    };
    return { read, passes };
  };

  function setup(workers = 8, hardware: { cores: number; memoryMiB: number } = LARGE_HOST) {
    const directory = schedulerDirectory(workers, 16384);
    const runs: Array<ReturnType<typeof createTestAdmission>> = [];
    const pending: Array<Promise<unknown>> = [];
    const holds: Array<() => void> = [];
    const finish = async () => {
      for (const run of runs) run.cancel();
      for (const release of holds.splice(0)) release();
      await Promise.allSettled(pending.splice(0));
      for (const run of runs.splice(0)) run.close();
    };
    const start = (
      env: NodeJS.ProcessEnv,
      readPressure?: () => HostPressure | undefined,
      lines: string[] = [],
      now?: () => number,
      options: { workers?: number; hardware?: typeof LARGE_HOST } = {},
    ) => {
      const root = mkdtempSync(path.join(directory, "worktree-"));
      const admission = createTestAdmission(
        root,
        {
          ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
          ORKESTRATOR_TEST_HOST_WORKERS: String(workers),
          ORKESTRATOR_TEST_HOST_MEMORY_MIB: "16384",
          ...env,
        },
        (line) => lines.push(line),
        {
          exclusiveSuite: true,
          readPressure,
          usageScope: SCOPE,
          now,
          queuePollMs: 5,
          pressureCheckMs: 10,
          hardware: options.hardware ?? hardware,
        },
      );
      runs.push(admission);
      const runGroup = (name: string, workers: number) => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        holds.push(release);
        let started = false;
        const finished = admission.run({ name, command: "unused", args: [], workers }, async () => {
          started = true;
          await hold;
          return { status: 0 };
        });
        pending.push(finished);
        return { finished, started: () => started, release };
      };
      const first = runGroup("suite", options.workers ?? 1);
      const close = async () => {
        first.release();
        await first.finished;
        admission.close();
        runs.splice(runs.indexOf(admission), 1);
      };
      return { admission, ...first, lines, runGroup, close };
    };
    cleanups.push(finish);
    return { directory, start, finish };
  }
  const enabled = { [AGGREGATE_PRESSURE_GATE_ENV]: "1", [AGGREGATE_PRESSURE_SETTLE_ENV]: "0" };

  test("default: a second complete run waits however calm the host is", async () => {
    const { directory, start } = setup();
    const probe = watched(() => calm);
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const second = start({}, probe.read);
    const wrongValue = start({ [AGGREGATE_PRESSURE_GATE_ENV]: "true" }, probe.read);
    const waiting = (run: { lines: string[] }) =>
      until(() => run.lines.some((line) => line.includes("exclusive resource held by worktree")));
    expect(await waiting(second)).toBe(true);
    expect(await waiting(wrongValue)).toBe(true);
    expect(second.started()).toBe(false);
    expect(wrongValue.started()).toBe(false);
    expect(probe.reads()).toBe(0);
    expect(queuedJobs(directory).filter((job) => job.state === "queued")).toHaveLength(2);
    second.admission.cancel();
    wrongValue.admission.cancel();
  });

  test("a calm host admits a second complete run beside the first", async () => {
    const { directory, start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const lines: string[] = [];
    const second = start(enabled, () => calm, lines);
    expect(await until(second.started)).toBe(true);
    expect(
      lines.some((line) => line.startsWith("ADMITTING suite alongside another complete run")),
    ).toBe(true);
    // Each running group has a cohort claim in addition to its worker reservation.
    const held = queuedJobs(directory);
    expect(held.map((job) => job.state)).toEqual(["running", "running"]);
    expect(queuedJobs(directory, true)).toHaveLength(4);
  });

  test("with two complete runs active a third keeps its original queue ticket", async () => {
    const { directory, start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const second = start(enabled, () => calm);
    expect(await until(second.started)).toBe(true);
    // The host stays calm throughout: the cohort limit keeps the third out.
    const probe = watched(() => calm);
    const third = start(enabled, probe.read);
    expect(
      await until(() =>
        third.lines.some((line) => line.includes("two complete runs already hold the host")),
      ),
    ).toBe(true);
    expect(await judged(probe)).toBe(true);
    expect(third.started()).toBe(false);
    expect(third.lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);
    // Its one ticket remains in the normal aggregate queue.
    const queued = queuedJobs(directory).filter((job) => job.state === "queued");
    expect(queued).toHaveLength(1);
    const owner = createHostTestScheduler({
      directory,
      workers: 8,
      memoryMiB: 16384,
      hardware: LARGE_HOST,
    });
    try {
      const resources = JSON.parse(queued[0]!.resources) as string[];
      const suiteLock = resources.filter((resource) => resource.startsWith("resource:"));
      expect(suiteLock).toEqual(owner.resources(SCOPE_OWNER, SUITE_LOCKS));
    } finally {
      owner.close();
    }
    // Once the second run ends, two runs are active again only if the third
    // takes its place: it does, beside the first.
    await second.close();
    expect(await until(third.started)).toBe(true);
    expect(third.lines.some((line) => line.startsWith("ADMITTING suite"))).toBe(true);
  });

  test("pressure above the threshold keeps the mutex until it clears", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    let sample: HostPressure = { ...calm, cpuSomeAvg10: 35 };
    const probe = watched(() => sample);
    const second = start(enabled, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    sample = { ...calm, cpuSomeAvg10: 19.9 };
    expect(await until(second.started)).toBe(true);
  });

  test("after the first run closes, the remaining cohort still gates newcomers", async () => {
    const { start } = setup();
    const first = start({});
    const second = start(enabled, () => calm);
    expect(await until(second.started)).toBe(true);
    await first.close();

    const hot = watched(() => ({ ...calm, cpuSomeAvg10: 35 }));
    const unread = watched(() => calm);
    const offClock = countedClock();
    const smallClock = countedClock();
    const off = start({}, unread.read, [], offClock.read);
    const small = start(enabled, unread.read, [], smallClock.read, {
      hardware: { ...LARGE_HOST, cores: 15 },
    });
    const gated = start(enabled, hot.read);
    expect(await offClock.passes()).toBe(true);
    expect(await smallClock.passes()).toBe(true);
    expect(await judged(hot)).toBe(true);
    expect(unread.reads()).toBe(0);
    expect([off, small, gated].map((run) => run.started())).toEqual([false, false, false]);

    // A fresh calm sample can admit a new second cohort regardless of which
    // run finished first. The two earlier ineligible tickets stay queued.
    const replacement = start(enabled, () => calm);
    expect(await until(replacement.started)).toBe(true);
    expect(replacement.lines.some((line) => line.startsWith("ADMITTING"))).toBe(true);
    expect([off, small, gated].map((run) => run.started())).toEqual([false, false, false]);
    await replacement.close();
    await second.close();
    expect(await until(() => [off, small, gated].some((run) => run.started()))).toBe(true);
  });

  test.each([
    ["hot", { ...calm, cpuSomeAvg10: 35 }],
    ["unreadable", undefined],
  ] as const)(
    "capacity freeing after a calm probe still requires a fresh sample (%s)",
    async (_label, nextPressure) => {
      const { directory, start } = setup();
      const first = start({}, undefined, [], undefined, { workers: 6 });
      const extra = first.runGroup("extra", 1);
      expect(extra.started()).toBe(true);
      let sample: HostPressure | undefined = calm;
      const probe = watched(() => sample);
      const second = start(enabled, probe.read, [], undefined, { workers: 2 });
      const third = start(enabled, probe.read, [], undefined, { workers: 2 });
      expect(await judged(probe)).toBe(true);
      const tickets = queuedJobs(directory).filter((job) => job.state === "queued");
      expect(tickets).toHaveLength(2);

      sample = nextPressure;
      extra.release();
      expect(await extra.finished).toMatchObject({ status: 0 });
      expect(await judged(probe)).toBe(true);
      expect(queuedJobs(directory).filter((job) => job.state === "queued")).toEqual(tickets);
      for (const contender of [second, third]) {
        expect(contender.started()).toBe(false);
        expect(contender.lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);
      }
      sample = calm;
      expect(await until(() => second.started() || third.started())).toBe(true);
      expect([second, third].filter((run) => run.started())).toHaveLength(1);
    },
  );

  test("an admitted cohort keeps its place while later groups queue and between groups", async () => {
    const { directory, start } = setup();
    const first = start({});
    const hot = { ...calm, cpuSomeAvg10: 35 };
    let sample = hot;
    const secondProbe = watched(() => sample);
    const second = start(enabled, secondProbe.read, [], undefined, { workers: 7 });
    const later = second.runGroup("later", 7);
    expect(await judged(secondProbe)).toBe(true);
    expect([second.started(), later.started()]).toEqual([false, false]);
    sample = calm;
    expect(await until(() => second.started() || later.started())).toBe(true);
    const [active, queued] = second.started() ? [second, later] : [later, second];

    const probe = watched(() => calm);
    const third = start(enabled, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(queued.started()).toBe(false);
    expect(third.started()).toBe(false);

    sample = hot;
    active.release();
    await active.finished;
    expect(await until(queued.started)).toBe(true);
    expect(second.lines.filter((line) => line.startsWith("ADMITTING"))).toHaveLength(1);
    queued.release();
    await queued.finished;
    expect(await judged(probe)).toBe(true);
    expect(queuedJobs(directory).map((job) => job.state)).toEqual(["running", "queued"]);
    expect(third.lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);

    await second.close();
    expect(await until(third.started)).toBe(true);
    expect(first.started()).toBe(true);
  });

  test("fixture teardown settles held and queued groups after an early failure", async () => {
    const { directory, start, finish } = setup();
    const first = start({});
    const second = start({});
    expect(first.started()).toBe(true);
    expect(second.started()).toBe(false);
    const failure = new Error("simulated assertion failure");
    const scenario = async () => {
      try {
        throw failure;
      } finally {
        await finish();
      }
    };
    await expect(scenario()).rejects.toBe(failure);
    expect(await first.finished).toMatchObject({ status: 0 });
    expect(await second.finished).toMatchObject({ status: 75 });
    expect(queuedJobs(directory, true)).toEqual([]);
  });

  test("the threshold is tunable", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probe = watched(() => calm);
    const second = start({ ...enabled, [AGGREGATE_PRESSURE_MAX_ENV]: "1" }, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    second.admission.cancel();
  });

  test("a missing, failing or non-finite reading fails closed", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probes = [
      watched(() => undefined),
      watched(() => {
        throw new Error("EACCES");
      }),
      watched(() => ({ ...calm, cpuSomeAvg10: Number.NaN })),
    ];
    const runs = probes.map((probe) => start(enabled, probe.read));
    for (const probe of probes) expect(await judged(probe)).toBe(true);
    for (const run of runs) {
      expect(run.started()).toBe(false);
      run.admission.cancel();
    }
  });

  test("too little free memory keeps the mutex", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const lowMemory = watched(() => ({ ...calm, memoryAvailablePercent: 10 }));
    const stalled = watched(() => ({ ...calm, memorySomeAvg10: 8 }));
    const second = start(enabled, lowMemory.read);
    const third = start(enabled, stalled.read);
    expect(await judged(lowMemory)).toBe(true);
    expect(await judged(stalled)).toBe(true);
    expect(second.started()).toBe(false);
    expect(third.started()).toBe(false);
    second.admission.cancel();
    third.admission.cancel();
  });

  test("calm must hold for the whole settle window, and one hot sample restarts it", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    // A fake wall clock makes the window exact; the gate reads it at most every 250 ms.
    let clock = 1_000;
    let sample: HostPressure = calm;
    const probe = watched(() => sample);
    const second = start(
      { ...enabled, [AGGREGATE_PRESSURE_SETTLE_ENV]: "2500" },
      probe.read,
      [],
      () => clock,
    );
    const tick = async (to: number, next?: HostPressure) => {
      clock = to;
      if (next) sample = next;
      expect(await judged(probe, 1)).toBe(true);
    };
    expect(probe.reads()).toBe(1); // judged calm at 1000, synchronously on enqueue
    await tick(2_000);
    await tick(3_000);
    expect(second.started()).toBe(false);
    await tick(3_400, { ...calm, cpuSomeAvg10: 90 }); // one hot sample
    await tick(3_800, calm); // calm again since 3800; calm since 1000 would already qualify
    await tick(5_800);
    expect(second.started()).toBe(false);
    await tick(6_400);
    expect(await until(second.started)).toBe(true);
  });

  test("a wait on another exclusive resource is not excused, however calm the host is", async () => {
    const { directory, start } = setup();
    const other = "b".repeat(64);
    const queueOn = createHostTestScheduler({
      directory,
      workers: 8,
      memoryMiB: 16384,
      hardware: LARGE_HOST,
    });
    const [hostResource] = queueOn.resources(other, ["host:shared-device"]);
    // Neither holder is a complete run: one holds an inherited host resource,
    // the other the whole host. Each run below inherits that host resource.
    const holders = [
      { resources: [hostResource!], label: "an inherited host resource" },
      { resources: ["*"], label: "a whole-host reservation" },
    ];
    try {
      for (const holder of holders) {
        const hold = queueOn.enqueue({
          owner: other,
          workers: 1,
          memoryMiB: 1,
          resources: holder.resources,
        });
        expect(queueOn.poll(hold).state).toBe("running");
        const probe = watched(() => calm);
        const clock = countedClock();
        const lines: string[] = [];
        const run = start(
          { ...enabled, ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) },
          probe.read,
          lines,
          clock.read,
        );
        expect(
          await until(() => lines.some((line) => line.includes("exclusive resource held by"))),
        ).toBe(true);
        // Give a gate that would wrongly open every chance to.
        expect(await clock.passes()).toBe(true);
        expect(probe.reads(), holder.label).toBe(0);
        expect(
          lines.some((line) => line.startsWith("ADMITTING")),
          holder.label,
        ).toBe(false);
        expect(run.started(), holder.label).toBe(false);
        // The original aggregate ticket is still queued.
        const queued = queuedJobs(directory).filter((job) => job.state === "queued");
        expect(queued, holder.label).toHaveLength(1);
        const suiteLocks = (JSON.parse(queued[0]!.resources) as string[]).filter(
          (resource) => resource !== hostResource && resource.startsWith("resource:"),
        );
        expect(suiteLocks, holder.label).toEqual(queueOn.resources(other, SUITE_LOCKS));
        run.admission.cancel();
        await run.finished;
        queueOn.release(hold);
      }
    } finally {
      queueOn.close();
    }
  });

  test("a wait on both the suite lock and another resource is not excused", async () => {
    const { directory, start } = setup();
    const other = "b".repeat(64);
    const queueOn = createHostTestScheduler({
      directory,
      workers: 8,
      memoryMiB: 16384,
      hardware: LARGE_HOST,
    });
    const [hostResource] = queueOn.resources(other, ["host:shared-device"]);
    const first = start({ ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) });
    try {
      expect(await until(first.started)).toBe(true);
      const probe = watched(() => calm);
      const clock = countedClock();
      const lines: string[] = [];
      const second = start(
        { ...enabled, ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) },
        probe.read,
        lines,
        clock.read,
      );
      expect(
        await until(() => lines.some((line) => line.includes("exclusive resource held by"))),
      ).toBe(true);
      expect(await clock.passes()).toBe(true);
      // The pressure gate cannot free the inherited host resource.
      expect(probe.reads()).toBe(0);
      expect(lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);
      expect(second.started()).toBe(false);
      second.admission.cancel();
    } finally {
      queueOn.close();
    }
  });

  test("without a holder there is nothing to excuse and the gate never reads pressure", async () => {
    const { start } = setup();
    const probe = watched(() => calm);
    const only = start(enabled, probe.read);
    expect(await until(only.started)).toBe(true);
    expect(probe.reads()).toBe(0);
  });

  test("an affected or concurrent-allowed run takes no complete-run lock, gate or not", async () => {
    const directory = schedulerDirectory(4, 8192);
    const probe = watched(() => calm);
    const admission = createTestAdmission(
      worktreeRoot(),
      { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ...enabled },
      () => {},
      { readPressure: probe.read, usageScope: SCOPE, hardware: LARGE_HOST },
    );
    try {
      let seen: ReturnType<typeof queuedJobs> = [];
      await admission.run({ name: "suite", command: "unused", args: [], workers: 1 }, async () => {
        seen = queuedJobs(directory);
        return { status: 0 };
      });
      expect(JSON.parse(seen[0]!.resources)).toHaveLength(1);
      expect(probe.reads()).toBe(0);
    } finally {
      admission.close();
    }
  });
  test("the default CPU ceiling sits near what two overlapped runs averaged", () => {
    expect(DEFAULT_AGGREGATE_PRESSURE_MAX_PERCENT).toBeGreaterThanOrEqual(20);
    expect(DEFAULT_AGGREGATE_PRESSURE_MAX_PERCENT).toBeLessThanOrEqual(25);
    expect(AGGREGATE_PRESSURE_GATE_MIN_CORES).toBe(16);
  });

  test("below 16 logical cores the gate is ignored and a second run waits as without it", async () => {
    const { directory, start } = setup(8, {
      cores: AGGREGATE_PRESSURE_GATE_MIN_CORES - 1,
      memoryMiB: 32768,
    });
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probe = watched(() => calm);
    const clock = countedClock();
    const second = start(enabled, probe.read, [], clock.read);
    expect(
      await until(() =>
        second.lines.some((line) => line.includes("exclusive resource held by worktree")),
      ),
    ).toBe(true);
    expect(
      second.lines.some(
        (line) =>
          line.startsWith("NOTE") && line.includes("15 logical cores") && line.includes("needs 16"),
      ),
    ).toBe(true);
    // Give a gate that would wrongly open every chance to.
    expect(await clock.passes()).toBe(true);
    expect(probe.reads()).toBe(0);
    expect(second.started()).toBe(false);
    expect(queuedJobs(directory).filter((job) => job.state === "queued")).toHaveLength(1);
    second.admission.cancel();
    expect(await second.finished).toMatchObject({ status: 75, infrastructureError: true });
  });

  test("a run the gate cannot admit still ends incomplete with exit 75 when its wait expires", async () => {
    const { start } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const hot = watched(() => ({ ...calm, cpuSomeAvg10: 35 }));
    const second = start({ ...enabled, ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1000" }, hot.read);
    const result = await second.finished;
    expect(result).toMatchObject({ status: 75, infrastructureError: true });
    expect(String((result as { output?: string }).output)).toContain("Host capacity wait expired");
    expect(hot.reads()).toBeGreaterThan(0);
    expect(second.started()).toBe(false);
  });
});
