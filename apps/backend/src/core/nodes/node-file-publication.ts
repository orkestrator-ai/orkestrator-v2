import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  openSync,
  realpathSync,
  write as writeBytes,
} from "node:fs";
import path from "node:path";
import { dlopen, FFIType, ptr, read as ffiRead } from "bun:ffi";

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
// unrelated backend child cannot retain an upload or directory descriptor.
const closeOnExec = process.platform === "darwin" ? 0x1000000 : 0x80000;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const name = (value: string) => Buffer.from(value + "\0");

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
const libc = () => (operations ??= loadOperations());

function sameInode(a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function directory(root: number, parts: string[], create: boolean): number {
  const native = libc();
  let fd = native.openat(root, ptr(name(".")), directoryFlags, 0);
  if (fd < 0) throw new Error("The upload project is unavailable.");
  try {
    for (const part of parts) {
      const encoded = name(part);
      let next = native.openat(fd, ptr(encoded), directoryFlags, 0);
      if (next < 0 && native.errno() === 2 && create) {
        if (native.mkdirat(fd, ptr(encoded), 0o700) < 0 && native.errno() !== 17) {
          throw new Error("Could not create the upload directory.");
        }
        next = native.openat(fd, ptr(encoded), directoryFlags, 0);
      }
      if (next < 0) throw new Error("The upload destination directory changed or is unsafe.");
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function hashDescriptor(fd: number, limit: number): Promise<{ hash: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream("", { fd, autoClose: false, start: 0, end: limit })) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { hash: hash.digest("hex"), bytes };
}

type Stamp = ReturnType<typeof fstatSync>;
function sameVersion(a: Stamp, b: Stamp): boolean {
  return sameInode(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Stage and publish relative to the same directory inode on Linux and macOS. */
export class GuardedNodeUpload {
  private readonly parts: string[];
  private readonly parent: number;
  private readonly rootIdentity: Stamp;
  private readonly target: Buffer;
  private readonly temp: Buffer;
  private readonly fd: number;

  constructor(
    private readonly root: string,
    relativePath: string,
    temporaryName: string,
  ) {
    this.parts = relativePath.split(path.sep).filter(Boolean);
    this.target = name(this.parts.pop()!);
    this.temp = name(temporaryName);
    const rootFd = openSync(root, directoryFlags);
    try {
      this.rootIdentity = fstatSync(rootFd);
      if (realpathSync(root) !== root) throw new Error("The upload project changed.");
      this.parent = directory(rootFd, this.parts, true);
    } finally {
      closeSync(rootFd);
    }
    try {
      this.assertDirectory(root);
      const fd = libc().openat(
        this.parent,
        ptr(this.temp),
        constants.O_RDWR |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW |
          closeOnExec,
        0o600,
      );
      if (fd < 0) throw new Error("Could not stage the guarded upload.");
      try {
        // Darwin arm64 passes openat's variadic mode differently from the
        // fixed Bun FFI signature. Set permissions on the empty file before
        // any bytes can be written or the file is reopened for publication.
        fchmodSync(fd, 0o600);
      } catch (error) {
        libc().unlinkat(this.parent, ptr(this.temp), 0);
        closeSync(fd);
        throw error;
      }
      this.fd = fd;
    } catch (error) {
      closeSync(this.parent);
      throw error;
    }
  }

  async append(data: Buffer, offset: number): Promise<void> {
    let position = 0;
    while (position < data.length) {
      const count = await new Promise<number>((resolve, reject) => {
        writeBytes(
          this.fd,
          data,
          position,
          data.length - position,
          offset + position,
          (error, written) => (error ? reject(error) : resolve(written)),
        );
      });
      if (!count) throw new Error("Could not write the staged upload.");
      position += count;
    }
  }

  assertDirectory(currentRoot: string): void {
    if (realpathSync(currentRoot) !== this.root) throw new Error("The upload project changed.");
    const rootFd = openSync(this.root, directoryFlags);
    try {
      if (!sameInode(fstatSync(rootFd), this.rootIdentity))
        throw new Error("The upload project changed.");
      const current = directory(rootFd, this.parts, false);
      try {
        if (!sameInode(fstatSync(current), fstatSync(this.parent))) {
          throw new Error("The upload destination directory changed.");
        }
      } finally {
        closeSync(current);
      }
    } finally {
      closeSync(rootFd);
    }
  }

  private openDestination(): number | null {
    const native = libc();
    const fd = native.openat(this.parent, ptr(this.target), readFlags, 0);
    if (fd >= 0) return fd;
    if (native.errno() === 2) return null;
    throw new Error("The destination is not a readable regular file.");
  }

  async checkDestination(
    expected: string | null,
    limit: number,
    relativePath: string,
  ): Promise<Stamp | null> {
    const changed = () =>
      Object.assign(new Error(`${relativePath} changed there since it was compared.`), {
        code: "changed",
      });
    const fd = this.openDestination();
    if (fd === null) {
      if (expected !== null) throw changed();
      return null;
    }
    try {
      const before = fstatSync(fd);
      if (expected === null || !before.isFile() || before.size > limit) throw changed();
      const measured = await hashDescriptor(fd, limit);
      if (
        measured.hash !== expected ||
        measured.bytes !== before.size ||
        !sameVersion(before, fstatSync(fd))
      ) {
        throw changed();
      }
      return before;
    } finally {
      closeSync(fd);
    }
  }

  async verify(size: number, sha256: string): Promise<Stamp> {
    const before = fstatSync(this.fd);
    const measured = await hashDescriptor(this.fd, size);
    if (
      measured.bytes !== size ||
      measured.hash !== sha256 ||
      !sameVersion(before, fstatSync(this.fd))
    ) {
      throw new Error("The transferred file did not match its size or hash; nothing was written.");
    }
    return before;
  }

  publish(
    currentRoot: string,
    previous: Stamp | null,
    approvedStage: Stamp,
    executable: boolean,
  ): void {
    const native = libc();
    const currentFd = this.openDestination();
    try {
      if (
        previous
          ? currentFd === null || !sameVersion(previous, fstatSync(currentFd))
          : currentFd !== null
      ) {
        throw Object.assign(new Error("The destination changed there since it was compared."), {
          code: "changed",
        });
      }
    } finally {
      if (currentFd !== null) closeSync(currentFd);
    }
    const staged = native.openat(this.parent, ptr(this.temp), readFlags, 0);
    if (staged < 0) throw new Error("The staged upload disappeared.");
    try {
      if (!sameVersion(fstatSync(staged), approvedStage))
        throw new Error("The staged upload changed.");
      fchmodSync(this.fd, previous ? Number(previous.mode) & 0o777 : executable ? 0o700 : 0o600);
      this.assertDirectory(currentRoot);
      const publication = previous
        ? native.renameat(this.parent, ptr(this.temp), this.parent, ptr(this.target))
        : native.linkat(this.parent, ptr(this.temp), this.parent, ptr(this.target), 0);
      if (publication < 0) {
        if (!previous && native.errno() === 17) {
          throw Object.assign(new Error("The destination appeared during the transfer."), {
            code: "exists",
          });
        }
        throw new Error("Could not publish the guarded upload.");
      }
    } finally {
      closeSync(staged);
    }
  }

  close(): void {
    libc().unlinkat(this.parent, ptr(this.temp), 0);
    closeSync(this.fd);
    closeSync(this.parent);
  }
}
