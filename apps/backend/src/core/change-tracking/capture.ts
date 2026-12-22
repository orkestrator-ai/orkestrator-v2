/**
 * Raw-byte worktree capture into the backend object store.
 *
 * A capture is a sequential observation, not an atomic filesystem snapshot:
 * every file is lstat'ed, read and lstat'ed again, and the inventory is listed
 * before and after the pass. On the host, a file whose stamp matches a settled
 * stat-cache entry is only stat'ed (see {@link StatCacheEntry}). A file that changed while it was read is retried
 * once and otherwise recorded as unstable; the result then says
 * `changed-during-capture` rather than pretending to be a point-in-time image.
 *
 * Candidates are the union of the previous capture's paths, the index and
 * eligible untracked files, so a new ignore rule cannot hide a tracked path
 * that the history still owes. Bytes are hashed exactly as read — no Git
 * filter, attribute, hook or fsmonitor runs. Git is used only to list paths,
 * with `core.fsmonitor` disabled.
 *
 * The same capture policy runs for a host worktree (in process) and for a
 * container (a bounded helper executed beside the files, which hashes in
 * place so only missing blobs cross the boundary).
 */

import { lstat } from "node:fs/promises";
import path from "node:path";
import { CaptureError, captureErrorReason } from "./capture-error.js";
import { confinedRead, validCapturePath } from "./confined-read.js";
import { HARDENED_GIT_CONFIG } from "../git/index.js";
import { CommandFailedError, runCommandBuffer } from "../shell.js";
import { objectId, type ObjectStore } from "./object-store.js";
import { STAT_SETTLE_WINDOW_MS, statSettled, statStamp } from "../stat-stamp.js";

export { STAT_SETTLE_WINDOW_MS };

/** Git tree kinds supported by manifest v1. */
export type ManifestMode = "100644" | "100755" | "120000" | "160000";

export interface ManifestEntry {
  /** Encoded path id (see {@link encodePath}). */
  readonly p: string;
  readonly m: ManifestMode;
  /** Blob id, or the gitlink commit for mode 160000. */
  readonly o: string;
  readonly s: number;
  /** Tracked in the index at capture time. */
  readonly t: 0 | 1;
}

export interface ManifestOmission {
  readonly p: string;
  readonly reason:
    "too-large" | "unreadable" | "capture-byte-budget" | "inventory-limit" | "unsupported-kind";
  readonly size: number | null;
  /** size:mtime:ctime:ino, to notice changes between omitted endpoints. */
  readonly stamp: string | null;
}

/**
 * Immutable: readers share one parsed copy through the manifest cache, which
 * also deep-freezes it. `entries` and `omitted` are in {@link comparePathIds}
 * order, as every stored manifest has been.
 */
export interface Manifest {
  readonly v: 1;
  readonly root: string;
  readonly entries: readonly ManifestEntry[];
  readonly omitted: readonly ManifestOmission[];
  readonly unstable: readonly string[];
}

export interface CaptureLimits {
  maxCandidates: number;
  maxFileBytes: number;
  maxCaptureBytes: number;
  readers: number;
  stableReadAttempts: number;
}

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = {
  maxCandidates: 100_000,
  maxFileBytes: 16 * 1024 * 1024,
  maxCaptureBytes: 256 * 1024 * 1024,
  readers: 8,
  stableReadAttempts: 2,
};

/**
 * What the previous capture learnt about one path. `settled` records that the
 * file's mtime and ctime were already {@link STAT_SETTLE_WINDOW_MS} old when
 * it was read, so a later write must move the stamp; only then may a capture
 * reuse `oid` without reading the file again.
 */
export interface StatCacheEntry {
  stamp: string;
  oid: string;
  mode: ManifestMode;
  settled?: boolean;
}

export const MANIFEST_POLICY_ID = "raw-bytes-v1/manifest-v1";
export const OBJECT_FORMAT = "git-loose-sha1+manifest-json-v1";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const utf8 = new TextDecoder("utf-8", { fatal: true });
const lossy = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

/** Reversible path id: `u:` + UTF-8 text, or `b:` + base64 for other bytes. */
export function encodePath(bytes: Uint8Array): string {
  try {
    const text = utf8.decode(bytes);
    if (!text.includes("\0")) return `u:${text}`;
  } catch {
    // Not valid UTF-8: keep the bytes.
  }
  return `b:${Buffer.from(bytes).toString("base64")}`;
}

export function decodePath(id: string): Uint8Array {
  if (id.startsWith("u:")) return encoder.encode(id.slice(2));
  if (id.startsWith("b:")) return new Uint8Array(Buffer.from(id.slice(2), "base64"));
  return encoder.encode(id);
}

/** Display spelling; non-UTF-8 bytes become replacement characters. */
export function displayPath(id: string): string {
  if (id.startsWith("u:")) return id.slice(2);
  return lossy.decode(decodePath(id));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

function comparePathIds(left: string, right: string): number {
  return compareBytes(decodePath(left), decodePath(right));
}

/**
 * The manifest entry for a path, by binary search over the path's bytes, which
 * is the order entries are stored in (UTF-16 order differs for astral paths).
 * With `blob`, only an entry holding that object matches.
 */
export function findManifestEntry(
  entries: readonly ManifestEntry[],
  pathId: string,
  blob?: string | null,
): ManifestEntry | null {
  const target = decodePath(pathId);
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareBytes(decodePath(entries[middle]!.p), target) < 0) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.p === pathId && (!blob || entry.o === blob)) return entry;
    if (compareBytes(decodePath(entry.p), target) !== 0) return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Executors
// ---------------------------------------------------------------------------

export interface InventoryRecord {
  pathId: string;
  tracked: boolean;
  /** Index gitlink commit, for submodules. */
  gitlink?: string;
}

export interface Inventory {
  records: InventoryRecord[];
  truncated: boolean;
  /** HEAD at listing time, when the worktree is a Git checkout. */
  head: string | null;
}

export type ReadRecord =
  | { pathId: string; kind: "missing" }
  | {
      pathId: string;
      kind: "file" | "symlink";
      mode: ManifestMode;
      size: number;
      stamp: string;
      oid: string;
      /** Bytes, when transferred; absent when only the hash crossed. */
      bytes?: Uint8Array;
      stable: boolean;
      /**
       * Timestamps were older than the settle window when read. A container
       * helper also requires a sub-second mtime (a coarse one is never trusted).
       */
      settled?: boolean;
      metadataReused?: boolean;
    }
  | {
      pathId: string;
      kind: "omitted";
      reason: ManifestOmission["reason"];
      size: number | null;
      stamp: string | null;
    };

export interface CaptureExecutor {
  readonly kind: "host-worker" | "container-worker";
  /** Stable runtime identity for logs and routing (never a content value). */
  readonly label: string;
  /** Paths per describe call; read it through {@link describeBatchSize}. */
  readonly describeBatch?: number;
  inventory(limits: CaptureLimits, signal: AbortSignal): Promise<Inventory>;
  /** Hold one reuse policy across all describe batches of a capture. */
  beginDescribe?(statCache?: ReadonlyMap<string, StatCacheEntry>): {
    statCache: ReadonlyMap<string, StatCacheEntry> | undefined;
    verified(cache: ReadonlyMap<string, StatCacheEntry>): void;
  };
  /** Stat, hash (and for the host, read) the given paths. */
  describe(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
    statCache?: ReadonlyMap<string, StatCacheEntry>,
  ): Promise<ReadRecord[]>;
  /** Transfer bytes for records whose blobs are missing from the store. */
  fetch(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
    sizes?: ReadonlyMap<string, number>,
  ): Promise<ReadRecord[]>;
  /**
   * Whether every one of these worktree-relative paths is Git-ignored and
   * neither {@link inventory} would list it nor anything below it. Absent
   * where the runtime cannot answer cheaply (a container), which callers read
   * as "no". Rejects when Git cannot answer; callers read that as "no" too.
   */
  ignoredAndUnlisted?(paths: readonly string[], signal: AbortSignal): Promise<boolean>;
}

/** Output beyond which {@link HostCaptureExecutor.ignoredAndUnlisted} gives up. */
const IGNORED_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const IGNORED_PROBE_TIMEOUT_MS = 5_000;

/** Git invocation hardened against repository-configured programs. */
export const SAFE_GIT_CONFIG = [...HARDENED_GIT_CONFIG, "-c", "core.untrackedCache=false"];

function splitNulBuffer(buffer: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index++) {
    if (buffer[index] === 0) {
      if (index > start) parts.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

/** Parse `git ls-files -z -s` (`<mode> <oid> <stage>\t<path>`). */
export function parseLsFilesStage(
  output: Buffer,
): Array<{ path: Buffer; mode: string; oid: string; stage: number }> {
  const records: Array<{ path: Buffer; mode: string; oid: string; stage: number }> = [];
  for (const record of splitNulBuffer(output)) {
    const tab = record.indexOf(0x09);
    if (tab < 0) continue;
    const [mode, oid, stage] = record.subarray(0, tab).toString("latin1").split(" ");
    if (!mode || !oid) continue;
    records.push({ path: record.subarray(tab + 1), mode, oid, stage: Number(stage ?? 0) });
  }
  return records;
}

export class HostCaptureExecutor implements CaptureExecutor {
  readonly kind = "host-worker" as const;
  readonly label: string;
  /** Files read and hashed, and files whose settled stamp was reused unread. */
  readonly reads = { contentRead: 0, stampReused: 0 };

  constructor(
    private readonly root: string,
    private readonly settleWindowMs = STAT_SETTLE_WINDOW_MS,
  ) {
    this.label = `host:${root}`;
  }

  private git(
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
    bounds: { maxOutputBytes?: number; stdin?: string } = {},
  ) {
    return runCommandBuffer("git", [...SAFE_GIT_CONFIG, ...args], {
      cwd: this.root,
      signal,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      timeoutMs,
      ...bounds,
    });
  }

  /**
   * Two short Git processes, in parallel, using the same rules as
   * {@link inventory}:
   *
   * - `check-ignore` must report every path as ignored. It does not stat, so a
   *   directory is spelt with a trailing slash for a `dist/` rule to match.
   *   It never reports a path in the index, and refuses one inside a
   *   submodule.
   * - `ls-files --cached --others --exclude-standard` over the paths as
   *   literal pathspecs must list nothing: no tracked file (present or
   *   deleted) and no visible untracked file at or below any of them, which
   *   catches a tracked file under an ignored directory and a rule that
   *   un-ignores part of one (`build/*` with `!build/keep.txt`).
   *
   * Exit status 1 from `check-ignore` (nothing ignored), a Git error, a
   * timeout or output past a small bound rejects.
   */
  async ignoredAndUnlisted(paths: readonly string[], signal: AbortSignal): Promise<boolean> {
    const spelled = await Promise.all(
      paths.map(async (name) =>
        (await lstat(path.join(this.root, name)).catch(() => null))?.isDirectory()
          ? `${name}/`
          : name,
      ),
    );
    const bounds = { maxOutputBytes: IGNORED_PROBE_MAX_OUTPUT_BYTES };
    const [ignored, listed] = await Promise.all([
      this.git(["check-ignore", "-z", "--stdin"], IGNORED_PROBE_TIMEOUT_MS, signal, {
        ...bounds,
        stdin: spelled.map((name) => `${name}\0`).join(""),
      }),
      this.git(
        [
          "--literal-pathspecs",
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          ...paths,
        ],
        IGNORED_PROBE_TIMEOUT_MS,
        signal,
        bounds,
      ),
    ]);
    if (listed.stdout.length > 0) return false;
    const reported = new Set(splitNulBuffer(ignored.stdout).map((name) => name.toString("utf8")));
    return spelled.every((name) => reported.has(name));
  }

  async inventory(limits: CaptureLimits, signal?: AbortSignal): Promise<Inventory> {
    const [staged, untracked, head] = await Promise.all([
      this.git(["ls-files", "-z", "-s"], 30_000, signal),
      this.git(["ls-files", "-z", "--others", "--exclude-standard"], 30_000, signal),
      this.git(["rev-parse", "--verify", "-q", "HEAD"], 10_000, signal).then(
        (result) => result.stdout.toString().trim() || null,
        () => null,
      ),
    ]);
    const byPath = new Map<string, InventoryRecord>();
    for (const entry of parseLsFilesStage(staged.stdout)) {
      const pathId = encodePath(entry.path);
      if (byPath.has(pathId)) continue; // conflict stages share one path
      byPath.set(pathId, {
        pathId,
        tracked: true,
        ...(entry.mode === "160000" ? { gitlink: entry.oid } : {}),
      });
    }
    for (const path of splitNulBuffer(untracked.stdout)) {
      const pathId = encodePath(path);
      if (!byPath.has(pathId)) byPath.set(pathId, { pathId, tracked: false });
    }
    const records = [...byPath.values()];
    const truncated = records.length > limits.maxCandidates;
    return {
      records: truncated ? records.slice(0, limits.maxCandidates) : records,
      truncated,
      head,
    };
  }

  async describe(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
    statCache?: ReadonlyMap<string, StatCacheEntry>,
  ): Promise<ReadRecord[]> {
    return mapBounded(pathIds, limits.readers, signal, (pathId) =>
      this.readOne(pathId, limits, statCache, signal),
    );
  }

  fetch(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
  ): Promise<ReadRecord[]> {
    return mapBounded(pathIds, limits.readers, signal, (pathId) =>
      this.readOne(pathId, limits, undefined, signal),
    );
  }

  private async readOne(
    pathId: string,
    limits: CaptureLimits,
    statCache?: ReadonlyMap<string, StatCacheEntry>,
    signal?: AbortSignal,
  ): Promise<ReadRecord> {
    if (!validCapturePath(decodePath(pathId)))
      return { pathId, kind: "omitted", reason: "unreadable", size: null, stamp: null };
    const cached = statCache?.get(pathId);
    // ST-1: a settled entry whose stamp still matches is not read or hashed.
    const skipRead = cached?.settled
      ? (info: { size: number; mtimeMs: number; ctimeMs: number; ino: number }) =>
          statStamp(info) === cached.stamp
      : undefined;
    for (let attempt = 0; attempt < limits.stableReadAttempts; attempt++) {
      try {
        const readAt = Date.now();
        const read = await confinedRead(
          this.root,
          decodePath(pathId),
          limits.maxFileBytes,
          signal,
          {
            skipRead,
          },
        );
        if (read.skipped) {
          this.reads.stampReused++;
          return {
            pathId,
            kind: "file",
            mode: read.info.mode & 0o111 ? "100755" : "100644",
            size: read.info.size,
            stamp: cached!.stamp,
            oid: cached!.oid,
            stable: true,
            settled: true,
            metadataReused: true,
          };
        }
        this.reads.contentRead++;
        const { bytes, info, after, symlink } = read;
        const stamp = info ? statStamp(info) : `symlink:${objectId("blob", bytes)}`;
        const stable =
          !info || (!!after && statStamp(after) === stamp && bytes.length === info.size);
        if (!stable && attempt + 1 < limits.stableReadAttempts) continue;
        return {
          pathId,
          kind: symlink ? "symlink" : "file",
          mode: symlink ? "120000" : info!.mode & 0o111 ? "100755" : "100644",
          size: bytes.length,
          stamp,
          oid: objectId("blob", bytes),
          ...(cached?.stamp === stamp ? {} : { bytes }),
          stable,
          settled: !!info && stable && statSettled(info, readAt, this.settleWindowMs),
        };
      } catch (error) {
        if (signal?.aborted) throw new CaptureError("capture-timeout");
        const reason = captureErrorReason(error);
        if (reason === "capture-file-missing") return { pathId, kind: "missing" };
        return {
          pathId,
          kind: "omitted",
          reason: reason === "capture-file-too-large" ? "too-large" : "unreadable",
          size: null,
          stamp: null,
        };
      }
    }
    return { pathId, kind: "omitted", reason: "unreadable", size: null, stamp: null };
  }
}

/**
 * Helper run inside a container with `node -e`. Modes:
 *   inventory               → JSON {records, truncated, head}
 *   describe <base64 list>  → JSON lines of stat + blob hash (no bytes)
 *   fetch <base64 list>     → JSON lines including base64 bytes
 * Paths arrive base64-encoded on stdin, NUL separated. A `describe` record
 * may carry the path's previous settled stat stamp and blob id
 * (`<base64> <stamp> <oid>`): a regular file whose stamp still matches is
 * answered with that id unread (`ru`), as the host executor does (efficiency
 * plan 3003, S-8). Every read reports whether its stamp settled (`se`): its
 * timestamps were older than the settle window (argv 7) and its mtime has a
 * sub-second part, since a whole-second mtime may come from a filesystem
 * whose timestamps are too coarse to tell two writes apart.
 *
 * The helper travels with every `docker exec`, so no image capability gates
 * it: an older image runs this same script.
 */
export const CONTAINER_CAPTURE_HELPER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const root = path.resolve(process.argv[1]);
const rootInfo = fs.lstatSync(root);
if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("unsafe-root");
const pinRoot = () => { process.chdir(root); const pinned = fs.statSync("."); if (pinned.dev !== rootInfo.dev || pinned.ino !== rootInfo.ino) throw new Error("unsafe-root"); };
pinRoot();
const mode = process.argv[2];
const maxFile = Number(process.argv[3]);
const maxCandidates = Number(process.argv[4]);
const attempts = Number(process.argv[5]) || 2;
let remaining = Number(process.argv[6]) || 0;
const settleWindow = process.argv[7] === undefined ? -1 : Number(process.argv[7]);
const settledStamp = (s, at) => settleWindow >= 0 && s.mtimeMs % 1000 !== 0 && at - Math.max(s.mtimeMs, s.ctimeMs) >= settleWindow;
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const git = (args) => cp.execFileSync("git", ["-c","core.fsmonitor=false","-c","core.untrackedCache=false","-c","core.hooksPath=/dev/null", ...args], { cwd: ".", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 256 * 1024 * 1024 });
const split = (buffer) => { const parts = []; let start = 0; for (let i = 0; i < buffer.length; i++) { if (buffer[i] === 0) { if (i > start) parts.push(buffer.subarray(start, i)); start = i + 1; } } if (start < buffer.length) parts.push(buffer.subarray(start)); return parts; };
const stamp = (s) => s.size + ":" + Math.trunc(s.mtimeMs * 1000) + ":" + Math.trunc(s.ctimeMs * 1000) + ":" + s.ino;
const blobId = (bytes) => crypto.createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
if (mode === "inventory") {
  const seen = new Map();
  for (const record of split(git(["ls-files", "-z", "-s"]))) {
    const tab = record.indexOf(9); if (tab < 0) continue;
    const [m, oid] = record.subarray(0, tab).toString("latin1").split(" ");
    const p = record.subarray(tab + 1).toString("base64");
    if (!seen.has(p)) seen.set(p, { p, t: 1, g: m === "160000" ? oid : undefined });
  }
  for (const record of split(git(["ls-files", "-z", "--others", "--exclude-standard"]))) {
    const p = record.toString("base64"); if (!seen.has(p)) seen.set(p, { p, t: 0 });
  }
  let head = null; try { head = git(["rev-parse", "--verify", "-q", "HEAD"]).toString().trim() || null; } catch {}
  const records = [...seen.values()];
  out({ records: records.slice(0, maxCandidates), truncated: records.length > maxCandidates, head });
} else {
  const input = fs.readFileSync(0);
  for (const encoded of split(input)) {
    const [p, known, knownOid] = encoded.toString("latin1").split(" ");
    const rawPath = Buffer.from(p, "base64");
    const text = rawPath.toString("latin1");
    const parts = text.split("/");
    if (!text || text.includes("\0") || text.includes("\\") || /^[A-Za-z]:/.test(text) || parts.some(x => !x || x === "." || x === ".." || x.toLowerCase() === ".git")) { out({ p, k: "omitted", r: "unreadable" }); continue; }
    const file = Buffer.from(parts.pop(), "latin1");
    try {
      pinRoot();
      for (const part of parts) {
        const component = Buffer.from(part, "latin1");
        // process.chdir takes a string only: a directory whose name is not UTF-8 is not entered.
        const directory = component.toString("utf8");
        if (!Buffer.from(directory, "utf8").equals(component)) throw new Error("ancestor");
        const before = fs.lstatSync(component);
        if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("ancestor");
        process.chdir(directory);
        const pinned = fs.statSync(".");
        if (before.dev !== pinned.dev || before.ino !== pinned.ino) throw new Error("ancestor");
      }
    } catch (e) { out(e.code === "ENOENT" ? { p, k: "missing" } : { p, k: "omitted", r: "unreadable" }); continue; }
    const maxRead = mode === "fetch" ? Math.min(maxFile, remaining) : maxFile;
    let result = null;
    for (let attempt = 0; attempt < attempts && !result; attempt++) {
      let before; try { before = fs.lstatSync(file); } catch { result = { p, k: "missing" }; break; }
      if (before.isSymbolicLink()) {
        let target; try { target = fs.readlinkSync(file, { encoding: "buffer" }); } catch { result = { p, k: "omitted", r: "unreadable" }; break; }
        if (target.length > maxRead) { result = { p, k: "omitted", r: maxRead < maxFile ? "capture-byte-budget" : "too-large", s: target.length }; break; }
        let after = null; try { after = fs.lstatSync(file); } catch {}
        const stable = !!after && stamp(after) === stamp(before);
        if (!stable && attempt + 1 < attempts) continue;
        result = { p, k: "symlink", m: "120000", s: target.length, st: stamp(before), o: blobId(target), ok: stable, b: mode === "fetch" ? target.toString("base64") : undefined };
        break;
      }
      if (!before.isFile()) { result = { p, k: "omitted", r: "unsupported-kind", st: stamp(before) }; break; }
      if (before.size > maxRead) { result = { p, k: "omitted", r: maxRead < maxFile ? "capture-byte-budget" : "too-large", s: before.size, st: stamp(before) }; break; }
      if (mode === "describe" && known && knownOid && stamp(before) === known) { result = { p, k: "file", m: (before.mode & 0o111) ? "100755" : "100644", s: before.size, st: known, o: knownOid, ok: true, se: 1, ru: 1 }; break; }
      const readAt = Date.now();
      let bytes; try { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); try { const info = fs.fstatSync(fd); if (!info.isFile() || info.size > maxRead) throw new Error("size"); const buffer = Buffer.alloc(Math.min(info.size + 1, maxRead + 1)); let n = 0; while(n < buffer.length) { const count = fs.readSync(fd, buffer, n, buffer.length - n, null); if (!count) break; n += count; } if (n > maxRead) throw new Error("size"); bytes = buffer.subarray(0, n); } finally { fs.closeSync(fd); } } catch { result = { p, k: "omitted", r: "unreadable", s: before.size, st: stamp(before) }; break; }
      let after = null; try { after = fs.lstatSync(file); } catch {}
      const stable = !!after && stamp(after) === stamp(before) && bytes.length === before.size;
      if (!stable && attempt + 1 < attempts) continue;
      result = { p, k: "file", m: (before.mode & 0o111) ? "100755" : "100644", s: bytes.length, st: stamp(before), o: blobId(bytes), ok: stable, se: stable && settledStamp(before, readAt) ? 1 : undefined, b: mode === "fetch" ? bytes.toString("base64") : undefined };
    }
    if (result && result.b !== undefined) remaining -= result.s;
    out(result || { p, k: "omitted", r: "unreadable" });
  }
}
`;

/** A stat stamp (`size:mtimeUs:ctimeUs:ino`) and a blob id, as a describe record carries them. */
const STAMP = /^\d+:-?\d+:-?\d+:\d+$/;
const OID = /^[0-9a-f]{40,64}$/;

/** Paths per helper invocation; bounded so stdout stays under the 50 MiB cap. */
const CONTAINER_DESCRIBE_BATCH = 5_000;

/** The batch size, refusing one a batch loop could not advance by or that is over the cap. */
function checkedDescribeBatch(size: number = CONTAINER_DESCRIBE_BATCH): number {
  if (Number.isInteger(size) && size >= 1 && size <= CONTAINER_DESCRIBE_BATCH) return size;
  throw new RangeError(
    `describeBatch must be an integer from 1 to ${CONTAINER_DESCRIBE_BATCH}; got ${size}`,
  );
}

/** How many paths one describe call to `executor` takes. Throws a RangeError for an invalid size. */
export function describeBatchSize(executor: CaptureExecutor): number {
  if (executor.kind === "host-worker") return 1;
  return checkedDescribeBatch(executor.describeBatch);
}

const CONTAINER_FETCH_BATCH_BYTES = 24 * 1024 * 1024;

/**
 * How long a container executor trusts settled stat stamps before one capture
 * hashes every file again. Stamps in a container's filesystem (a bind mount,
 * overlayfs) are trusted the way the host's are; the periodic full hash bounds
 * how long a write that kept its stamp could go unseen.
 */
export const CONTAINER_FULL_HASH_INTERVAL_MS = 10 * 60_000;

export class ContainerCaptureExecutor implements CaptureExecutor {
  readonly kind = "container-worker" as const;
  readonly label: string;
  readonly describeBatch: number;
  /**
   * Files the describe step read and hashed in the container, and files
   * whose settled stamp it reused unread. Byte transfers (`fetch`) are not counted.
   */
  readonly reads = { contentRead: 0, stampReused: 0 };
  /** When a describe last hashed every file (trusted no stamp). */
  // A rejected capture never changes the verification age of the previous cache.
  private readonly verifiedAt = new WeakMap<ReadonlyMap<string, StatCacheEntry>, number>();

  constructor(
    private readonly containerId: string,
    private readonly root = "/workspace",
    private readonly options: {
      settleWindowMs?: number;
      fullHashIntervalMs?: number;
      now?: () => number;
      /** Tests lower it to cross a batch boundary with a few files. */
      describeBatch?: number;
    } = {},
  ) {
    this.label = `container:${containerId}`;
    this.describeBatch = checkedDescribeBatch(options.describeBatch);
  }

  private async helper(
    mode: string,
    limits: CaptureLimits,
    stdin: Buffer | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    try {
      const result = await runCommandBuffer(
        "docker",
        [
          "exec",
          ...(stdin ? ["-i"] : []),
          this.containerId,
          "node",
          "-e",
          CONTAINER_CAPTURE_HELPER,
          "--",
          this.root,
          mode,
          String(limits.maxFileBytes),
          String(limits.maxCandidates),
          String(limits.stableReadAttempts),
          String(limits.maxCaptureBytes),
          String(this.options.settleWindowMs ?? STAT_SETTLE_WINDOW_MS),
        ],
        { ...(stdin ? { stdin } : {}), timeoutMs, signal },
      );
      return result.stdout.toString("utf8");
    } catch (error) {
      if (error instanceof CommandFailedError && error.timedOut)
        throw new CaptureError("capture-timeout");
      throw new CaptureError("capture-executor-unavailable");
    }
  }

  async inventory(limits: CaptureLimits, signal?: AbortSignal): Promise<Inventory> {
    const parsed = JSON.parse(
      await this.helper("inventory", limits, undefined, 60_000, signal),
    ) as {
      records: Array<{ p: string; t: 0 | 1; g?: string }>;
      truncated: boolean;
      head: string | null;
    };
    return {
      records: parsed.records.map((record) => ({
        pathId: encodePath(Buffer.from(record.p, "base64")),
        tracked: record.t === 1,
        ...(record.g ? { gitlink: record.g } : {}),
      })),
      truncated: parsed.truncated,
      head: parsed.head,
    };
  }

  private input(
    pathIds: readonly string[],
    statCache?: ReadonlyMap<string, StatCacheEntry>,
  ): Buffer {
    return Buffer.concat(
      pathIds.map((id) => {
        const cached = statCache?.get(id);
        // Only a settled regular file's stamp may stand in for its content.
        const known =
          cached?.settled &&
          cached.mode !== "120000" &&
          STAMP.test(cached.stamp) &&
          OID.test(cached.oid)
            ? ` ${cached.stamp} ${cached.oid}`
            : "";
        return Buffer.concat([
          Buffer.from(Buffer.from(decodePath(id)).toString("base64") + known, "latin1"),
          Buffer.from([0]),
        ]);
      }),
    );
  }

  private parse(output: string, counted = false): ReadRecord[] {
    const records: ReadRecord[] = [];
    for (const line of output.split("\n")) {
      if (!line) continue;
      const raw = JSON.parse(line) as {
        p: string;
        k: string;
        m?: ManifestMode;
        s?: number;
        st?: string;
        o?: string;
        ok?: boolean;
        se?: 1;
        ru?: 1;
        b?: string;
        r?: ManifestOmission["reason"];
      };
      const pathId = encodePath(Buffer.from(raw.p, "base64"));
      if (raw.k === "missing") records.push({ pathId, kind: "missing" });
      else if (raw.k === "omitted") {
        records.push({
          pathId,
          kind: "omitted",
          reason: raw.r ?? "unreadable",
          size: raw.s ?? null,
          stamp: raw.st ?? null,
        });
      } else {
        const bytes =
          raw.b !== undefined ? new Uint8Array(Buffer.from(raw.b, "base64")) : undefined;
        if (counted && raw.ru === 1) this.reads.stampReused++;
        else if (counted) this.reads.contentRead++;
        records.push({
          pathId,
          kind: raw.k === "symlink" ? "symlink" : "file",
          mode: raw.m ?? "100644",
          size: raw.s ?? 0,
          stamp: raw.st ?? "",
          oid: raw.o ?? "",
          ...(bytes ? { bytes } : {}),
          stable: raw.ok === true,
          ...(raw.se === 1 ? { settled: true } : {}),
          ...(raw.ru === 1 ? { metadataReused: true } : {}),
        });
      }
    }
    return records;
  }

  beginDescribe(statCache?: ReadonlyMap<string, StatCacheEntry>) {
    const now = (this.options.now ?? Date.now)();
    const verifiedAt = (statCache && this.verifiedAt.get(statCache)) ?? Number.NEGATIVE_INFINITY;
    const trusted =
      statCache &&
      now - verifiedAt < (this.options.fullHashIntervalMs ?? CONTAINER_FULL_HASH_INTERVAL_MS)
        ? statCache
        : undefined;
    return {
      statCache: trusted,
      verified: (cache: ReadonlyMap<string, StatCacheEntry>) => {
        this.verifiedAt.set(cache, trusted ? verifiedAt : now);
      },
    };
  }

  async describe(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
    statCache?: ReadonlyMap<string, StatCacheEntry>,
  ): Promise<ReadRecord[]> {
    const records: ReadRecord[] = [];
    for (let index = 0; index < pathIds.length; index += this.describeBatch) {
      if (signal.aborted) throw new CaptureError("capture-timeout");
      const batch = pathIds.slice(index, index + this.describeBatch);
      records.push(
        ...this.parse(
          await this.helper("describe", limits, this.input(batch, statCache), 120_000, signal),
          true,
        ),
      );
    }
    return records;
  }

  /** Fetch bytes in batches whose declared sizes fit the transfer budget. */
  async fetch(
    pathIds: readonly string[],
    limits: CaptureLimits,
    signal: AbortSignal,
    sizes?: ReadonlyMap<string, number>,
  ): Promise<ReadRecord[]> {
    const records: ReadRecord[] = [];
    let batch: string[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      if (signal.aborted) throw new CaptureError("capture-timeout");
      records.push(
        ...this.parse(await this.helper("fetch", limits, this.input(batch), 120_000, signal)),
      );
      batch = [];
      batchBytes = 0;
    };
    for (const pathId of pathIds) {
      const size = sizes?.get(pathId) ?? limits.maxFileBytes;
      if (batch.length > 0 && batchBytes + size > CONTAINER_FETCH_BATCH_BYTES) await flush();
      batch.push(pathId);
      batchBytes += size;
    }
    await flush();
    return records;
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (next < items.length) {
        if (signal.aborted) throw new CaptureError("capture-timeout");
        const index = next++;
        results[index] = await work(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

export interface CaptureCoverage {
  files: "complete" | "partial";
  candidateCount: number;
  inventoryTruncated: boolean;
  omitted: number;
  unstable: number;
  metadataReused: number;
  retainedBytes: number;
  newObjects: number;
  head: string | null;
  inventoryChanged: boolean;
}

export type CaptureResult =
  | {
      kind: "captured";
      manifestId: string;
      manifest: Manifest;
      coverage: CaptureCoverage;
      consistency: "stable-observation" | "changed-during-capture";
      startedAt: string;
      finishedAt: string;
      newObjectIds: string[];
      /** Stat cache for the next capture of the same incarnation. */
      statCache: Map<string, StatCacheEntry>;
    }
  | { kind: "unavailable"; reason: string; startedAt: string; finishedAt: string };

export interface CaptureRequest {
  executor: CaptureExecutor;
  store: ObjectStore;
  /** Paths the previous capture covered, rechecked even if now ignored. */
  previous?: Manifest | null;
  /** Reuse a blob when stat metadata matches; recorded in coverage. */
  statCache?: ReadonlyMap<string, StatCacheEntry>;
  limits?: Partial<CaptureLimits>;
  signal?: AbortSignal;
  /**
   * Longest the read loop runs before letting timers and I/O in, in ms
   * (default {@link CAPTURE_YIELD_INTERVAL_MS}). Tests pass `Infinity` to
   * compare a pass that never yields.
   */
  yieldIntervalMs?: number;
}

/**
 * Longest a capture's read loop holds the event loop. A warm host capture is
 * a chain of synchronous system calls whose awaits settle as microtasks, so
 * without a macrotask yield a 13,822-file checkout held the backend's only
 * thread for about a second (efficiency report S-1).
 */
export const CAPTURE_YIELD_INTERVAL_MS = 4;

/**
 * Returns a function that yields to the event loop (`setImmediate`) once at
 * least `intervalMs` has passed since the last yield, and resolves at once
 * otherwise. The clock is read once per call, far cheaper than the
 * `openat`/`fstat` calls each file already costs.
 */
export function eventLoopYielder(
  intervalMs: number,
  now: () => number = () => performance.now(),
): () => Promise<void> {
  let since = now();
  return async () => {
    if (now() - since < intervalMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = now();
  };
}

export async function captureWorktree(request: CaptureRequest): Promise<CaptureResult> {
  const limits = { ...DEFAULT_CAPTURE_LIMITS, ...request.limits };
  // Outside the try: a bad size is a caller's bug, not an unavailable worktree.
  const describeBatch = describeBatchSize(request.executor);
  // Yielding changes only when other work runs, never what this pass reads or
  // decides: byte-budget accounting stays sequential, and the inventory
  // recheck after the loop remains the consistency decision.
  const yieldToEventLoop = eventLoopYielder(request.yieldIntervalMs ?? CAPTURE_YIELD_INTERVAL_MS);
  const startedAt = new Date().toISOString();
  const signal = request.signal ?? new AbortController().signal;
  const unavailable = (reason: string): CaptureResult => ({
    kind: "unavailable",
    reason,
    startedAt,
    finishedAt: new Date().toISOString(),
  });
  // Blobs and the manifest become durable together, before this returns.
  const batch = request.store.batch();
  try {
    await request.store.init();
    const inventory = await request.executor.inventory(limits, signal);
    const candidates = new Map<string, InventoryRecord>();
    for (const record of inventory.records) candidates.set(record.pathId, record);
    for (const entry of request.previous?.entries ?? []) {
      if (!candidates.has(entry.p)) candidates.set(entry.p, { pathId: entry.p, tracked: false });
    }
    for (const omission of request.previous?.omitted ?? []) {
      if (!candidates.has(omission.p))
        candidates.set(omission.p, { pathId: omission.p, tracked: false });
    }

    const gitlinks: ManifestEntry[] = [];
    const toDescribe: string[] = [];
    for (const record of candidates.values()) {
      if (record.gitlink) {
        gitlinks.push({ p: record.pathId, m: "160000", o: record.gitlink, s: 0, t: 1 });
      } else {
        toDescribe.push(record.pathId);
      }
    }

    const entries: ManifestEntry[] = [...gitlinks];
    const omitted: ManifestOmission[] = [];
    const unstable: string[] = [];
    const statCache = new Map<string, StatCacheEntry>();
    const newObjectIds: string[] = [];
    const needBytes: ReadRecord[] = [];
    // Objects this pass wrote or proved present, for the closure check below.
    const proven = new Set<string>();
    const removedAtStart = request.store.removedObjects;
    let retainedBytes = 0;
    let metadataReused = 0;

    const accept = async (record: Extract<ReadRecord, { kind: "file" | "symlink" }>) => {
      const tracked = candidates.get(record.pathId)?.tracked ? 1 : 0;
      if (!record.stable) unstable.push(record.pathId);
      if (record.bytes) {
        if (retainedBytes + record.bytes.length > limits.maxCaptureBytes) {
          omitted.push({
            p: record.pathId,
            reason: "capture-byte-budget",
            size: record.size,
            stamp: record.stamp,
          });
          return;
        }
        const written = await batch.put("blob", record.bytes);
        proven.add(written.id);
        if (written.id !== record.oid) unstable.push(record.pathId);
        retainedBytes += record.bytes.length;
        if (written.created) {
          newObjectIds.push(written.id);
        }
        entries.push({
          p: record.pathId,
          m: record.mode,
          o: written.id,
          s: record.size,
          t: tracked,
        });
        statCache.set(record.pathId, {
          stamp: record.stamp,
          oid: written.id,
          mode: record.mode,
          settled: !!record.settled && written.id === record.oid,
        });
        return;
      }
      if (await request.store.reuse(record.oid)) {
        if (record.metadataReused) metadataReused++;
        proven.add(record.oid);
        entries.push({
          p: record.pathId,
          m: record.mode,
          o: record.oid,
          s: record.size,
          t: tracked,
        });
        statCache.set(record.pathId, {
          stamp: record.stamp,
          oid: record.oid,
          mode: record.mode,
          settled: !!record.settled,
        });
        return;
      }
      needBytes.push(record);
    };

    const pass = request.executor.beginDescribe?.(request.statCache);
    for (let index = 0; index < toDescribe.length; index += describeBatch) {
      const described = await request.executor.describe(
        toDescribe.slice(index, index + describeBatch),
        {
          ...limits,
          maxFileBytes: Math.min(
            limits.maxFileBytes,
            Math.max(0, limits.maxCaptureBytes - retainedBytes),
          ),
        },
        signal,
        pass ? pass.statCache : request.statCache,
      );
      for (const record of described) {
        await yieldToEventLoop();
        if (signal.aborted) return unavailable("capture-timeout");
        if (record.kind === "missing") continue;
        if (record.kind === "omitted") {
          omitted.push({
            p: record.pathId,
            reason:
              record.reason === "too-large" &&
              limits.maxCaptureBytes - retainedBytes < limits.maxFileBytes
                ? "capture-byte-budget"
                : record.reason,
            size: record.size,
            stamp: record.stamp,
          });
          continue;
        }
        await accept(record);
      }
    }
    if (needBytes.length > 0) {
      for (let index = 0; index < needBytes.length;) {
        const batch: string[] = [];
        const batchSizes = new Map<string, number>();
        let batchBytes = 0;
        const transferBudget = Math.min(
          CONTAINER_FETCH_BATCH_BYTES,
          limits.maxCaptureBytes - retainedBytes,
        );
        do {
          const candidate = needBytes[index]!;
          if (candidate.kind !== "file" && candidate.kind !== "symlink") {
            index++;
            continue;
          }
          if (candidate.size > limits.maxCaptureBytes - retainedBytes) {
            omitted.push({
              p: candidate.pathId,
              reason: "capture-byte-budget",
              size: candidate.size,
              stamp: candidate.stamp,
            });
            index++;
            continue;
          }
          if (
            batch.length &&
            (batchBytes + candidate.size > transferBudget ||
              request.executor.kind === "host-worker")
          )
            break;
          batch.push(candidate.pathId);
          batchSizes.set(candidate.pathId, candidate.size);
          batchBytes += candidate.size;
          index++;
        } while (index < needBytes.length && batch.length < CONTAINER_DESCRIBE_BATCH);
        if (!batch.length) continue;
        const fetched = await request.executor.fetch(
          batch,
          {
            ...limits,
            maxFileBytes: Math.min(limits.maxFileBytes, transferBudget),
            maxCaptureBytes: transferBudget,
          },
          signal,
          batchSizes,
        );
        for (const record of fetched) {
          await yieldToEventLoop();
          if (record.kind === "missing") continue;
          if (record.kind === "omitted") {
            omitted.push({
              p: record.pathId,
              reason: record.reason,
              size: record.size,
              stamp: record.stamp,
            });
            continue;
          }
          if (!record.bytes) {
            omitted.push({
              p: record.pathId,
              reason: "unreadable",
              size: record.size,
              stamp: record.stamp,
            });
            continue;
          }
          await accept(record);
        }
      }
    }
    // Inventory recheck: membership that moved during the pass is unstable.
    let inventoryChanged = false;
    const recheck = await request.executor.inventory(limits, signal).catch(() => null);
    if (!recheck) inventoryChanged = true;
    else {
      const after = new Set(recheck.records.map((record) => record.pathId));
      for (const record of inventory.records)
        if (!after.has(record.pathId)) inventoryChanged = true;
      for (const id of after) if (!candidates.has(id)) inventoryChanged = true;
    }

    entries.sort((left, right) => comparePathIds(left.p, right.p));
    omitted.sort((left, right) => comparePathIds(left.p, right.p));
    const manifest: Manifest = {
      v: 1,
      root: request.executor.label,
      entries,
      omitted,
      unstable: [...new Set(unstable)].sort(comparePathIds),
    };
    if (signal.aborted) return unavailable("capture-timeout");
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const written = await batch.put("manifest", manifestBytes);
    if (written.created) newObjectIds.push(written.id);
    // A ledger row may name these objects only once this resolves. It also
    // covers objects this pass adopted from another writer that has yet to sync.
    await batch.flush();

    // Closure: every referenced blob is readable from this store alone. An
    // object proven present in this pass needs no second look unless a sweep
    // removed something since the pass began.
    const nothingRemoved = request.store.removedObjects === removedAtStart;
    for (const entry of entries) {
      if (entry.m === "160000") continue;
      if (nothingRemoved && proven.has(entry.o)) continue;
      if (!(await request.store.has(entry.o))) return unavailable("closure-incomplete");
    }
    request.store.manifests.remember(written.id, manifest, manifestBytes.length);

    if (
      !inventory.truncated &&
      !inventoryChanged &&
      manifest.unstable.length === 0 &&
      !omitted.some(({ reason }) => reason === "unreadable")
    ) {
      pass?.verified(statCache);
    }
    const partial = inventory.truncated || omitted.length > 0;
    return {
      kind: "captured",
      manifestId: written.id,
      manifest,
      coverage: {
        files: partial ? "partial" : "complete",
        candidateCount: candidates.size,
        inventoryTruncated: inventory.truncated,
        omitted: omitted.length,
        unstable: manifest.unstable.length,
        metadataReused,
        retainedBytes,
        newObjects: newObjectIds.length,
        head: inventory.head,
        inventoryChanged,
      },
      consistency:
        manifest.unstable.length > 0 || inventoryChanged
          ? "changed-during-capture"
          : "stable-observation",
      startedAt,
      finishedAt: new Date().toISOString(),
      newObjectIds,
      statCache,
    };
  } catch (error) {
    const reason = captureErrorReason(error);
    if (signal.aborted || reason === "capture-timeout") return unavailable("capture-timeout");
    if (reason === "capture-storage-quota" || reason === "capture-executor-unavailable")
      return unavailable(reason);
    if (error instanceof CommandFailedError) return unavailable("not-a-git-worktree");
    return unavailable("capture-failed");
  } finally {
    await batch.close();
  }
}

/**
 * A manifest by id, shared and deep-frozen. A hit is still answered only while
 * the store holds the object, so an expired snapshot reads as expired; it costs
 * one `stat` instead of an inflate, a hash and a parse.
 *
 * `scan: true` is for a walk over many snapshots: it uses a hit but does not
 * fill the cache, so one retention pass cannot evict what live views are using.
 */
export async function readManifest(
  store: ObjectStore,
  id: string,
  options: { scan?: boolean } = {},
): Promise<Manifest | null> {
  const cached = store.manifests.get(id);
  if (cached) {
    if (await store.has(id)) return cached;
    store.manifests.forget(id);
    return null;
  }
  const bytes = await store.get(id);
  if (!bytes) return null;
  try {
    store.manifests.noteParse();
    const parsed = JSON.parse(lossy.decode(bytes)) as Manifest;
    if (parsed.v !== 1 || !Array.isArray(parsed.entries)) return null;
    return options.scan ? parsed : store.manifests.remember(id, parsed, bytes.length);
  } catch {
    return null;
  }
}
