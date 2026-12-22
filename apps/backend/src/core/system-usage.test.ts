import { registrarFrom } from "./commands/registry-contracts.js";
import { describe, expect, mock, test } from "bun:test";
import type { CpuInfo } from "node:os";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { CommandContext, CommandHandler } from "./commands/context.js";
import { MachineLoadSampler } from "./machine-load.js";
import { flushMicrotasks } from "./recurring/test-support.js";
import { APP_VERSION } from "./constants.js";
import { registerSystemCommands } from "./commands/registry-system.js";
import { createCommandRegistry } from "./commands/registry.js";
import {
  cpuPercent,
  cpuTimes,
  createBoundedRead,
  createCachedRamReader,
  createSystemUsageReader,
  darwinRamPercentFromVmStat,
  GPU_AVAILABLE_CACHE_MS,
  parseDarwinGpuPercent,
  parseDarwinVmStat,
  parsePercentLines,
  RAM_AVAILABLE_CACHE_MS,
  RAM_UNAVAILABLE_CACHE_MS,
  readDarwinGpuPercent,
  readDarwinRamPercent,
  readDiskPercent,
  readGpuPercent,
  readLinuxGpuPercent,
  readRamPercent,
} from "./system-usage.js";

function cpu(idle: number, user: number): CpuInfo {
  return {
    model: "test",
    speed: 1,
    times: { idle, user, nice: 0, sys: 0, irq: 0 },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("system usage", () => {
  test("registers the renderer snapshot command", () => {
    expect(createCommandRegistry().has("get_system_usage")).toBe(true);
  });

  test("reports the sanitized running app version", () => {
    const commands = new Map<string, CommandHandler>();
    registerSystemCommands(registrarFrom((name, handler) => commands.set(name, handler)));
    expect(createCommandRegistry().has("get_app_version")).toBe(true);
    expect(commands.get("get_app_version")!({}, {} as CommandContext)).toBe(APP_VERSION);
    // A defined command drops unknown keys (plan item 7009) rather than refusing them.
    expect(commands.get("get_app_version")!({ extra: true }, {} as CommandContext)).toBe(
      APP_VERSION,
    );
  });

  test("passes the backend data directory to the registered reader", async () => {
    const commands = new Map<string, CommandHandler>();
    const read = mock(async () => ({
      cpuPercent: 1,
      ramPercent: 2,
      gpuPercent: null,
      diskPercent: 3,
      sampledAt: "2026-09-03T12:00:00.000Z",
    }));
    registerSystemCommands(
      registrarFrom((name, handler) => commands.set(name, handler)),
      read,
    );

    await commands.get("get_system_usage")!({}, {
      storage: { getDataDir: () => "/authoritative/data" },
    } as unknown as CommandContext);

    expect(read).toHaveBeenCalledWith("/authoritative/data");
  });

  test("calculates CPU use and rejects invalid counter intervals", () => {
    const previous = cpuTimes([cpu(100, 100), cpu(100, 100)]);
    const current = cpuTimes([cpu(120, 180), cpu(120, 180)]);
    expect(cpuPercent(previous, current)).toBe(80);
    expect(cpuPercent(previous, previous)).toBe(0);
    expect(cpuPercent(previous, { idle: 190, total: 410 })).toBe(0);
    expect(cpuPercent(previous, { idle: 210, total: 390 })).toBe(0);
  });

  test("parses only non-empty finite percentage lines", () => {
    expect(parsePercentLines("45\n")).toEqual([45]);
    expect(parsePercentLines("45\n85\n")).toEqual([45, 85]);
    expect(parsePercentLines(" \nN/A\n12.5\nInfinity\n")).toEqual([12.5]);
  });

  test("calculates disk use and handles unusable filesystems", async () => {
    const statfs = mock(async (_path: string) => ({ blocks: 1_000, bavail: 375 }));
    expect(await readDiskPercent("/data", statfs)).toBe(62.5);
    expect(statfs).toHaveBeenCalledWith("/data");
    expect(await readDiskPercent("/data", async () => ({ blocks: 0, bavail: 0 }))).toBeNull();
    expect(
      await readDiskPercent("/missing", async () => {
        throw new Error("unreadable");
      }),
    ).toBeNull();
  });

  test("reads Linux GPU percentages while excluding empty and failed cards", async () => {
    const readFile = mock(async (path: string) => {
      if (path.includes("card0")) return "40\n";
      if (path.includes("card1")) return "";
      throw new Error("suspended");
    });
    expect(
      await readLinuxGpuPercent({
        platform: "linux",
        listCards: async () => ["card0", "card1", "card2"],
        readFile,
      }),
    ).toBe(40);
    expect(
      await readLinuxGpuPercent({
        platform: "darwin",
        listCards: async () => {
          throw new Error("must not run");
        },
      }),
    ).toBeNull();
    expect(
      await readLinuxGpuPercent({
        platform: "linux",
        listCards: async () => {
          throw new Error("missing sysfs");
        },
      }),
    ).toBeNull();
  });

  test("reads Darwin GPU percentages from IOAccelerator performance statistics", async () => {
    expect(
      parseDarwinGpuPercent(
        `"PerformanceStatistics" = {"Device Utilization %"=0,"Renderer Utilization %"=24,"Tiler Utilization %"=14}`,
      ),
    ).toBe(24);
    expect(
      parseDarwinGpuPercent(
        `"PerformanceStatistics" = {"Device Utilization %" = 40}\n"PerformanceStatistics" = {"Renderer Utilization %" = 80}`,
      ),
    ).toBe(60);
    expect(
      parseDarwinGpuPercent(
        `"PerformanceStatistics" = {"Device Utilization %"=0,"Tiler Utilization %"=0}`,
      ),
    ).toBe(0);
    expect(
      parseDarwinGpuPercent(`"PerformanceStatistics" = {"Alloc system memory"=12}`),
    ).toBeNull();

    const execute = mock(async () => ({
      stdout: `"PerformanceStatistics" = {"Device Utilization %"=18,"Renderer Utilization %"=12}`,
    }));
    expect(
      await readDarwinGpuPercent({
        platform: "darwin",
        sampleCount: 1,
        runCommand: execute,
      }),
    ).toBe(18);
    expect(execute).toHaveBeenCalledWith(
      "ioreg",
      ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"],
      { timeoutMs: 1_500 },
    );
    expect(
      await readDarwinGpuPercent({
        platform: "linux",
        runCommand: async () => {
          throw new Error("must not run");
        },
      }),
    ).toBeNull();
    expect(
      await readDarwinGpuPercent({
        platform: "darwin",
        sampleCount: 2,
        delay: async () => {},
        runCommand: async () => {
          throw new Error("ioreg missing");
        },
      }),
    ).toBeNull();
  });

  test("keeps the peak Darwin GPU sample so idle snapshots do not hide activity", async () => {
    const outputs = [
      `"PerformanceStatistics" = {"Device Utilization %"=0,"Renderer Utilization %"=0}`,
      `"PerformanceStatistics" = {"Device Utilization %"=0,"Renderer Utilization %"=26}`,
      `"PerformanceStatistics" = {"Device Utilization %"=0,"Tiler Utilization %"=0}`,
    ];
    const execute = mock(async () => ({ stdout: outputs.shift() ?? outputs[0]! }));
    const delays: number[] = [];
    expect(
      await readDarwinGpuPercent({
        platform: "darwin",
        sampleCount: 3,
        delay: async (milliseconds) => {
          delays.push(milliseconds);
        },
        runCommand: execute,
      }),
    ).toBe(26);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([80, 80]);
  });

  test("samples Darwin GPU twice by default so title-bar polls stay cheap", async () => {
    const execute = mock(async () => ({
      stdout: `"PerformanceStatistics" = {"Device Utilization %"=18}`,
    }));
    expect(
      await readDarwinGpuPercent({
        platform: "darwin",
        delay: async () => {},
        runCommand: execute,
      }),
    ).toBe(18);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  test("uses sysfs before nvidia-smi and parses multi-GPU output", async () => {
    const execute = mock(async () => ({ stdout: "45\n85\n" }));
    expect(await readGpuPercent({ linuxGpuPercent: async () => 31, runCommand: execute })).toBe(31);
    expect(execute).not.toHaveBeenCalled();

    expect(
      await readGpuPercent({
        linuxGpuPercent: async () => null,
        darwinGpuPercent: async () => null,
        runCommand: execute,
      }),
    ).toBe(65);
    expect(execute).toHaveBeenCalledWith(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
      { timeoutMs: 1_500 },
    );
  });

  test("uses ioreg after sysfs and treats an idle Darwin reading as authoritative", async () => {
    const execute = mock(async () => ({ stdout: "45\n85\n" }));
    expect(
      await readGpuPercent({
        linuxGpuPercent: async () => null,
        darwinGpuPercent: async () => 22,
        runCommand: execute,
      }),
    ).toBe(22);
    expect(
      await readGpuPercent({
        linuxGpuPercent: async () => null,
        darwinGpuPercent: async () => 0,
        runCommand: execute,
      }),
    ).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  test("returns null when nvidia-smi fails or produces no usable values", async () => {
    expect(
      await readGpuPercent({
        linuxGpuPercent: async () => null,
        darwinGpuPercent: async () => null,
        runCommand: async () => ({ stdout: "\nN/A\n" }),
      }),
    ).toBeNull();
    expect(
      await readGpuPercent({
        linuxGpuPercent: async () => null,
        darwinGpuPercent: async () => null,
        runCommand: async () => {
          throw new Error("timed out");
        },
      }),
    ).toBeNull();
  });

  test("takes a fresh bounded CPU sample after startup and long inactivity", async () => {
    let clock = 0;
    const snapshots = [
      [cpu(0, 0)],
      [cpu(100, 100)],
      [cpu(120, 180)],
      [cpu(10_000, 10_000)],
      [cpu(10_020, 10_080)],
    ];
    const read = createSystemUsageReader({
      platform: "linux",
      cpus: () => snapshots.shift() ?? [cpu(10_020, 10_080)],
      totalMemory: () => 1_000,
      freeMemory: () => 250,
      diskPercent: async () => 62.5,
      gpuPercent: async () => 44,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    expect((await read("/data")).cpuPercent).toBe(80);
    clock += 60_000;
    expect((await read("/data")).cpuPercent).toBe(80);
  });

  describe("CPU over the idle 30-second cadence", () => {
    /** A one-CPU host whose counters advance with the clock, busy only when told to be. */
    function idleHost() {
      const host = { clock: 0, idle: 0, busy: 0, freshBaselines: 0 };
      const pass = (milliseconds: number, busy = false) => {
        host.clock += milliseconds;
        host[busy ? "busy" : "idle"] += milliseconds;
      };
      const read = createSystemUsageReader({
        platform: "linux",
        cpus: () => [cpu(host.idle, host.busy)],
        totalMemory: () => 1_000,
        freeMemory: () => 500,
        diskPercent: async () => 20,
        gpuPercent: async () => null,
        now: () => host.clock,
        delay: async (milliseconds) => {
          host.freshBaselines += 1;
          pass(milliseconds);
        },
      });
      return { host, pass, read };
    }

    test("a burst between two idle reads is averaged in, not missed", async () => {
      const { host, pass, read } = idleHost();
      expect((await read("/data")).cpuPercent).toBe(0);
      pass(10_000);
      pass(3_000, true);
      pass(17_000);
      expect((await read("/data")).cpuPercent).toBe(10);
      // A read that arrives late still covers the whole time since the last one.
      pass(4_000, true);
      pass(36_000);
      expect((await read("/data")).cpuPercent).toBe(10);
      expect(host.freshBaselines).toBe(1);
    });

    test("a second client reading just after the first gets the same average", async () => {
      const { pass, read } = idleHost();
      await read("/data");
      pass(3_000, true);
      pass(27_000);
      expect((await read("/data")).cpuPercent).toBe(10);
      pass(150);
      expect((await read("/data")).cpuPercent).toBe(10);
      // Reusing the figure must not discard the time it did not cover.
      pass(3_000, true);
      pass(26_850);
      expect((await read("/data")).cpuPercent).toBe(10);
    });

    test("two idle clients polling 3 seconds apart both report a burst between polls", async () => {
      const { host, pass, read } = idleHost();
      const percent = async () => (await read("/data")).cpuPercent;
      await percent(); // client A
      pass(3_000);
      expect(await percent()).toBe(0); // client B
      pass(27_000);
      expect(await percent()).toBe(0); // A
      pass(3_000);
      expect(await percent()).toBe(0); // B
      pass(7_000);
      pass(3_000, true);
      pass(17_000);
      expect(await percent()).toBe(10); // A: 3 s of its last 30 s
      pass(3_000);
      // B's window reaches back past A's reading 3 s ago, to at least its own last one.
      expect(await percent()).toBe(9.1); // 3 s of its last 33 s
      pass(27_000);
      expect(await percent()).toBeLessThan(10); // A
      pass(3_000);
      expect(await percent()).toBe(0); // B: the burst has left the window
      expect(host.freshBaselines).toBe(1);
    });

    test("an open popover polling every 3 seconds hides no burst from an idle client", async () => {
      const { host, pass, read } = idleHost();
      const percent = async () => (await read("/data")).cpuPercent;
      await percent();
      for (let poll = 0; poll < 20; poll += 1) {
        pass(3_000);
        expect(await percent()).toBe(0);
      }
      // The idle client read at this moment; the burst starts right after it.
      pass(3_000, true);
      expect(await percent()).toBeGreaterThan(0);
      for (let poll = 0; poll < 9; poll += 1) {
        pass(3_000);
        await percent();
      }
      // Its next poll, slightly late, 3 s after the popover's.
      pass(2_500);
      expect(await percent()).toBeGreaterThan(5);
      // The window is bounded: the burst does not linger once it is out of it.
      for (let poll = 0; poll < 5; poll += 1) {
        pass(3_000);
        await percent();
      }
      expect(await percent()).toBe(0);
      expect(host.freshBaselines).toBe(1);
    });

    test("a changing workload moves the figure on every 3-second poll", async () => {
      const { pass, read } = idleHost();
      const percent = async () => (await read("/data")).cpuPercent;
      await percent();
      pass(3_000, true);
      expect(await percent()).toBe(100);
      pass(3_000);
      expect(await percent()).toBe(50);
      pass(3_000, true);
      expect(await percent()).toBe(66.7);
      pass(3_000);
      expect(await percent()).toBe(50);
    });

    test("a figure is reused for under 2 seconds and averaged again from 2 seconds", async () => {
      const { pass, read } = idleHost();
      const percent = async () => (await read("/data")).cpuPercent;
      expect(await percent()).toBe(0);
      pass(1_999, true);
      expect(await percent()).toBe(0);
      pass(1, true);
      expect(await percent()).toBe(100);
    });
  });

  test("coalesces overlapping reads instead of consuming a near-zero CPU interval", async () => {
    let clock = 0;
    const sampleDelay = deferred<void>();
    const cpus = mock()
      .mockReturnValueOnce([cpu(0, 0)])
      .mockReturnValueOnce([cpu(100, 100)])
      .mockReturnValue([cpu(120, 180)]);
    const read = createSystemUsageReader({
      platform: "linux",
      cpus,
      totalMemory: () => 1_000,
      freeMemory: () => 500,
      diskPercent: async () => 20,
      gpuPercent: async () => 30,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
        await sampleDelay.promise;
      },
    });

    const first = read("/data");
    const second = read("/data");
    expect(first).toBe(second);
    sampleDelay.resolve();
    expect((await first).cpuPercent).toBe(80);
    expect((await second).cpuPercent).toBe(80);
    expect(cpus).toHaveBeenCalledTimes(3);
  });

  test("a stalled disk costs only its figure, holds one call and recovers when it answers", async () => {
    let clock = 0;
    const stalled = deferred<number | null>();
    const diskPercent = mock((_path: string) => stalled.promise);
    const read = createSystemUsageReader({
      platform: "linux",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 1_000,
      freeMemory: () => 250,
      diskPercent,
      gpuPercent: async () => 30,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
      sourceTimeoutMs: 5,
    });

    expect(await read("/data")).toMatchObject({
      ramPercent: 75,
      gpuPercent: 30,
      diskPercent: null,
    });
    clock += 5_000;
    expect((await read("/data")).diskPercent).toBeNull();
    // The hung call is still running, so polling must not add another.
    expect(diskPercent).toHaveBeenCalledTimes(1);

    stalled.resolve(40);
    await stalled.promise;
    await flushMicrotasks();
    diskPercent.mockImplementation(async () => 41);
    clock += 5_000;
    expect((await read("/data")).diskPercent).toBe(41);
    expect(diskPercent).toHaveBeenCalledTimes(2);
  });

  test("a stalled disk does not hold up another path's reading", async () => {
    const read = createBoundedRead<string, number | null>(
      "disk",
      (path) => (path === "/stalled" ? new Promise(() => {}) : Promise.resolve(7)),
      null,
      5,
    );
    expect(await Promise.all([read("/stalled"), read("/data")])).toEqual([null, 7]);
  });

  test("a bounded read passes on a failure, including one after its timeout", async () => {
    const failing = createBoundedRead(
      "disk",
      async () => {
        throw new Error("no disk");
      },
      null,
      5,
    );
    await expect(failing(undefined)).rejects.toThrow("no disk");

    // A late rejection must stay handled: unhandled ones end the backend.
    let reject!: (error: Error) => void;
    const late = createBoundedRead(
      "disk",
      () =>
        new Promise<number | null>((_resolve, next) => {
          reject = next;
        }),
      null,
      5,
    );
    expect(await late(undefined)).toBeNull();
    reject(new Error("late"));
    await flushMicrotasks();
  });

  test("reports a stall once and recovery only when the last stalled key answers", async () => {
    const capture = captureLogs();
    try {
      const stalled = deferred<number | null>();
      const read = createBoundedRead<string, number | null>(
        "disk",
        (path) => (path === "/stalled" ? stalled.promise : Promise.resolve(7)),
        null,
        5,
      );
      const events = () => capture.records().map((record) => record.event);

      expect(await read("/stalled")).toBeNull();
      expect(await read("/stalled")).toBeNull();
      expect(events()).toEqual(["usage.source-stalled"]);

      // Another path answering says nothing about the stalled one.
      expect(await read("/data")).toBe(7);
      await flushMicrotasks();
      expect(events()).toEqual(["usage.source-stalled"]);

      stalled.resolve(40);
      await flushMicrotasks();
      expect(events()).toEqual(["usage.source-stalled", "throttle.recovered"]);
    } finally {
      capture.restore();
    }
  });

  test("a stalled GPU sysfs read falls through to the next probe", async () => {
    const stalledSysfs = createBoundedRead<void, number | null>(
      "gpu-sysfs",
      () =>
        readLinuxGpuPercent({
          platform: "linux",
          listCards: async () => ["card0"],
          readFile: () => new Promise(() => {}),
        }),
      null,
      5,
    );
    expect(
      await readGpuPercent({
        linuxGpuPercent: stalledSysfs,
        darwinGpuPercent: async () => null,
        runCommand: async () => ({ stdout: "55\n" }),
      }),
    ).toBe(55);
  });

  test("reuses very recent CPU usage and handles zero total memory", async () => {
    let clock = 0;
    const cpus = mock()
      .mockReturnValueOnce([cpu(0, 0)])
      .mockReturnValueOnce([cpu(100, 100)])
      .mockReturnValueOnce([cpu(120, 180)])
      .mockReturnValue([cpu(120, 180)]);
    const read = createSystemUsageReader({
      platform: "linux",
      cpus,
      totalMemory: () => 0,
      freeMemory: () => 0,
      diskPercent: async () => null,
      gpuPercent: async () => null,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    expect(await read("/data")).toMatchObject({ cpuPercent: 80, ramPercent: 0 });
    clock += 50;
    expect(await read("/data")).toMatchObject({ cpuPercent: 80, ramPercent: 0 });
    expect(cpus).toHaveBeenCalledTimes(3);
  });

  test("uses distinct cache windows for available and unavailable GPU readings", async () => {
    let clock = 0;
    const values: Array<number | null> = [44, 45, null, 46];
    const gpuPercent = mock(async () => (values.length > 0 ? values.shift()! : 46));
    const read = createSystemUsageReader({
      platform: "linux",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 1,
      freeMemory: () => 0,
      diskPercent: async () => 0,
      gpuPercent,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    expect((await read("/data")).gpuPercent).toBe(44);
    clock += 4_999;
    expect((await read("/data")).gpuPercent).toBe(44);
    clock += GPU_AVAILABLE_CACHE_MS - 4_999;
    expect((await read("/data")).gpuPercent).toBe(45);
    clock += GPU_AVAILABLE_CACHE_MS;
    expect((await read("/data")).gpuPercent).toBeNull();
    for (let index = 0; index < 6; index += 1) {
      clock += 4_999;
      expect((await read("/data")).gpuPercent).toBeNull();
    }
    clock += 5;
    expect((await read("/data")).gpuPercent).toBeNull();
    clock += 1;
    expect((await read("/data")).gpuPercent).toBe(46);
    expect(gpuPercent).toHaveBeenCalledTimes(4);
  });

  // Step 09 measurement: is a completed-snapshot TTL worth adding? Two clients
  // whose five-second title bars interleave send a non-overlapping request
  // every 2.5 s. Everything costly is already bounded by the GPU/RAM caches;
  // what remains per request is two `os.cpus()` reads and one `statfs`, and
  // the CPU window never needs the 200 ms fresh baseline. A TTL would save
  // nothing measurable, and it would hand out stale CPU figures.
  test("non-overlapping requests from two clients repeat no costly probe", async () => {
    let clock = 0;
    let cpuReads = 0;
    const cpus = () => {
      cpuReads += 1;
      return [cpu(clock * 3, clock)];
    };
    const gpuPercent = mock(async () => 10);
    const disks: string[] = [];
    let freshBaselines = 0;
    const read = createSystemUsageReader({
      platform: "linux",
      cpus,
      totalMemory: () => 1_000,
      freeMemory: () => 500,
      diskPercent: async (path) => {
        disks.push(path);
        return path === "/data" ? 40 : 90;
      },
      gpuPercent,
      now: () => clock,
      delay: async (milliseconds) => {
        freshBaselines += 1;
        clock += milliseconds;
      },
    });

    await read("/data");
    const startupBaselines = freshBaselines;
    const sampledAt = new Set<string>();
    for (let request = 0; request < 24; request += 1) {
      clock += 2_500;
      const snapshot = await read("/data");
      sampledAt.add(snapshot.sampledAt);
      expect(snapshot.diskPercent).toBe(40);
    }
    // 60 s of two clients: one GPU probe per 15 s cache window, no fresh CPU
    // baselines after startup, one statfs per request, every sample new.
    expect(gpuPercent.mock.calls.length).toBeLessThanOrEqual(5);
    expect(freshBaselines).toBe(startupBaselines);
    expect(disks.length).toBe(25);
    expect(sampledAt.size).toBe(24);
    expect(cpuReads).toBeLessThanOrEqual(2 + 1 + 24);

    // A disk reading is never reused for another filesystem target.
    const [data, other] = await Promise.all([read("/data"), read("/other")]);
    expect(data.diskPercent).toBe(40);
    expect(other.diskPercent).toBe(90);
  });

  test("shares an in-flight GPU probe across different disk reads", async () => {
    let clock = 0;
    const gpuProbe = deferred<number | null>();
    const gpuPercent = mock(() => gpuProbe.promise);
    const read = createSystemUsageReader({
      platform: "linux",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 1,
      freeMemory: () => 0,
      diskPercent: async () => 0,
      gpuPercent,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    const first = read("/one");
    const second = read("/two");
    await Promise.resolve();
    await Promise.resolve();
    expect(gpuPercent).toHaveBeenCalledTimes(1);
    gpuProbe.resolve(55);
    expect((await first).gpuPercent).toBe(55);
    expect((await second).gpuPercent).toBe(55);
  });

  describe("a probe that does not answer", () => {
    const statfsAnswer = { blocks: 1_000, bavail: 375 };

    function stallableReader(
      statfs: (path: string) => Promise<{ blocks: number; bavail: number }>,
      overrides: Parameters<typeof createSystemUsageReader>[0] = {},
    ) {
      const state = { clock: 0 };
      const read = createSystemUsageReader({
        platform: "linux",
        cpus: () => [cpu(state.clock, state.clock * 3)],
        totalMemory: () => 1_000,
        freeMemory: () => 250,
        diskPercent: (path) => readDiskPercent(path, statfs),
        gpuPercent: async () => 44,
        sourceTimeoutMs: 1,
        now: () => state.clock,
        delay: async (milliseconds) => {
          state.clock += milliseconds;
        },
        ...overrides,
      });
      return { read, state };
    }

    test("a statfs that never returns leaves CPU, RAM and GPU reporting", async () => {
      const { read } = stallableReader(() => new Promise(() => {}));
      expect(await read("/data")).toMatchObject({
        cpuPercent: expect.any(Number),
        ramPercent: 75,
        gpuPercent: 44,
        diskPercent: null,
      });
    });

    test("the timeout resolves the shared read, so later polls are not joined to it", async () => {
      const { read, state } = stallableReader(() => new Promise(() => {}));
      const first = read("/data");
      expect(read("/data")).toBe(first);
      expect((await first).diskPercent).toBeNull();
      state.clock += 5_000;
      const next = read("/data");
      expect(next).not.toBe(first);
      expect((await next).diskPercent).toBeNull();
    });

    test("repeated polls during a stall keep one statfs per path and recover when it answers", async () => {
      const answers = new Map<string, ReturnType<typeof deferred<typeof statfsAnswer>>>();
      const statfs = mock((path: string) => {
        const answer = deferred<typeof statfsAnswer>();
        answers.set(path, answer);
        return answer.promise;
      });
      const { read, state } = stallableReader(statfs);

      for (let poll = 0; poll < 12; poll += 1) {
        expect((await read("/data")).diskPercent).toBeNull();
        state.clock += 5_000;
      }
      expect(statfs).toHaveBeenCalledTimes(1);

      // Another target is another filesystem: it is not held up by this stall.
      expect((await read("/other")).diskPercent).toBeNull();
      expect(statfs).toHaveBeenCalledTimes(2);

      answers.get("/data")!.resolve(statfsAnswer);
      await flushMicrotasks();
      statfs.mockImplementation(async () => statfsAnswer);
      expect((await read("/data")).diskPercent).toBe(62.5);
      expect(statfs).toHaveBeenCalledTimes(3);
      expect((await read("/data")).diskPercent).toBe(62.5);
    });

    test("a statfs that answers inside the deadline is reported", async () => {
      const { read } = stallableReader(async () => statfsAnswer, { sourceTimeoutMs: 1_000 });
      expect((await read("/data")).diskPercent).toBe(62.5);
    });

    test("a GPU probe that never returns reports null and recovers when it answers", async () => {
      const probe = deferred<number | null>();
      const gpuPercent = mock(() => probe.promise);
      const { read, state } = stallableReader(async () => statfsAnswer, {
        gpuPercent: createBoundedRead<void, number | null>("gpu-sysfs", gpuPercent, null, 1),
      });

      expect(await read("/data")).toMatchObject({ gpuPercent: null, diskPercent: 62.5 });
      state.clock += 5_000;
      expect(await read("/data")).toMatchObject({ gpuPercent: null, diskPercent: 62.5 });
      expect(gpuPercent).toHaveBeenCalledTimes(1);

      probe.resolve(55);
      await flushMicrotasks();
      state.clock += 30_000;
      expect((await read("/data")).gpuPercent).toBe(55);
      expect(gpuPercent).toHaveBeenCalledTimes(2);
    });

    test("a disk read that fails is still reported as a failure", async () => {
      const { read } = stallableReader(async () => statfsAnswer, {
        diskPercent: async () => {
          throw new Error("unreadable");
        },
        sourceTimeoutMs: 1_000,
      });
      await expect(read("/data")).rejects.toThrow("unreadable");
    });
  });

  test("parses Darwin vm_stat and reports Activity Monitor Memory Used", () => {
    const output = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               17320.",
      "Pages wired down:                        624415.",
      "Pages purgeable:                          67841.",
      "File-backed pages:                      1667777.",
      "Anonymous pages:                        4109534.",
      "Pages occupied by compressor:           1907369.",
    ].join("\n");
    expect(parseDarwinVmStat(output)).toEqual({
      pageSize: 16_384,
      wired: 624_415,
      purgeable: 67_841,
      anonymous: 4_109_534,
      compressor: 1_907_369,
    });
    expect(darwinRamPercentFromVmStat(output, 137_438_953_472)).toBe(78.4);
    expect(parseDarwinVmStat("Pages wired down: 1.")).toBeNull();
    expect(darwinRamPercentFromVmStat(output, 0)).toBeNull();

    const quoted = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      '"Pages wired down":                        624415.',
      '"Pages purgeable":                          67841.',
      '"Anonymous pages":                        4109534.',
      '"Pages occupied by compressor":           1907369.',
    ].join("\n");
    expect(parseDarwinVmStat(quoted)).toEqual({
      pageSize: 16_384,
      wired: 624_415,
      purgeable: 67_841,
      anonymous: 4_109_534,
      compressor: 1_907_369,
    });
    expect(darwinRamPercentFromVmStat(quoted, 137_438_953_472)).toBe(78.4);
  });

  test("reads Darwin RAM from vm_stat and falls back off-platform or on failure", async () => {
    const output = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages wired down:                              200.",
      "Pages purgeable:                               100.",
      "Anonymous pages:                              1000.",
      "Pages occupied by compressor:                  300.",
    ].join("\n");
    const execute = mock(async () => ({ stdout: output }));
    expect(
      await readDarwinRamPercent({
        platform: "darwin",
        totalMemory: () => 40_960_000,
        runCommand: execute,
      }),
    ).toBe(56);
    expect(execute).toHaveBeenCalledWith("vm_stat", [], { timeoutMs: 1_500 });
    expect(
      await readDarwinRamPercent({
        platform: "linux",
        runCommand: async () => {
          throw new Error("must not run");
        },
      }),
    ).toBeNull();
    expect(
      await readDarwinRamPercent({
        platform: "darwin",
        runCommand: async () => {
          throw new Error("vm_stat missing");
        },
      }),
    ).toBeNull();
  });

  test("uses Darwin RAM on macOS and the free-page formula elsewhere", async () => {
    expect(
      await readRamPercent({
        platform: "linux",
        totalMemory: () => 1_000,
        freeMemory: () => 250,
      }),
    ).toBe(75);
    expect(
      await readRamPercent({
        platform: "darwin",
        totalMemory: () => 40_960_000,
        freeMemory: () => 0,
        runCommand: async () => ({
          stdout: [
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
            "Pages wired down:                              200.",
            "Pages purgeable:                               100.",
            "Anonymous pages:                              1000.",
            "Pages occupied by compressor:                  300.",
          ].join("\n"),
        }),
      }),
    ).toBe(56);

    let clock = 0;
    const execute = mock(async () => ({
      stdout: [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages wired down:                              200.",
        "Pages purgeable:                               100.",
        "Anonymous pages:                              1000.",
        "Pages occupied by compressor:                  300.",
      ].join("\n"),
    }));
    const read = createSystemUsageReader({
      platform: "darwin",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 40_960_000,
      freeMemory: () => 0,
      diskPercent: async () => 0,
      gpuPercent: async () => null,
      runCommand: execute,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });
    expect((await read("/data")).ramPercent).toBe(56);
    expect(execute).toHaveBeenCalledWith("vm_stat", [], { timeoutMs: 1_500 });
  });

  test("falls back to the free-page formula on Darwin when vm_stat is unusable", async () => {
    expect(
      await readRamPercent({
        platform: "darwin",
        totalMemory: () => 1_000,
        freeMemory: () => 10,
        runCommand: async () => {
          throw new Error("vm_stat missing");
        },
      }),
    ).toBe(99);
    expect(
      await readRamPercent({
        platform: "darwin",
        totalMemory: () => 2_000,
        freeMemory: () => 500,
        runCommand: async () => {
          throw new Error("vm_stat timed out");
        },
      }),
    ).toBe(75);
    expect(
      await readRamPercent({
        platform: "darwin",
        totalMemory: () => 1_000,
        freeMemory: () => 250,
        runCommand: async () => ({ stdout: "Pages wired down: 1." }),
      }),
    ).toBe(75);
    expect(
      await readRamPercent({
        platform: "darwin",
        totalMemory: () => 4_000,
        freeMemory: () => 1_000,
        runCommand: async () => ({
          stdout: [
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
            "Pages wired down:                              200.",
            "Pages purgeable:                               100.",
          ].join("\n"),
        }),
      }),
    ).toBe(75);
  });

  test("caches a failed Darwin vm_stat probe across title-bar polls", async () => {
    let clock = 0;
    const execute = mock(async () => {
      throw new Error("vm_stat denied");
    });
    const read = createSystemUsageReader({
      platform: "darwin",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 1_000,
      freeMemory: () => 10,
      diskPercent: async () => 0,
      gpuPercent: async () => null,
      runCommand: execute,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    expect((await read("/data")).ramPercent).toBe(99);
    for (let index = 0; index < 5; index += 1) {
      clock += 5_000;
      expect((await read("/data")).ramPercent).toBe(99);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    clock += RAM_UNAVAILABLE_CACHE_MS - 5_000 * 5 + 1;
    expect((await read("/data")).ramPercent).toBe(99);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  test("reuses the last Darwin vm_stat reading instead of the free-page fallback", async () => {
    let clock = 0;
    let fail = false;
    const execute = mock(async () => {
      if (fail) throw new Error("vm_stat timed out");
      return {
        stdout: [
          "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
          "Pages wired down:                              200.",
          "Pages purgeable:                               100.",
          "Anonymous pages:                              1000.",
          "Pages occupied by compressor:                  300.",
        ].join("\n"),
      };
    });
    const read = createSystemUsageReader({
      platform: "darwin",
      cpus: () => [cpu(clock, clock)],
      totalMemory: () => 40_960_000,
      freeMemory: () => 0,
      diskPercent: async () => 0,
      gpuPercent: async () => null,
      runCommand: execute,
      now: () => clock,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
    });

    expect((await read("/data")).ramPercent).toBe(56);
    fail = true;
    clock += 15_000;
    expect((await read("/data")).ramPercent).toBe(56);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

test("sampler and system usage share RAM probes, expiry, failure cooldown and recovery", async () => {
  let now = Date.UTC(2026, 9, 31);
  let probe = Promise.withResolvers<{ stdout: string }>();
  const execute = mock(() => probe.promise);
  const ramReader = createCachedRamReader({
    platform: "darwin",
    now: () => now,
    totalMemory: () => 1_000 * 4_096,
    freeMemory: () => 0,
    runCommand: execute,
  });
  const cpus = () => [cpu(now, now)];
  const sampler = new MachineLoadSampler({
    now: () => now,
    cpus,
    readRam: ramReader,
    platform: "linux",
    readFile: async () => "NAME=Linux",
  });
  const readUsage = createSystemUsageReader({
    now: () => now,
    cpus,
    ramReader,
    delay: async () => undefined,
    gpuPercent: async () => null,
    diskPercent: async () => null,
  });
  const vmStat = (anonymous: number) => ({
    stdout: `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages wired down: 0.
Pages purgeable: 0.
Anonymous pages: ${anonymous}.
Pages occupied by compressor: 0.
`,
  });
  const readBoth = () => Promise.all([sampler.sample(), readUsage("/test")]);

  const initial = readBoth();
  await flushMicrotasks();
  expect(execute).toHaveBeenCalledTimes(1);
  probe.resolve(vmStat(400));
  expect((await initial)[1].ramPercent).toBe(40);

  now += RAM_AVAILABLE_CACHE_MS - 1;
  expect((await readBoth())[1].ramPercent).toBe(40);
  expect(execute).toHaveBeenCalledTimes(1);

  now += 60_000 - (RAM_AVAILABLE_CACHE_MS - 1);
  probe = Promise.withResolvers();
  const failed = readBoth();
  await flushMicrotasks();
  expect(execute).toHaveBeenCalledTimes(2);
  probe.reject(new Error("vm_stat failed"));
  expect((await failed)[1].ramPercent).toBe(40);
  expect(sampler.report().load[0]).toMatchObject({ coveredSeconds: 60, ramPercent: 40 });

  now += RAM_UNAVAILABLE_CACHE_MS - 1;
  expect((await readBoth())[1].ramPercent).toBe(40);
  expect(execute).toHaveBeenCalledTimes(2);

  now += 60_000 - (RAM_UNAVAILABLE_CACHE_MS - 1);
  probe = Promise.withResolvers();
  const recovered = readBoth();
  await flushMicrotasks();
  expect(execute).toHaveBeenCalledTimes(3);
  probe.resolve(vmStat(700));
  expect((await recovered)[1].ramPercent).toBe(70);
  // The rolling average weights the recovered reading's 30.001 s interval.
  expect(sampler.report().load[0]).toMatchObject({ coveredSeconds: 120, ramPercent: 47.5 });
  expect((await readBoth())[1].ramPercent).toBe(70);
  expect(execute).toHaveBeenCalledTimes(3);
});
