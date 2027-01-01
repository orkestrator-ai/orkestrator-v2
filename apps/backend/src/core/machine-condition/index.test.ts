import { describe, expect, test } from "bun:test";
import type { MachineDisk } from "@orkestrator/protocol/contract/domains/nodes";

import { DiskReader } from "./disks.js";
import { MachineConditionReader, type MachineConditionSources } from "./index.js";

const disk: MachineDisk = {
  holds: ["data"],
  sizeBytes: 10,
  freeBytes: 1,
  activity: [{ window: "5m", coveredSeconds: 300, busyPercent: 99, writeMs: 700 }],
};

const reader = (more: Partial<MachineConditionSources> = {}) =>
  new MachineConditionReader({
    folders: { data: async () => "/d", environments: async () => "/e" },
    owners: async () => ({ environments: [], worktreeRoots: [], profilesFolder: null }),
    longestWrite: (windowMs) => (windowMs === 300_000 ? null : 6_100.04),
    longestPause: (windowMs) => ({ lagMs: 4_200.06, coveredMs: Math.min(windowMs, 120_000) }),
    prerequisites: { read: async () => [{ name: "git", state: "present" }] },
    disks: { read: async () => [disk], sample: async () => undefined },
    busyProcesses: async () => [],
    ...more,
  });

describe("a machine's condition", () => {
  test("a slow disk and long pauses show whatever the processor does", async () => {
    expect(await reader().read()).toEqual({
      canRun: [{ name: "git", state: "present" }],
      disks: [disk],
      pauses: [
        { window: "5m", coveredSeconds: 120, longestPauseMs: 4_200.1, longestWriteMs: null },
        { window: "1h", coveredSeconds: 120, longestPauseMs: 4_200.1, longestWriteMs: 6_100 },
      ],
    });
  });

  test("without a running monitor the pause is unknown, not zero", async () => {
    const { pauses } = await reader({ longestPause: () => null, uptimeMs: () => 61_000 }).read();
    expect(pauses[0]).toMatchObject({ longestPauseMs: null, coveredSeconds: 61 });
  });

  test("a folder that cannot be found out costs only its own volume", async () => {
    const disks = new DiskReader({
      diskOf: async () => null,
      counters: async () => new Map(),
      space: async () => ({ volume: "1", sizeBytes: 10, freeBytes: 1 }),
    });
    const unknown = async () => {
      throw new Error("no settings");
    };
    const data = async () => "/";
    const one = await reader({ disks, folders: { data, environments: unknown } }).read();
    expect(one.disks).toEqual([
      expect.objectContaining({ holds: ["data"], sizeBytes: 10, freeBytes: 1 }),
      expect.objectContaining({ holds: ["environments"], sizeBytes: null, freeBytes: null }),
    ]);
    const none = await reader({ disks, folders: { data: unknown, environments: unknown } }).read();
    expect(none).toMatchObject({
      canRun: [{ name: "git" }],
      disks: [{ freeBytes: null }, { freeBytes: null }],
    });
  });

  test("processes are read once for callers close together, and again after a failure", async () => {
    let reads = 0;
    const counting = reader({ busyProcesses: async () => (reads++, []) });
    await Promise.all([counting.processes(), counting.processes()]);
    await counting.processes();
    expect(reads).toBe(1);
    let tries = 0;
    const failing = reader({
      busyProcesses: async () => {
        tries += 1;
        throw new Error("no");
      },
    });
    expect(await failing.processes()).toBeNull();
    expect(await failing.processes()).toBeNull();
    expect(tries).toBe(2);
  });
});
