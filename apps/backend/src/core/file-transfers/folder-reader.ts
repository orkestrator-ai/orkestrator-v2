import { closeSync, promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import { CString, dlopen, FFIType, read as ffiRead, toArrayBuffer, type Pointer } from "bun:ffi";

import { PinnedFolder } from "./directory-fds.js";
import { fatal } from "./errors.js";

/**
 * Reads a folder a few entries at a time, so that a folder of any width costs
 * the same memory. Bun's `opendir` has the whole folder in memory after the
 * first entry, so on Linux this is the C library's own reader. Elsewhere it
 * is `opendir`.
 */

export type EntryKind = "file" | "folder" | "link" | "special" | "unknown";

export interface FolderEntry {
  name: string;
  /** `unknown` where the file system does not say; the entry must be looked at. */
  kind: EntryKind;
}

export interface FolderReader {
  /** The next entries, at most `limit`; none once the folder is read. */
  next(limit: number): Promise<FolderEntry[]>;
  close(): Promise<void>;
}

const pointer = FFIType.ptr;
const symbols = {
  fdopendir: { args: [FFIType.i32], returns: pointer },
  readdir: { args: [pointer], returns: pointer },
  closedir: { args: [pointer], returns: FFIType.i32 },
  __errno_location: { args: [], returns: pointer },
} as const;
/** What a call that returns a pointer answers; Bun may give either form. */
type Address = Pointer | bigint;
/** Where glibc's 64-bit `struct dirent` has the type and the name. */
const TYPE_AT = 18;
const NAME_AT = 19;
const KINDS: Readonly<Record<number, EntryKind>> = {
  0: "unknown",
  4: "folder",
  8: "file",
  10: "link",
};

function load() {
  const { symbols: native } = dlopen("libc.so.6", symbols);
  // The address belongs to this thread, which makes every call here.
  const errno = new Int32Array(toArrayBuffer(native.__errno_location()!, 0, 4));
  return { ...native, errno };
}

let loaded: ReturnType<typeof load> | undefined;
const native = () => (loaded ??= load());

class NativeReader implements FolderReader {
  constructor(private stream: Address | null) {}

  async next(limit: number): Promise<FolderEntry[]> {
    const entries: FolderEntry[] = [];
    while (this.stream && entries.length < limit) {
      const entry = this.entry(this.stream);
      if (!entry) break;
      const name = new CString(entry, NAME_AT).toString();
      if (name === "." || name === "..") continue;
      entries.push({ name, kind: KINDS[ffiRead.u8(entry, TYPE_AT)] ?? "special" });
    }
    return entries;
  }

  /** The next raw entry; null at the end. Only `errno` tells that from a failure. */
  private entry(stream: Address): Address | null {
    const { readdir, errno } = native();
    // The runtime may have set it in between; a real failure is there again.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      errno[0] = 0;
      const entry = readdir(stream);
      if (entry) return entry;
      if (errno[0] === 0) return null;
    }
    throw fatal("unreadable", "The folder could not be read.");
  }

  async close(): Promise<void> {
    if (this.stream) native().closedir(this.stream);
    this.stream = null;
  }
}

const kindOf = (entry: Dirent): EntryKind =>
  entry.isSymbolicLink()
    ? "link"
    : entry.isDirectory()
      ? "folder"
      : entry.isFile()
        ? "file"
        : "special";

/** Opens the folder `segments` below the real path `root`, without following a link. */
export async function readFolder(root: string, segments: readonly string[]): Promise<FolderReader> {
  if (process.platform === "linux") {
    const fd = PinnedFolder.open(root, segments, false).detach();
    const stream = native().fdopendir(fd);
    if (stream) return new NativeReader(stream);
    closeSync(fd);
    throw fatal("unreadable", "The folder could not be read.");
  }
  const location = path.join(root, ...segments);
  if ((await fs.realpath(location)) !== location)
    throw fatal("path-changed", "A folder on the way changed or is a link.");
  const folder = await fs.opendir(location);
  return {
    async next(limit) {
      const entries: FolderEntry[] = [];
      while (entries.length < limit) {
        const entry = await folder.read();
        if (!entry) break;
        entries.push({ name: entry.name, kind: kindOf(entry) });
      }
      return entries;
    },
    close: () => folder.close(),
  };
}
