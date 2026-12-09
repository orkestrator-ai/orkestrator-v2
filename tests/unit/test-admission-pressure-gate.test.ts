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

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const SCOPE = "test-scope";
/** Host-scoped lock names do not depend on the owner they are resolved for. */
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
const queuedJobs = (directory: string) => {
  const db = new Database(path.join(directory, "queue.sqlite"), { readonly: true });
  try {
    return db
      .query<{ resources: string; state: string }, []>(
        "SELECT resources, state FROM jobs ORDER BY sequence",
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
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs: Array<{ close: () => void; cancel: () => void }> = [];
    const start = (
      env: NodeJS.ProcessEnv,
      readPressure?: () => HostPressure | undefined,
      lines: string[] = [],
      now?: () => number,
      hold: Promise<void> = gate,
    ) => {
      const admission = createTestAdmission(
        worktreeRoot(),
        { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ...env },
        (line) => lines.push(line),
        // Poll and re-read pressure quickly: these tests wait for the gate to
        // have been weighed several times, not for real PSI averages to move.
        {
          exclusiveSuite: true,
          readPressure,
          usageScope: SCOPE,
          now,
          queuePollMs: 5,
          pressureCheckMs: 10,
          hardware,
        },
      );
      runs.push(admission);
      let started = false;
      const finished = admission.run(
        { name: "suite", command: "unused", args: [], workers: 1 },
        async () => {
          started = true;
          await hold;
          return { status: 0 };
        },
      );
      return { admission, finished, started: () => started, lines };
    };
    const finish = async (...pending: Array<Promise<unknown>>) => {
      release();
      await Promise.all(pending);
      for (const run of runs) run.close();
    };
    return { directory, start, finish, release };
  }
  const enabled = { [AGGREGATE_PRESSURE_GATE_ENV]: "1", [AGGREGATE_PRESSURE_SETTLE_ENV]: "0" };

  test("default: a second complete run waits however calm the host is", async () => {
    const { directory, start, finish } = setup();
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
    await finish(first.finished, second.finished, wrongValue.finished);
  });

  test("a calm host admits a second complete run beside the first", async () => {
    const { directory, start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const lines: string[] = [];
    const second = start(enabled, () => calm, lines);
    expect(await until(second.started)).toBe(true);
    expect(
      lines.some((line) => line.startsWith("ADMITTING suite alongside another complete run")),
    ).toBe(true);
    // The two runs hold different complete-run locks, and both are running.
    const held = queuedJobs(directory);
    expect(held.map((job) => job.state)).toEqual(["running", "running"]);
    expect(new Set(held.map((job) => job.resources)).size).toBe(2);
    await finish(first.finished, second.finished);
  });

  test("with two complete runs active a third never joins, and it waits on the primary lock", async () => {
    const { directory, start, finish } = setup();
    let releaseSecond!: () => void;
    const secondHold = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const second = start(enabled, () => calm, [], undefined, secondHold);
    expect(await until(second.started)).toBe(true);
    // The host stays calm throughout: only the overflow lock keeps the third out.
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
    // Its one ticket is still queued on the primary complete-run lock: it has
    // not moved behind the second run, and holds no probe ticket.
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
      const suiteLock = resources.filter((resource) => !resource.startsWith("worktree:"));
      expect(suiteLock).toEqual(owner.resources(SCOPE_OWNER, [AGGREGATE_SUITE_RESOURCE]));
      expect(suiteLock).not.toEqual(
        owner.resources(SCOPE_OWNER, [AGGREGATE_SUITE_OVERFLOW_RESOURCE]),
      );
    } finally {
      owner.close();
    }
    // Once the second run ends, two runs are active again only if the third
    // takes its place: it does, beside the first.
    releaseSecond();
    await second.finished;
    expect(await until(third.started)).toBe(true);
    expect(third.lines.some((line) => line.startsWith("ADMITTING suite"))).toBe(true);
    await finish(first.finished, third.finished);
  });

  test("pressure above the threshold keeps the mutex until it clears", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    let sample: HostPressure = { ...calm, cpuSomeAvg10: 35 };
    const probe = watched(() => sample);
    const second = start(enabled, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    sample = { ...calm, cpuSomeAvg10: 19.9 };
    expect(await until(second.started)).toBe(true);
    await finish(first.finished, second.finished);
  });

  test("the threshold is tunable", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probe = watched(() => calm);
    const second = start({ ...enabled, [AGGREGATE_PRESSURE_MAX_ENV]: "1" }, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    second.admission.cancel();
    await finish(first.finished, second.finished);
  });

  test("a missing, failing or non-finite reading fails closed", async () => {
    const { start, finish } = setup();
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
    await finish(first.finished, ...runs.map((run) => run.finished));
  });

  test("too little free memory keeps the mutex", async () => {
    const { start, finish } = setup();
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
    await finish(first.finished, second.finished, third.finished);
  });

  test("calm must hold for the whole settle window, and one hot sample restarts it", async () => {
    const { start, finish } = setup();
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
    await finish(first.finished, second.finished);
  });

  test("a wait on another exclusive resource is not excused, however calm the host is", async () => {
    const { directory, start, finish } = setup();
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
        // Still queued on the primary complete-run lock, not the overflow lock.
        const queued = queuedJobs(directory).filter((job) => job.state === "queued");
        expect(queued, holder.label).toHaveLength(1);
        const suiteLocks = (JSON.parse(queued[0]!.resources) as string[]).filter(
          (resource) => resource !== hostResource && !resource.startsWith("worktree:"),
        );
        expect(suiteLocks, holder.label).toEqual(
          queueOn.resources(other, [AGGREGATE_SUITE_RESOURCE]),
        );
        run.admission.cancel();
        await run.finished;
        queueOn.release(hold);
      }
    } finally {
      queueOn.close();
      await finish();
    }
  });

  test("a wait on both the suite lock and another resource is not excused", async () => {
    const { directory, start, finish } = setup();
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
      // The overflow lock would not free the host resource, so there is nothing to excuse.
      expect(probe.reads()).toBe(0);
      expect(lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);
      expect(second.started()).toBe(false);
      second.admission.cancel();
      await finish(first.finished, second.finished);
    } finally {
      queueOn.close();
    }
  });

  test("without a holder there is nothing to excuse and the gate never reads pressure", async () => {
    const { start, finish } = setup();
    const probe = watched(() => calm);
    const only = start(enabled, probe.read);
    expect(await until(only.started)).toBe(true);
    await finish(only.finished);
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
    const { directory, start, finish } = setup(8, {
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
    await finish(first.finished);
  });

  test("a run the gate cannot admit still ends incomplete with exit 75 when its wait expires", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const hot = watched(() => ({ ...calm, cpuSomeAvg10: 35 }));
    const second = start({ ...enabled, ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1000" }, hot.read);
    const result = await second.finished;
    expect(result).toMatchObject({ status: 75, infrastructureError: true });
    expect(String((result as { output?: string }).output)).toContain("Host capacity wait expired");
    expect(hot.reads()).toBeGreaterThan(0);
    expect(second.started()).toBe(false);
    await finish(first.finished);
  });
});
