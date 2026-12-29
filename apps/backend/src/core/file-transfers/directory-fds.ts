import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import { dlopen, FFIType, ptr, read as ffiRead } from "bun:ffi";

import { fatal } from "./errors.js";

/**
 * File operations relative to an open folder, which a rename or a link swap
 * elsewhere in the tree cannot redirect. Node has no `openat`, so these are
 * the C library's calls on Linux and macOS.
 */

const int = FFIType.i32;
const pointer = FFIType.ptr;
const symbols = {
  openat: { args: [int, pointer, int, int], returns: int },
  mkdirat: { args: [int, pointer, int], returns: int },
  unlinkat: { args: [int, pointer, int], returns: int },
  linkat: { args: [int, pointer, int, pointer, int], returns: int },
  renameat: { args: [int, pointer, int, pointer], returns: int },
} as const;
const errnoSymbol = { args: [], returns: pointer } as const;
// Node does not expose O_CLOEXEC. openat() must set it explicitly so an
// unrelated backend child cannot retain a file or folder descriptor.
const closeOnExec = process.platform === "darwin" ? 0x1000000 : 0x80000;
export const DIRECTORY_FLAGS =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
export const READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const REOPEN_FLAGS = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const CREATE_FLAGS =
  constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | closeOnExec;

const ENOENT = 2;
const EEXIST = 17;
const ENOTDIR = 20;

export const cName = (value: string): Buffer => Buffer.from(`${value}\0`);

function loadOperations() {
  if (process.platform === "darwin") {
    const { symbols: native } = dlopen("/usr/lib/libSystem.B.dylib", {
      ...symbols,
      __error: errnoSymbol,
    });
    return { ...native, errno: () => ffiRead.i32(native.__error()!, 0) };
  }
  if (process.platform === "linux") {
    const { symbols: native } = dlopen("libc.so.6", { ...symbols, __errno_location: errnoSymbol });
    return { ...native, errno: () => ffiRead.i32(native.__errno_location()!, 0) };
  }
  throw new Error("Guarded file publication is unavailable on this platform.");
}

let operations: ReturnType<typeof loadOperations> | undefined;
export const libc = () => (operations ??= loadOperations());

export type FileStamp = BigIntStats;

/**
 * Whether nothing was written to a file of this transfer in between. Its
 * change time is left out: a mark or a second name changes that alone.
 */
export function sameContent(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

export function sameVersion(a: FileStamp, b: FileStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * What identifies one version of a file, opaque to the other machine. The
 * device number is left out: it may change when the machine restarts.
 */
export function versionOf(stamp: FileStamp): string {
  return [stamp.ino, stamp.size, stamp.mtimeNs, stamp.ctimeNs]
    .map((value) => value.toString(36))
    .join(".");
}

/**
 * An open folder below a scope's root. Every step from the root is opened
 * without following a link.
 */
export class PinnedFolder {
  private constructor(
    private readonly root: string,
    private readonly segments: readonly string[],
    private readonly fd: number,
  ) {}

  /** `root` is the scope's real path; `segments` lead from it to the folder. */
  static open(root: string, segments: readonly string[], create: boolean): PinnedFolder {
    const native = libc();
    let fd = openSync(root, DIRECTORY_FLAGS);
    try {
      if (realpathSync(root) !== root) throw fatal("path-changed", "The folder changed.");
      for (const segment of segments) {
        const encoded = cName(segment);
        let next = native.openat(fd, ptr(encoded), DIRECTORY_FLAGS, 0);
        if (next < 0 && native.errno() === ENOENT && create) {
          if (native.mkdirat(fd, ptr(encoded), 0o777) < 0 && native.errno() !== EEXIST)
            throw fatal("permission-denied", `The folder ${segment} could not be created there.`);
          next = native.openat(fd, ptr(encoded), DIRECTORY_FLAGS, 0);
        }
        if (next < 0) {
          const code = native.errno();
          throw code === ENOENT
            ? fatal("not-found", "The folder does not exist.")
            : fatal("path-changed", "A folder on the way changed or is a link.");
        }
        closeSync(fd);
        fd = next;
      }
      return new PinnedFolder(root, segments, fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  /** Whether this folder is what `segments` below `root` mean. */
  leadsFrom(root: string, segments: readonly string[]): boolean {
    return (
      this.root === root &&
      this.segments.length === segments.length &&
      this.segments.every((segment, index) => segment === segments[index])
    );
  }

  /** Hands the descriptor to the caller, who closes it. */
  detach(): number {
    return this.fd;
  }

  /** Whether the folder is still the one its path names. */
  assertInPlace(): void {
    const pinned = fstatSync(this.fd);
    let named;
    try {
      const location = path.join(this.root, ...this.segments);
      if (realpathSync(location) !== location) throw new Error("moved");
      named = lstatSync(location);
    } catch {
      throw fatal("path-changed", "The destination folder changed during the transfer.");
    }
    if (named.dev !== pinned.dev || named.ino !== pinned.ino)
      throw fatal("path-changed", "The destination folder changed during the transfer.");
  }

  /** Opens a regular file, or null when nothing is there. */
  openFile(name: string, mode: "read" | "write" = "read"): number | null {
    const native = libc();
    const fd = native.openat(
      this.fd,
      ptr(cName(name)),
      mode === "read" ? READ_FLAGS : REOPEN_FLAGS,
      0,
    );
    if (fd < 0) {
      const code = native.errno();
      if (code === ENOENT || code === ENOTDIR) return null;
      throw fatal("not-regular", `${name} is not a readable regular file.`);
    }
    if (!fstatSync(fd).isFile()) {
      closeSync(fd);
      throw fatal("not-regular", `${name} is not a regular file.`);
    }
    return fd;
  }

  /** A new private file; it must not exist. */
  createFile(name: string): number {
    const fd = libc().openat(this.fd, ptr(cName(name)), CREATE_FLAGS, 0o600);
    if (fd < 0) throw fatal("permission-denied", "A temporary file could not be created there.");
    // Darwin arm64 passes openat's variadic mode differently from the fixed
    // Bun FFI signature, so the mode is set on the still empty file.
    fchmodSync(fd, 0o600);
    return fd;
  }

  /** Whether anything at all, a link included, has this name. */
  occupied(name: string): boolean {
    try {
      const fd = this.openFile(name);
      if (fd === null) return false;
      closeSync(fd);
      return true;
    } catch {
      return true;
    }
  }

  /** Gives the file a second name; false when that name is taken. */
  link(from: string, to: string): boolean {
    const native = libc();
    if (native.linkat(this.fd, ptr(cName(from)), this.fd, ptr(cName(to)), 0) === 0) return true;
    if (native.errno() === EEXIST) return false;
    throw fatal("publish-failed", "The finished file could not be put in place.");
  }

  rename(from: string, to: string): void {
    if (libc().renameat(this.fd, ptr(cName(from)), this.fd, ptr(cName(to))) !== 0)
      throw fatal("publish-failed", "The finished file could not be put in place.");
  }

  remove(name: string): void {
    libc().unlinkat(this.fd, ptr(cName(name)), 0);
  }

  close(): void {
    closeSync(this.fd);
  }
}
