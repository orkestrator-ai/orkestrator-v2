import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DiskReader,
  mountSource,
  parseDarwinDrivers,
  parseDarwinVolume,
  parseDiskstats,
  type DiskCounters,
  type DiskProbes,
} from "./disks.js";

const MINUTE = 60_000;
const START = Date.UTC(2027, 0, 1);
const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function fixture(probes: Partial<DiskProbes> = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), "disks-"));
  folders.push(folder);
  const state = { now: START, counters: { busyMs: 0, writes: 0, writeMs: 0 } as DiskCounters };
  const reader = new DiskReader({
    platform: "linux",
    now: () => state.now,
    diskOf: async () => "8:0",
    counters: async () => new Map([["8:0", { ...state.counters }]]),
    space: async () => ({ volume: "1", sizeBytes: 1_000, freeBytes: 12 }),
    ...probes,
  });
  /** Moves on by `ms`, in which the disk did this, then takes a reading. */
  const step = async (ms: number, busyMs: number, writes: number, writeMs: number) => {
    const { counters } = state;
    state.now += ms;
    state.counters = {
      busyMs: counters.busyMs === null ? null : counters.busyMs + busyMs,
      writes: counters.writes === null ? null : counters.writes + writes,
      writeMs: counters.writeMs === null ? null : counters.writeMs + writeMs,
    };
    await reader.sample();
  };
  const read = () => reader.read({ data: folder, environments: path.join(folder, "not", "yet") });
  return { reader, state, step, read };
}

describe("disk activity", () => {
  test("says how busy the disk was and how long a write took, over both windows", async () => {
    const { reader, step, read } = await fixture();
    await reader.sample();
    for (let minute = 0; minute < 55; minute += 1) await step(MINUTE, 0, 10, 10);
    for (let minute = 0; minute < 5; minute += 1) await step(MINUTE, 57_000, 10, 9_000);
    expect(await read()).toEqual([
      {
        holds: ["data", "environments"],
        sizeBytes: 1_000,
        freeBytes: 12,
        activity: [
          { window: "5m", coveredSeconds: 300, busyPercent: 95, writeMs: 900 },
          { window: "1h", coveredSeconds: 3_600, busyPercent: 7.9, writeMs: 75.9 },
        ],
      },
    ]);
  });

  test("a system that does not report a figure leaves it unknown, not zero", async () => {
    const { reader, state, step, read } = await fixture();
    state.counters = { busyMs: null, writes: 0, writeMs: 0 };
    await reader.sample();
    await step(MINUTE, 0, 4, 20);
    expect((await read())[0]).toMatchObject({
      freeBytes: 12,
      activity: [{ coveredSeconds: 60, busyPercent: null, writeMs: 5 }, {}],
    });
  });

  test("of a reading that began before the window only the part inside it counts", async () => {
    const { reader, step, read } = await fixture();
    await reader.sample();
    await step(59_999, 59_999, 10, 10_000);
    for (let more = 0; more < 5; more += 1) await step(59_999, 0, 10, 0);
    // Six readings end in the five minutes, but the busy one lies before them.
    expect((await read())[0]!.activity).toEqual([
      { window: "5m", coveredSeconds: 300, busyPercent: 0, writeMs: 0 },
      { window: "1h", coveredSeconds: 360, busyPercent: 16.7, writeMs: 166.7 },
    ]);
  });

  test("time before a disk's counters moved is not counted as idle", async () => {
    const { reader, state, step, read } = await fixture();
    state.counters = { busyMs: null, writes: null, writeMs: null };
    await reader.sample();
    for (let minute = 0; minute < 3; minute += 1) await step(MINUTE, 0, 0, 0);
    state.counters = { busyMs: 0, writes: 0, writeMs: 0 };
    // From nothing to a first figure is no measured time either.
    await step(MINUTE, 0, 0, 0);
    await step(MINUTE, 30_000, 10, 100);
    expect((await read())[0]!.activity[0]).toEqual({
      window: "5m",
      coveredSeconds: 300,
      busyPercent: 50,
      writeMs: 10,
    });
  });

  test("a volume on no local disk gets none of the disk's figures", async () => {
    let asked = 0;
    const { reader, step, read } = await fixture({
      // As on a Mac whose environments are on a network share.
      diskOf: async () => (++asked % 2 ? "8:0" : null),
      space: async () => ({ volume: String(asked), sizeBytes: 1_000, freeBytes: 12 }),
    });
    await reader.sample();
    await step(MINUTE, 30_000, 10, 100);
    const figures = (await read()).map(({ activity }) => activity[0]!.writeMs);
    expect(figures.sort()).toEqual([10, null]);
  });

  test("nothing written says nothing about how long a write takes", async () => {
    const { reader, step, read } = await fixture();
    await reader.sample();
    await step(MINUTE, 600, 0, 0);
    expect((await read())[0]!.activity[0]).toMatchObject({ busyPercent: 1, writeMs: null });
  });

  test("sleep, a clock set back and a counter that starts again count as no history", async () => {
    const { reader, state, step, read } = await fixture();
    await reader.sample();
    await step(10 * MINUTE, 100, 1, 1);
    expect((await read())[0]!.activity[1]).toMatchObject({ coveredSeconds: 0, busyPercent: null });
    await step(MINUTE, 100, 1, 1);
    state.counters = { busyMs: 0, writes: 0, writeMs: 0 };
    await step(MINUTE, 0, 0, 0);
    expect((await read())[0]!.activity[1]).toMatchObject({ coveredSeconds: 60 });
    await step(-30 * MINUTE, 0, 0, 0);
    expect((await read())[0]!.activity[1]).toMatchObject({ coveredSeconds: 0 });
  });

  test("two volumes are two entries, and one that hangs is unknown by itself", async () => {
    let asked = 0;
    const { read } = await fixture({
      timeoutMs: 100,
      space: async () =>
        ++asked === 1
          ? { volume: "1", sizeBytes: 1_000, freeBytes: 500 }
          : new Promise<never>(() => undefined),
    });
    const started = performance.now();
    const disks = await read();
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(disks.map(({ sizeBytes }) => sizeBytes).sort()).toEqual([1_000, null]);
    expect(disks.flatMap(({ holds }) => holds).sort()).toEqual(["data", "environments"]);
  });

  test("counters that cannot be read cost only the activity", async () => {
    const { reader, read } = await fixture({
      counters: async () => {
        throw new Error("no such file");
      },
    });
    await reader.sample();
    await reader.sample();
    expect((await read())[0]).toMatchObject({
      freeBytes: 12,
      activity: [
        { busyPercent: null, writeMs: null },
        { busyPercent: null, writeMs: null },
      ],
    });
  });
});

describe("the systems' own forms", () => {
  test("Linux: counters by device, and none where accounting is off", () => {
    const disks = parseDiskstats(
      [
        "   8       0 sda 100 1 2 300 40 5 6 7000 0 8000 15000 0 0 0 0 0 0",
        "   8      16 sdb 0 0 0 0 0 0 0 0 0 0 0",
        "garbage",
      ].join("\n"),
    );
    expect(disks.get("8:0")).toEqual({ writes: 40, writeMs: 7_000, busyMs: 8_000 });
    expect(disks.get("8:16")).toEqual({ writes: null, writeMs: null, busyMs: null });
    expect(disks.size).toBe(2);
  });

  test("Linux: a folder's device is that of the deepest mount above it", () => {
    const mounts = [
      "1 0 0:20 / / rw - overlay overlay rw",
      "2 1 8:1 / /data rw shared:1 - ext4 /dev/sda1 rw",
      "3 2 0:33 /sub /data/my\\040files rw - btrfs /dev/sdb1 rw",
    ].join("\n");
    expect(mountSource(mounts, "/data/x")).toEqual({ id: "8:1", source: "/dev/sda1" });
    expect(mountSource(mounts, "/data/my files/y")).toEqual({ id: "0:33", source: "/dev/sdb1" });
    expect(mountSource(mounts, "/database")).toEqual({ id: "0:20", source: "overlay" });
  });

  test("macOS: write times of the one disk, and nothing when there are several", () => {
    const driver = (writes: number, time: number) =>
      `+-o IOBlockStorageDriver  <class IOBlockStorageDriver>\n    {\n      "Statistics" = {"Operations (Write)"=${writes},"Latency Time (Write)"=0,"Total Time (Write)"=${time},"Operations (Read)"=9}\n    }\n`;
    expect([...parseDarwinDrivers(driver(4, 8_000_000)).values()]).toEqual([
      { writes: 4, writeMs: 8, busyMs: null },
    ]);
    // The idle one may be the one that holds the volume asked about.
    expect(parseDarwinDrivers(driver(4, 8_000_000) + driver(0, 0)).size).toBe(0);
    expect(parseDarwinDrivers(driver(4, 1) + driver(5, 1)).size).toBe(0);
    expect(parseDarwinDrivers("").size).toBe(0);
  });

  test("macOS: only a volume of a local disk has the disk's figures", () => {
    const volume = (source: string) =>
      parseDarwinVolume(
        `Filesystem 512-blocks Used Available Capacity Mounted on\n${source} 100 50 50 50% /Volumes/x\n`,
      );
    expect([...parseDarwinDrivers('"Statistics" = {"Operations (Write)"=1}').keys()]).toEqual([
      volume("/dev/disk3s5")!,
    ]);
    expect(volume("//guest@server.example/share")).toBeNull();
    expect(volume("server.example:/export")).toBeNull();
    expect(parseDarwinVolume("")).toBeNull();
  });
});
