import { type Pointer, CString, dlopen, FFIType, read } from "bun:ffi";
import { setImmediate } from "node:timers/promises";
import { pinReadDirectory } from "../path-safety.js";

const darwin = process.platform === "darwin";
const suffix = darwin && process.arch === "x64" ? "$INODE64" : "";
const openName = `fdopendir${suffix}` as const;
const readName = `readdir${suffix}` as const;
const PAGE_ENTRIES = 128;

// macOS rejects opendir("/dev/fd/N") with ENOTDIR. Hand a duplicate of the
// pinned directory to libc instead. Neither platform reopens the pathname.
function directoryApi() {
  return dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    dup: { args: [FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    [openName]: { args: [FFIType.i32], returns: FFIType.ptr },
    [readName]: { args: [FFIType.ptr], returns: FFIType.ptr },
    closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
}
let api: ReturnType<typeof directoryApi> | undefined;

export async function listDirectory(target: string, offset: number) {
  const handle = await pinReadDirectory(target);
  try {
    const lib = (api ??= directoryApi()).symbols;
    const fd = lib.dup(handle.fd);
    if (fd < 0) throw new Error("Cannot duplicate directory");
    const dir = lib[openName]!(fd) as Pointer | null;
    if (!dir) {
      lib.close(fd);
      throw new Error("Cannot open directory");
    }
    try {
      const entries = [];
      let index = 0;
      // 64-bit struct dirent: Darwin has a two-byte d_namlen before
      // d_type, Linux has d_type directly after d_reclen. d_name follows.
      const typeOffset = darwin ? 20 : 18;
      for (;;) {
        const entry = lib[readName]!(dir) as Pointer | null;
        if (!entry) return { entries, nextOffset: null };
        const name = new CString(entry, typeOffset + 1).toString();
        if (name === "." || name === "..") continue;
        if (index++ < offset) {
          // Scanning to a late page must not stall other backend work.
          if (index % 512 === 0) await setImmediate();
          continue;
        }
        if (entries.length === PAGE_ENTRIES)
          return { entries, nextOffset: offset + entries.length };
        const type = read.u8(entry, typeOffset);
        const kind = type === 4 ? "directory" : type === 8 ? "file" : "other";
        entries.push({ name, kind } as const);
      }
    } finally {
      lib.closedir(dir);
    }
  } finally {
    await handle.close();
  }
}
