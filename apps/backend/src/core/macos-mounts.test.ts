import { toBuffer, type Pointer } from "bun:ffi";
import { describe, expect, test } from "bun:test";
import {
  hasMacosMountWithin,
  macosMountPoints,
  parseMacosMountPoints,
  STATFS_BYTES,
  STATFS_MOUNT_POINT_OFFSET,
} from "./macos-mounts.js";

/** An array of `struct statfs` that says only where each filesystem is mounted. */
function statfsEntries(mountPoints: string[]): Buffer {
  const entries = Buffer.alloc(mountPoints.length * STATFS_BYTES, 0xff);
  mountPoints.forEach((point, index) => {
    entries.write(`${point}\0`, index * STATFS_BYTES + STATFS_MOUNT_POINT_OFFSET);
  });
  return entries;
}

/** Fills the system call's buffer, as `getfsstat` does, and answers how many it holds. */
function answer(buffer: Pointer, bytes: number, mountPoints: string[]): number {
  statfsEntries(mountPoints).copy(toBuffer(buffer, 0, bytes));
  return mountPoints.length;
}

describe("macOS mounts", () => {
  test("reads every mount point, whatever is in its name", () => {
    const points = ["/", "/work/my tree/a (b) on c", "/work/é", `/${"d".repeat(1_022)}`];
    expect(parseMacosMountPoints(statfsEntries(points), points.length)).toEqual(points);
    expect(parseMacosMountPoints(statfsEntries(points), 1)).toEqual(["/"]);
  });

  test("a mount counts at the folder and at any depth below it, by whole names", () => {
    const points = ["/", "/work/tree/a/b"];
    for (const folder of ["/work", "/work/tree", "/work/tree/a/b"])
      expect(hasMacosMountWithin(points, folder)).toBe(true);
    for (const folder of ["/work/tr", "/work/tree/a/b/c", "/work/tree/a/bc", "/other"])
      expect(hasMacosMountWithin(points, folder)).toBe(false);
  });

  test("one folder is found by each spelling of its name", () => {
    expect(hasMacosMountWithin(["/Work/Tree/mnt"], "/work/tree")).toBe(true);
    expect(hasMacosMountWithin(["/work/e\u0301/mnt"], "/work/\u00e9")).toBe(true);
    expect(hasMacosMountWithin(["/System/Volumes/Data/work/mnt"], "/work")).toBe(true);
    expect(hasMacosMountWithin(["/work/mnt"], "/System/Volumes/Data/work")).toBe(true);
    for (const [point, folder] of [
      ["/System/Volumes/Data/work/mnt", "/system/volumes/data/work"],
      ["/system/volumes/data/work/mnt", "/System/Volumes/Data/work"],
      ["/work/mnt", "/system/volumes/data/work"],
      ["/system/volumes/data/work/mnt", "/work"],
    ] as const)
      expect(hasMacosMountWithin([point], folder)).toBe(true);
  });

  test("reads again when more was mounted than there was room for, and never forever", () => {
    let reads = 0;
    const filling = (buffer: unknown, bytes: number) => {
      if (buffer === null) return 1;
      reads += 1;
      return bytes / STATFS_BYTES;
    };
    expect(() => macosMountPoints(filling)).toThrow("unavailable");
    expect(reads).toBe(5);

    let late = true;
    const once = (buffer: Pointer | null, bytes: number) => {
      if (buffer === null) return 1;
      if (!late) return answer(buffer, bytes, ["/"]);
      late = false;
      return bytes / STATFS_BYTES;
    };
    expect(macosMountPoints(once)).toEqual(["/"]);
  });

  test("a list without the root is not trusted: it was read by a wrong layout", () => {
    const listing = (points: string[]) => (buffer: Pointer | null, bytes: number) =>
      buffer === null ? points.length : answer(buffer, bytes, points);
    expect(() => macosMountPoints(listing(["", "/work/mnt"]))).toThrow("unavailable");
    expect(macosMountPoints(listing(["/", "/work/mnt"]))).toEqual(["/", "/work/mnt"]);
  });

  test("a list the system does not give is an error, not an empty list", () => {
    expect(() => macosMountPoints(() => -1)).toThrow("unavailable");
    expect(() => macosMountPoints((buffer) => (buffer === null ? 3 : -1))).toThrow("unavailable");
  });

  test.skipIf(process.platform !== "darwin")(
    process.platform === "darwin"
      ? "names what is mounted on this Mac"
      : "names what is mounted on this Mac (skipped: needs macOS)",
    () => {
      const points = macosMountPoints();
      expect(points).toContain("/");
      expect(points).toContain("/dev");
      expect(points.every((point) => point.startsWith("/"))).toBe(true);
    },
  );
});
