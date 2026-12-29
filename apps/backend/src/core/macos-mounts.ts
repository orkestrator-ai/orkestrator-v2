import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * macOS's list of mounted filesystems, which it offers only through a system call.
 *
 * `getfsstat` fills an array of `struct statfs`. The layout is the 64-bit inode
 * one, the only one on Apple silicon; Intel names it `getfsstat$INODE64`. Apple's
 * headers give both the size and offset below (`clang -arch x86_64` and `-arch arm64`).
 */
export const STATFS_BYTES = 2_168;
export const STATFS_MOUNT_POINT_OFFSET = 88;
const MOUNT_POINT_BYTES = 1_024;
/** Answers from what the system already knows, so a dead network volume cannot hang it. */
const MNT_NOWAIT = 2;
/** Room for what is mounted between counting and reading. */
const SPARE_ENTRIES = 16;
const MAX_READS = 5;

type Getfsstat = (buffer: ReturnType<typeof ptr> | null, bytes: number, flags: number) => number;

let getfsstat: Getfsstat | undefined;

function loadGetfsstat(): Getfsstat {
  const symbol = process.arch === "x64" ? "getfsstat$INODE64" : "getfsstat";
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    [symbol]: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  return symbols[symbol] as unknown as Getfsstat;
}

/** The mount points in the first `count` entries of an array of `struct statfs`. */
export function parseMacosMountPoints(entries: Buffer, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const start = index * STATFS_BYTES + STATFS_MOUNT_POINT_OFFSET;
    const field = entries.subarray(start, start + MOUNT_POINT_BYTES);
    const end = field.indexOf(0);
    return field.toString("utf8", 0, end < 0 ? field.length : end);
  });
}

/**
 * Every mount point of this Mac. Throws when the system does not give the whole list,
 * or one without `/`, which is always mounted: that list was not read correctly.
 */
export function macosMountPoints(read: Getfsstat = (getfsstat ??= loadGetfsstat())): string[] {
  for (let attempt = 0; attempt < MAX_READS; attempt += 1) {
    const known = read(null, 0, MNT_NOWAIT);
    if (known <= 0) break;
    const capacity = known + SPARE_ENTRIES;
    const entries = Buffer.alloc(capacity * STATFS_BYTES);
    const count = read(ptr(entries), entries.length, MNT_NOWAIT);
    if (count <= 0) break;
    // A full array may have left some out.
    if (count === capacity) continue;
    const points = parseMacosMountPoints(entries, count);
    if (!points.includes("/")) break;
    return points;
  }
  throw new Error("The list of mounted volumes is unavailable");
}

/**
 * One spelling for the names one folder can have: volumes usually ignore case and
 * how an accent is composed, and the data volume also shows below its own mount
 * point. Two folders that differ only so are taken for one, which at worst refuses.
 */
function comparable(folder: string): string {
  return folder
    .normalize("NFC")
    .toLowerCase()
    .replace(/^\/system\/volumes\/data(?=\/)/, "");
}

/** Whether one of `mountPoints` is `folder` or lies below it. */
export function hasMacosMountWithin(mountPoints: readonly string[], folder: string): boolean {
  const wanted = comparable(folder);
  return mountPoints.some((point) => {
    const mounted = comparable(point);
    return mounted === wanted || mounted.startsWith(`${wanted}/`);
  });
}
