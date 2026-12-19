import { dlopen, FFIType } from "bun:ffi";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { pinReadDirectory } from "../path-safety.js";

const darwin = process.platform === "darwin";
const PAGE_ENTRIES = 128;
/** A listing that takes longer (a hung network mount) is refused, never awaited forever. */
export const DIRECTORY_LIST_TIMEOUT_MS = 20_000;

/**
 * Collects one page from a directory reader. Self-contained so the worker can
 * embed its source: it must not reference anything outside its parameters.
 * `api.read()` answers an entry or null; null with a non-zero errno is a
 * failed read, never the end of the directory. The reader is always closed.
 */
const COLLECT_PAGE_SOURCE = String.raw`function collectPage(api, offset, limit) {
  try {
    const entries = [];
    let index = 0;
    for (;;) {
      api.clearErrno();
      const entry = api.read();
      if (!entry) {
        const errno = api.errno();
        return errno === 0 ? { entries, more: false } : { error: errno };
      }
      if (entry.name === "." || entry.name === "..") continue;
      if (index++ < offset) continue;
      if (entries.length === limit) return { entries, more: true };
      entries.push(entry);
    }
  } finally {
    api.close();
  }
}`;

export type DirectoryReader = {
  read(): { name: string; type: number } | null;
  errno(): number;
  clearErrno(): void;
  close(): void;
};
export type CollectedPage =
  { entries: { name: string; type: number }[]; more: boolean } | { error: number };

/** The page collector the worker runs, exposed for tests with a scripted reader. */
export const collectPage = new Function(`${COLLECT_PAGE_SOURCE}; return collectPage;`)() as (
  api: DirectoryReader,
  offset: number,
  limit: number,
) => CollectedPage;

// The worker owns the duplicated descriptor: fdopendir adopts it and closedir
// releases it. libc's readdir blocks in the kernel, so it runs off the event
// loop. 64-bit struct dirent: Darwin has a two-byte d_namlen before d_type,
// Linux (glibc dirent64) has d_type directly after d_reclen. d_name follows.
const WORKER_SOURCE = String.raw`
const { dlopen, FFIType, CString, read, toArrayBuffer } = require("bun:ffi");
${COLLECT_PAGE_SOURCE}
self.onmessage = (event) => {
  const { fd, offset, limit } = event.data;
  const darwin = process.platform === "darwin";
  const suffix = darwin && process.arch === "x64" ? "$INODE64" : "";
  const errnoName = darwin ? "__error" : "__errno_location";
  let lib;
  try {
    lib = dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      ["fdopendir" + suffix]: { args: [FFIType.i32], returns: FFIType.ptr },
      ["readdir" + suffix]: { args: [FFIType.ptr], returns: FFIType.ptr },
      closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
      [errnoName]: { args: [], returns: FFIType.ptr },
    }).symbols;
  } catch {
    self.postMessage({ error: -1 });
    return;
  }
  const dir = lib["fdopendir" + suffix](fd);
  if (!dir) {
    lib.close(fd);
    self.postMessage({ error: -1 });
    return;
  }
  const errnoCell = new Int32Array(toArrayBuffer(lib[errnoName](), 0, 4));
  const typeOffset = darwin ? 20 : 18;
  self.postMessage(
    collectPage(
      {
        read() {
          const entry = lib["readdir" + suffix](dir);
          if (!entry) return null;
          return {
            name: new CString(entry, typeOffset + 1).toString(),
            type: read.u8(entry, typeOffset),
          };
        },
        errno: () => errnoCell[0],
        clearErrno() {
          errnoCell[0] = 0;
        },
        close: () => lib.closedir(dir),
      },
      offset,
      limit,
    ),
  );
};
`;

let workerUrl: string | null = null;
let dupApi: ReturnType<typeof loadDup> | undefined;

function loadDup() {
  return dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    dup: { args: [FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  }).symbols;
}

/** Runs one page collection in a short-lived worker that owns `fd`. */
export type PageCollector = (
  fd: number,
  offset: number,
  limit: number,
  timeoutMs: number,
) => Promise<CollectedPage>;

const workerCollector: PageCollector = (fd, offset, limit, timeoutMs) => {
  let worker: Worker;
  try {
    workerUrl ??= URL.createObjectURL(
      new Blob([WORKER_SOURCE], { type: "application/javascript" }),
    );
    worker = new Worker(workerUrl);
  } catch (error) {
    (dupApi ??= loadDup()).close(fd);
    throw error;
  }
  (worker as Worker & { unref?: () => void }).unref?.();
  const { promise, resolve, reject } = Promise.withResolvers<CollectedPage>();
  // A worker stuck in a hung mount keeps its thread and the duplicated
  // descriptor until the kernel answers; the request itself is refused.
  const timer = setTimeout(() => reject(new Error("Directory listing timed out")), timeoutMs);
  worker.onmessage = (event: MessageEvent<CollectedPage>) => resolve(event.data);
  worker.onerror = (event) => {
    event.preventDefault?.();
    reject(new Error("Directory listing failed"));
  };
  worker.postMessage({ fd, offset, limit });
  return promise.finally(() => {
    clearTimeout(timer);
    worker.terminate();
  });
};

/** Classify an entry whose d_type the filesystem left unknown, without following links. */
async function kindOf(target: string, name: string, type: number) {
  if (type === 4) return "directory" as const;
  if (type === 8) return "file" as const;
  if (type !== 0) return "other" as const;
  const stats = await lstat(path.join(target, name)).catch(() => null);
  return stats?.isDirectory() ? "directory" : stats?.isFile() ? "file" : "other";
}

/**
 * One page of a pinned directory. `entryBudgetBytes` bounds the entries'
 * serialised JSON (the tool result has a size budget), so a page can end
 * early; it always holds at least one entry.
 */
export async function listDirectory(
  target: string,
  offset: number,
  entryBudgetBytes = Number.POSITIVE_INFINITY,
  collect: PageCollector = workerCollector,
) {
  const handle = await pinReadDirectory(target);
  let page: CollectedPage;
  try {
    const fd = (dupApi ??= loadDup()).dup(handle.fd);
    if (fd < 0) throw new Error("Cannot duplicate directory");
    // The collector owns fd from here and closes it on every path.
    page = await collect(fd, offset, PAGE_ENTRIES, DIRECTORY_LIST_TIMEOUT_MS);
  } finally {
    await handle.close();
  }
  if ("error" in page) throw new Error("Cannot read directory");
  const entries: { name: string; kind: "file" | "directory" | "other" }[] = [];
  let bytes = 0;
  for (const entry of page.entries) {
    const next = { name: entry.name, kind: await kindOf(target, entry.name, entry.type) };
    const cost = Buffer.byteLength(JSON.stringify(next)) + 1;
    if (entries.length > 0 && bytes + cost > entryBudgetBytes) break;
    bytes += cost;
    entries.push(next);
  }
  const more = page.more || entries.length < page.entries.length;
  return { entries, nextOffset: more ? offset + entries.length : null };
}
