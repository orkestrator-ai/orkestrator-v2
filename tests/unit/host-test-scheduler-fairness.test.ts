/**
 * What the host queue does for a command that waits: it starts by itself when
 * the machine really has room, long-running commands give back what they do
 * not use, and one project or pipeline cannot hold every slot. The clock, the
 * load and the measured CPU are fakes: nothing here waits.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as childProcess from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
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
  /** One process that uses the machine's queue. */
  const open = () => {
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
    // Every poll decides here; how rarely they do is host-test-scheduler-waiting's.
    scheduler.timing.lookMs = 0;
    cleanups.push(() => scheduler.close());
    return scheduler;
  };
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const scheduler = open();
  let children = 0;
  return {
    host,
    scheduler,
    open,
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
    const { host, scheduler, open } = machine({ load, cores });
    const slots = cores ?? 16;
    const holder = scheduler.enqueue({
      owner: id("a"),
      workers: slots,
      memoryMiB: 1,
      label: "Long suite",
    });
    expect(scheduler.poll(holder).state).toBe("running");
    return { host, scheduler, slots, open };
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

  test("only the memory of its smallest size has to be free, and it reserves all of it", () => {
    const { host, scheduler } = full({ busyCores: 1, freeMemoryMiB: 18_799 });
    const request = { owner: id("b"), workers: 16, minWorkers: 4, memoryMiB: 24_000 };
    const waiting = scheduler.enqueue({ ...request, minMemoryMiB: 6_000 });
    // Fewer workers do not help this one: it needs its memory whatever it gets.
    const rigid = scheduler.enqueue({ ...request, owner: id("c") });
    host.pass(30 * MINUTE);
    expect(scheduler.poll(waiting).state).toBe("queued");
    // The 6,000 MiB, and the tenth of the machine that always stays free.
    host.load!.freeMemoryMiB = 18_800;
    expect(scheduler.poll(waiting)).toMatchObject({ state: "running", workers: 4 });
    host.pass(30 * MINUTE);
    expect(scheduler.poll(rigid)).toMatchObject({
      state: "queued",
      queueWait: { usedMemoryMiB: 24_001, neededMemoryMiB: 24_000 },
    });
  });

  test("a smallest size that needs more memory than the whole is refused", () => {
    const { scheduler } = machine();
    for (const minMemoryMiB of [0, 1.5, 11])
      expect(() =>
        scheduler.enqueue({ owner: id("a"), workers: 1, memoryMiB: 10, minMemoryMiB }),
      ).toThrow("exceeds the host budget");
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

  test("the minute between two starts holds for every process, also once the first has ended", () => {
    const { host, scheduler, open } = full({ busyCores: 2 });
    const other = open();
    const first = scheduler.enqueue({ owner: id("b"), workers: 1, memoryMiB: 1 });
    const second = other.enqueue({ owner: id("c"), workers: 1, memoryMiB: 1 });
    host.pass(10 * MINUTE);
    expect(scheduler.poll(first).state).toBe("running");
    host.pass(1_000);
    scheduler.release(first);
    expect(other.poll(second).state).toBe("queued");
    host.pass(MINUTE - 1_001);
    expect(other.poll(second).state).toBe("queued");
    host.pass(1);
    expect(other.poll(second).state).toBe("running");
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
  const long = (busy: number, busyCores = busy) => {
    const fixture = machine({ load: { busyCores } });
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

  test("they are not lent while something else keeps the machine busy or fills its memory", () => {
    const { host, scheduler, holder, minutes } = long(2, 30);
    const small = scheduler.enqueue({ owner: id("c"), workers: 12, memoryMiB: 1_024 });
    minutes(6);
    expect(scheduler.poll(holder).workers).toBe(3);
    const waiting = scheduler.poll(small);
    expect(waiting.state).toBe("queued");
    // It says what keeps it waiting: all slots count as held by who reserved them.
    expect(waiting.queueWait).toMatchObject({
      kind: "slots",
      usedWorkers: 16,
      holders: [{ name: "Long suite", workers: 16 }],
    });
    expect(waiting.queueReason).toContain("the machine is too busy to lend");
    // Neither does another command that asks now, or one that ends elsewhere.
    const late = scheduler.enqueue({ owner: id("d"), workers: 1, memoryMiB: 1 });
    expect(scheduler.poll(late).state).toBe("queued");
    scheduler.release(late);
    // Unknown load is not room either.
    host.load = undefined;
    expect(scheduler.poll(small).state).toBe("queued");
    host.load = { busyCores: 2, cores: 16, freeMemoryMiB: 13_000, totalMemoryMiB: 128_000 };
    expect(scheduler.poll(small).state).toBe("queued");
    host.load.freeMemoryMiB = 100_000;
    expect(scheduler.poll(small)).toMatchObject({ state: "running", workers: 12 });
  });

  test("commands that just started count although the load does not show them yet", () => {
    const { host, scheduler, minutes } = long(2, 10);
    const small = [1, 2].map(() => scheduler.enqueue({ owner: id("c"), workers: 4, memoryMiB: 1 }));
    const running = () => small.filter((one) => scheduler.poll(one).state === "running").length;
    minutes(5);
    // Six cores are free: enough for one of them, not for both.
    expect(running()).toBe(1);
    host.pass(MINUTE);
    expect(running()).toBe(2);
  });

  test("a person's Run starts one whatever the load", () => {
    const { scheduler, minutes, waiting } = long(2, 30);
    minutes(6);
    expect(scheduler.poll(waiting).state).toBe("queued");
    expect(scheduler.forceAdmit(waiting)).toBe(true);
  });

  test("it grows back only into slots that nobody else holds", () => {
    const { host, scheduler, holder, waiting, minutes } = long(2);
    const small = scheduler.enqueue({ owner: id("c"), workers: 12, memoryMiB: 1 });
    minutes(5);
    expect(scheduler.poll(small)).toMatchObject({ state: "running", workers: 12 });
    for (const child of host.using.keys()) host.using.set(child, 40);
    minutes(2);
    expect(scheduler.poll(holder).workers).toBe(4);
    expect(scheduler.poll(waiting).queueWait).toMatchObject({ usedWorkers: 16, totalWorkers: 16 });
    scheduler.release(small);
    minutes(1);
    expect(scheduler.poll(holder).workers).toBe(16);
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
    const { host, scheduler, holder, minutes } = long(1, 30);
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

describe("the real load", () => {
  const GIB = 1024 ** 3;
  /** The reader itself, on the files, commands and counters of a made-up machine. */
  function reader(
    platform: NodeJS.Platform,
    system: { files?: Record<string, string>; vmStat?: string; loadAverage?: number },
  ) {
    const directory = mkdtempSync(path.join(tmpdir(), "test-fairness-fixture-"));
    const files = system.files ?? {};
    const host = { at: 1_800_000_000_000, busyMs: 1_000, idleMs: 1_000, files };
    const real = createRequire(import.meta.url);
    const fakes: Record<string, unknown> = {
      "node:fs": {
        ...fs,
        readFileSync: (file: string, ...rest: [BufferEncoding]) => {
          if (file !== "/proc/meminfo" && !file.startsWith("/sys/fs/cgroup/"))
            return fs.readFileSync(file, ...rest);
          if (host.files[file] === undefined) throw new Error("ENOENT");
          return host.files[file];
        },
      },
      "node:os": {
        ...os,
        // Four processors that share the work.
        cpus: () =>
          Array.from({ length: 4 }, () => ({
            times: { user: host.busyMs, nice: 0, sys: 0, irq: 0, idle: host.idleMs },
          })),
        loadavg: () => [system.loadAverage ?? 0, 0, 0],
        totalmem: () => 16 * GIB,
        freemem: () => GIB,
      },
      "node:child_process": {
        ...childProcess,
        spawnSync: (command: string, ...rest: [string[]]) =>
          command === "vm_stat"
            ? { status: 0, stdout: system.vmStat }
            : childProcess.spawnSync(command, ...rest),
      },
    };
    const scheduler = createHostTestScheduler(
      { directory, workers: 4, memoryMiB: 64, now: () => host.at, platform },
      ((name: string) => fakes[name] ?? real(name)) as NodeJS.Require,
    );
    cleanups.push(() => {
      scheduler.close();
      rmSync(directory, { recursive: true, force: true });
    });
    /** Ten seconds in which each processor worked for a quarter of the time. */
    const work = () => {
      host.at += 10_000;
      host.busyMs += 2_500;
      host.idleMs += 7_500;
    };
    return { host, scheduler, work };
  }
  const meminfo = "MemTotal:       16777216 kB\nMemFree:  1000 kB\nMemAvailable:    8388608 kB\n";

  test("is measured between two looks, and unknown before, too soon and after a long pause", () => {
    const { host, scheduler, work } = reader("linux", {
      files: { "/proc/meminfo": meminfo, "/sys/fs/cgroup/cpu.max": "max 100000\n" },
    });
    expect(scheduler.hostLoad()).toBeUndefined();
    host.at += 4_999;
    expect(scheduler.hostLoad()).toBeUndefined();
    host.at -= 4_999;
    work();
    expect(scheduler.hostLoad()).toEqual({
      busyCores: 1,
      cores: 4,
      freeMemoryMiB: 8_192,
      totalMemoryMiB: 16_384,
    });
    work();
    host.at += 60_000;
    expect(scheduler.hostLoad()).toBeUndefined();
  });

  test("counts what waits for a processor", () => {
    const { scheduler, work } = reader("linux", {
      files: { "/proc/meminfo": meminfo },
      loadAverage: 7,
    });
    scheduler.hostLoad();
    work();
    expect(scheduler.hostLoad()).toMatchObject({ busyCores: 7, cores: 4 });
  });

  test("is a container's own when its limits are tighter", () => {
    const { host, scheduler, work } = reader("linux", {
      files: {
        "/proc/meminfo": meminfo,
        "/sys/fs/cgroup/cpu.max": "200000 100000\n",
        "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\nuser_usec 900000\n",
        "/sys/fs/cgroup/memory.max": `${4 * GIB}\n`,
        "/sys/fs/cgroup/memory.current": `${3 * GIB}\n`,
        // The page cache is given back when a program asks for memory.
        "/sys/fs/cgroup/memory.stat": `anon 1\ninactive_file ${GIB}\n`,
      },
    });
    scheduler.hostLoad();
    work();
    // Fifteen seconds of work in ten.
    host.files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 16000000\nuser_usec 1\n";
    expect(scheduler.hostLoad()).toEqual({
      busyCores: 1.5,
      cores: 2,
      freeMemoryMiB: 2_048,
      totalMemoryMiB: 4_096,
    });
  });

  test("counts memory macOS gives back when asked as free", () => {
    const { scheduler, work } = reader("darwin", {
      vmStat: [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages free:                               64000.",
        "Pages active:                            900000.",
        "Pages inactive:                          128000.",
        "Pages speculative:                        32000.",
        "Pages wired down:                        300000.",
        // A part of the inactive ones, so they are counted already.
        "Pages purgeable:                          32000.",
      ].join("\n"),
    });
    scheduler.hostLoad();
    work();
    expect(scheduler.hostLoad()).toEqual({
      busyCores: 1,
      cores: 4,
      // 224,000 pages of 16 KiB.
      freeMemoryMiB: 3_500,
      totalMemoryMiB: 16_384,
    });
  });

  test("counts the copies of files macOS keeps, also those in use", () => {
    const { scheduler, work } = reader("darwin", {
      vmStat: [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages free:                               64000.",
        "Pages active:                            700000.",
        "Pages inactive:                           20000.",
        "Pages speculative:                        12000.",
        // Some of them are inactive too, so these are not added to those.
        "File-backed pages:                       256000.",
      ].join("\n"),
    });
    scheduler.hostLoad();
    work();
    // 320,000 pages of 16 KiB.
    expect(scheduler.hostLoad()).toMatchObject({ freeMemoryMiB: 5_000 });
  });

  test("can be read on this machine", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "test-fairness-fixture-"));
    let at = 1_800_000_000_000;
    const scheduler = createHostTestScheduler({
      directory,
      workers: 1,
      memoryMiB: 1,
      now: () => (at += 5_000),
    });
    cleanups.push(() => {
      scheduler.close();
      rmSync(directory, { recursive: true, force: true });
    });
    // The processors' own counters have to move between two looks.
    let load = scheduler.hostLoad();
    for (let look = 0; !load && look < 100; look++) {
      await Bun.sleep(20);
      load = scheduler.hostLoad();
    }
    expect(load!.cores).toBeGreaterThan(0);
    expect(load!.busyCores).toBeGreaterThanOrEqual(0);
    expect(load!.totalMemoryMiB).toBeGreaterThan(256);
    expect(load!.freeMemoryMiB).toBeGreaterThan(0);
    expect(load!.freeMemoryMiB).toBeLessThanOrEqual(load!.totalMemoryMiB);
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
  }).toEqual({ firstStart: 5, lastEnd: 25, most: 4 });
  // The long ones ran on throughout.
  for (const one of long) expect(scheduler.poll(one).state).toBe("running");
  for (const finish of finishLong) finish();
});
