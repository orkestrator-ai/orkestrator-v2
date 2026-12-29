/**
 * What the host queue does for a command that waits: it starts by itself when
 * the machine really has room, long-running commands give back what they do
 * not use, and one project or pipeline cannot hold every slot. The clock, the
 * load and the measured CPU are fakes: nothing here waits.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  createHostTestScheduler,
  type HostTestLoad,
} from "../../packages/protocol/src/node/host-test-scheduler";

const MINUTE = 60_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A 16-core machine by default, with a scheduler per process that uses it. */
function machine(options: { cores?: number; load?: Partial<HostTestLoad> } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "test-fairness-fixture-"));
  const cores = options.cores ?? 16;
  const host = {
    at: 1_800_000_000_000,
    load: {
      busyCores: 0,
      cores,
      freeMemoryMiB: 100_000,
      totalMemoryMiB: 128_000,
      ...options.load,
    } as HostTestLoad | undefined,
    /** Cores each running command's process tree uses, by its child's pid. */
    using: new Map<number, number>(),
    cpu: new Map<number, number>(),
    pass(ms: number) {
      host.at += ms;
      for (const [child, busy] of host.using)
        host.cpu.set(child, (host.cpu.get(child) ?? 0) + busy * ms);
    },
  };
  const scheduler = createHostTestScheduler({
    directory,
    workers: cores,
    memoryMiB: 60_000,
    hardware: { cores, memoryMiB: 128_000 },
    now: () => host.at,
    readLoad: () => host.load,
    readTreeCpu: (children) =>
      new Map(
        children.flatMap((child) => (host.cpu.has(child) ? [[child, host.cpu.get(child)!]] : [])),
      ),
  });
  cleanups.push(() => {
    scheduler.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let children = 0;
  return {
    host,
    scheduler,
    /** A running command, with a process tree that uses `cores`. */
    run(id: string, busy: number) {
      const child = fakePid(++children);
      expect(scheduler.poll(id).state).toBe("running");
      scheduler.registerChild(id, child);
      host.using.set(child, busy);
      host.cpu.set(child, 0);
      return () => {
        host.using.delete(child);
        host.cpu.delete(child);
        scheduler.release(id);
      };
    },
  };
}
const id = (letter: string) => letter.repeat(64);

describe("starting by itself", () => {
  const full = (load: Partial<HostTestLoad>, cores?: number) => {
    const { host, scheduler } = machine({ load, cores });
    const slots = cores ?? 16;
    const holder = scheduler.enqueue({
      owner: id("a"),
      workers: slots,
      memoryMiB: 1,
      label: "Long suite",
    });
    expect(scheduler.poll(holder).state).toBe("running");
    return { host, scheduler, slots };
  };

  test("a command that waited ten minutes starts at its smallest size when the machine has room", () => {
    const { host, scheduler } = full({ busyCores: 3 });
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 8, minWorkers: 2, memoryMiB: 1 });
    host.pass(10 * MINUTE - 1);
    expect(scheduler.poll(waiting)).toMatchObject({
      state: "queued",
      queueWait: { kind: "slots", startsItselfAt: host.at + 1 },
    });
    host.pass(1);
    expect(scheduler.poll(waiting)).toMatchObject({ state: "running", workers: 2 });
  });

  test("an overloaded machine is never forced to start one", () => {
    const { host, scheduler } = full({ busyCores: 21 });
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 4, minWorkers: 1, memoryMiB: 1 });
    host.pass(60 * MINUTE);
    expect(scheduler.poll(waiting)).toMatchObject({
      state: "queued",
      queueWait: { startsWhenRoom: true },
    });
    // Unknown load is not room either.
    host.load = undefined;
    expect(scheduler.poll(waiting).state).toBe("queued");
  });

  test("a machine without free memory is never forced, however idle its processors are", () => {
    const { host, scheduler } = full({ busyCores: 1, freeMemoryMiB: 13_000 });
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 1, memoryMiB: 1_024 });
    host.pass(30 * MINUTE);
    expect(scheduler.poll(waiting).state).toBe("queued");
    host.load!.freeMemoryMiB = 14_000;
    expect(scheduler.poll(waiting).state).toBe("running");
  });

  test("a few start at a time, a minute apart", () => {
    const { host, scheduler } = full({ busyCores: 2 });
    const waiting = Array.from({ length: 6 }, () =>
      scheduler.enqueue({ owner: id("b"), workers: 1, memoryMiB: 1 }),
    );
    const running = () => waiting.filter((one) => scheduler.poll(one).state === "running").length;
    host.pass(10 * MINUTE);
    expect(running()).toBe(1);
    host.pass(MINUTE - 1);
    expect(running()).toBe(1);
    host.pass(1);
    expect(running()).toBe(2);
    for (let minute = 0; minute < 10; minute++) {
      host.pass(MINUTE);
      running();
    }
    // A quarter of the sixteen cores.
    expect(running()).toBe(4);
  });

  test("a single-core machine starts one when it is idle", () => {
    const { host, scheduler } = full({ busyCores: 0.1 }, 1);
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 1, memoryMiB: 1 });
    host.pass(10 * MINUTE);
    expect(scheduler.poll(waiting).state).toBe("running");
  });

  test("a resource another command holds is waited for, not bypassed", () => {
    const { host, scheduler } = machine();
    const resources = scheduler.resources(id("a"), ["host:simulator"]);
    const holder = scheduler.enqueue({
      owner: id("a"),
      workers: 1,
      memoryMiB: 1,
      resources,
      label: "Phone tests",
    });
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 1, memoryMiB: 1, resources });
    host.pass(60 * MINUTE);
    const status = scheduler.poll(waiting);
    expect(status.state).toBe("queued");
    expect(status.queueWait).toMatchObject({
      kind: "resource",
      holders: [{ name: "Phone tests" }],
    });
    expect(status.queueWait).not.toHaveProperty("startsWhenRoom");
    scheduler.release(holder);
    expect(scheduler.poll(waiting).state).toBe("running");
  });
});

describe("a reservation follows the real use", () => {
  const long = (busy: number) => {
    const fixture = machine({ load: { busyCores: 30 } });
    const { scheduler } = fixture;
    const holder = scheduler.enqueue({
      owner: id("a"),
      workers: 16,
      memoryMiB: 1,
      label: "Long suite",
    });
    fixture.run(holder, busy);
    const waiting = scheduler.enqueue({ owner: id("b"), workers: 16, memoryMiB: 1 });
    const minutes = (count: number) => {
      for (let minute = 0; minute < count; minute++) {
        fixture.host.pass(MINUTE);
        scheduler.poll(waiting);
      }
    };
    return { ...fixture, holder, waiting, minutes };
  };

  test("slots a long command does not use go to the ones waiting", () => {
    const { scheduler, holder, minutes } = long(2);
    const small = scheduler.enqueue({ owner: id("c"), workers: 12, memoryMiB: 1 });
    minutes(4);
    expect(scheduler.poll(small).state).toBe("queued");
    minutes(1);
    // Two cores and a quarter to spare.
    expect(scheduler.poll(holder).workers).toBe(3);
    expect(scheduler.poll(small)).toMatchObject({ state: "running", workers: 12 });
  });

  test("it grows back to its grant when the command becomes busy, and never beyond", () => {
    const { host, scheduler, holder, minutes } = long(1);
    minutes(6);
    expect(scheduler.poll(holder).workers).toBe(2);
    for (const child of host.using.keys()) host.using.set(child, 40);
    minutes(1);
    expect(scheduler.poll(holder).workers).toBe(16);
  });

  test("a command that cannot be measured keeps its reservation", () => {
    const { host, scheduler, holder, minutes } = long(1);
    host.cpu.clear();
    host.using.clear();
    minutes(20);
    expect(scheduler.poll(holder).workers).toBe(16);
  });

  test("the real reader measures a running process and what it started", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "test-fairness-fixture-"));
    const scheduler = createHostTestScheduler({ directory, workers: 1, memoryMiB: 1 });
    // The grandchild does the work; its parent only waits for it.
    const child: ChildProcess = spawn(
      "bash",
      ["-c", "(for ((i=0;i<200000;i++)); do :; done; echo done; sleep 60) & wait"],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    cleanups.push(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
      scheduler.close();
      rmSync(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    expect(scheduler.treeCpuMs(child.pid!)).toBeGreaterThan(20);
    expect(scheduler.treeCpuMs(fakePid(1))).toBeUndefined();
  });
});

describe("a fair share", () => {
  test("a project that holds every slot does not take the next one from a project below its share", () => {
    const { host, scheduler } = machine({ load: { busyCores: 30 } });
    const mine = { owner: id("a"), project: id("1"), workers: 4, memoryMiB: 1 };
    const running = Array.from({ length: 4 }, () => scheduler.enqueue(mine));
    const more = Array.from({ length: 4 }, () => scheduler.enqueue({ ...mine, owner: id("b") }));
    // Needs more than one finished command gives back.
    const other = scheduler.enqueue({ owner: id("c"), project: id("2"), workers: 8, memoryMiB: 1 });
    host.pass(2 * MINUTE);
    scheduler.release(running[0]!);
    expect(more.map((one) => scheduler.poll(one).state)).not.toContain("running");
    scheduler.release(running[1]!);
    expect(scheduler.poll(other)).toMatchObject({ state: "running", workers: 8 });
    // At its share: the rest goes back to whoever waits.
    scheduler.release(running[2]!);
    expect(more.filter((one) => scheduler.poll(one).state === "running")).toHaveLength(1);
  });

  test("two pipelines of one project share it, and one project's pipelines count as one party", () => {
    const { host, scheduler } = machine({ load: { busyCores: 30 } });
    const enqueue = (owner: string, project: string) =>
      scheduler.enqueue({
        owner: id(owner),
        project: id(project),
        workers: 8,
        minWorkers: 1,
        memoryMiB: 1,
      });
    const holder = enqueue("a", "1");
    const second = enqueue("a", "1");
    const sibling = enqueue("b", "1");
    const other = enqueue("c", "2");
    expect(scheduler.poll(second).state).toBe("running");
    host.pass(2 * MINUTE);
    scheduler.release(holder);
    // The other project first, up to its half; the sibling pipeline next.
    expect(scheduler.poll(other)).toMatchObject({ state: "running", workers: 8 });
    expect(scheduler.poll(sibling).state).toBe("queued");
    scheduler.release(second);
    expect(scheduler.poll(sibling)).toMatchObject({ state: "running", workers: 8 });
  });

  test("a pipeline with nothing running gets one command after ten minutes on a full machine", () => {
    const { host, scheduler } = machine({ load: { busyCores: 16 } });
    const holder = scheduler.enqueue({ owner: id("a"), workers: 16, memoryMiB: 1 });
    const mine = scheduler.enqueue({ owner: id("a"), workers: 4, minWorkers: 1, memoryMiB: 1 });
    const other = [1, 2].map(() =>
      scheduler.enqueue({ owner: id("b"), workers: 4, minWorkers: 1, memoryMiB: 1 }),
    );
    expect(scheduler.poll(holder).state).toBe("running");
    host.pass(10 * MINUTE);
    expect(scheduler.poll(other[0]!)).toMatchObject({ state: "running", workers: 1 });
    host.pass(30 * MINUTE);
    // Now both have something running, and the machine has no room for more.
    expect(scheduler.poll(other[1]!).state).toBe("queued");
    expect(scheduler.poll(mine).state).toBe("queued");
  });

  test("an uncontested machine is used in full", () => {
    const { host, scheduler } = machine();
    const jobs = Array.from({ length: 4 }, () =>
      scheduler.enqueue({ owner: id("a"), project: id("1"), workers: 4, memoryMiB: 1 }),
    );
    host.pass(60 * MINUTE);
    expect(jobs.every((one) => scheduler.poll(one).state === "running")).toBe(true);
  });
});

test("a waiting command knows who holds the slots, how many and since when", () => {
  const { host, scheduler } = machine();
  const since = host.at;
  const hold = (owner: string, workers: number, label?: string) =>
    scheduler.enqueue({ owner: id(owner), workers, memoryMiB: 100, ...(label ? { label } : {}) });
  hold("a", 5, "Checkout\nredesign\u0007 ");
  host.pass(MINUTE);
  hold("a", 5, "Checkout redesign");
  hold("b", 6);
  const status = scheduler.poll(hold("c", 2));
  expect(status.queueWait).toEqual({
    kind: "slots",
    usedWorkers: 16,
    totalWorkers: 16,
    neededWorkers: 2,
    usedMemoryMiB: 300,
    totalMemoryMiB: 60_000,
    neededMemoryMiB: 100,
    holders: [
      { name: "Checkout redesign", workers: 10, commands: 2, since },
      {
        name: `Another test run (worktree ${"b".repeat(12)})`,
        workers: 6,
        commands: 1,
        since: since + MINUTE,
      },
    ],
    startsItselfAt: host.at + 10 * MINUTE,
  });
});

/**
 * The case this was built for: two long commands reserve all sixteen slots and
 * use three cores, while another pipeline has twelve short commands to run.
 * Before, each of them gave up after thirty minutes, twice, and all twelve
 * became gaps.
 */
test("twelve commands run while two long ones hold sixteen slots", () => {
  const { host, scheduler, run } = machine();
  const long = [0, 1].map(() =>
    scheduler.enqueue({
      owner: id("a"),
      project: id("1"),
      workers: 8,
      minWorkers: 2,
      memoryMiB: 8_192,
      label: "Long build",
    }),
  );
  const finishLong = long.map((one) => run(one, 1.5));
  const short = Array.from({ length: 12 }, () => ({
    ticket: undefined as string | undefined,
    finish: undefined as (() => void) | undefined,
    started: undefined as number | undefined,
    ended: undefined as number | undefined,
  }));
  const begin = host.at;
  let most = 0;
  // Four at a time, as one run of the worker does, each taking five minutes.
  for (let minute = 0; minute < 120 && short.some((one) => !one.ended); minute++) {
    for (const one of short) {
      if (one.started !== undefined && !one.ended && host.at - one.started >= 5 * MINUTE) {
        one.finish!();
        one.ended = host.at;
      }
      const open = short.filter((other) => other.ticket && !other.ended).length;
      if (!one.ticket && open < 4)
        one.ticket = scheduler.enqueue({
          owner: id("b"),
          project: id("2"),
          workers: 4,
          minWorkers: 1,
          memoryMiB: 4_096,
        });
      if (
        one.ticket &&
        one.started === undefined &&
        scheduler.poll(one.ticket).state === "running"
      ) {
        one.started = host.at;
        one.finish = run(one.ticket, 1);
      }
    }
    most = Math.max(most, short.filter((one) => one.finish && !one.ended).length);
    host.load!.busyCores = [...host.using.values()].reduce((sum, cores) => sum + cores, 0);
    host.pass(MINUTE);
  }
  const at = (time: number | undefined) => (time! - begin) / MINUTE;
  expect(short.every((one) => one.ended)).toBe(true);
  expect({
    firstStart: at(short[0]!.started),
    lastEnd: at(Math.max(...short.map((one) => one.ended!))),
    most,
  }).toEqual({ firstStart: 5, lastEnd: 25, most: 3 });
  // The long ones ran on throughout.
  for (const one of long) expect(scheduler.poll(one).state).toBe("running");
  for (const finish of finishLong) finish();
});
