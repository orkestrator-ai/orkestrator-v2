import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  PRECOMPRESS_BROTLI_QUALITY,
  PRECOMPRESS_ENCODINGS,
  PRECOMPRESS_GZIP_LEVEL,
  precompressSiblingExtension,
  precompressVariant,
  shouldPrecompressPath,
  type PrecompressEncoding,
} from "@orkestrator/protocol/node/static-precompress";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("gateway");

/**
 * The web client's `.br` and `.gz` siblings, generated on the host.
 *
 * Installers do not carry them (about 11.8 MB beside 27.7 MB of originals):
 * the desktop package filters them out of `extraResources`. The first time a
 * browser asks the gateway for a coded static asset that has no sibling, this
 * cache compresses the whole client once, with the build's own settings
 * (`@orkestrator/protocol/node/static-precompress`), into the data directory.
 * Until that set is complete the gateway keeps compressing on the fly, as it
 * already did for a file with no sibling.
 *
 * - **Keyed by the client build.** The set lives under a directory named by a
 *   digest of every source's relative path, size and modification time, so an
 *   update (or any changed file) generates a new set and removes the old one.
 * - **Never partial.** Files are written into a staging directory that is
 *   renamed to the key only when every file is done, and a sibling is served
 *   only from a complete set whose source still has the size and time it was
 *   generated from. An interrupted run leaves a staging directory that is
 *   never served and is removed by the next run.
 * - **Off the event loop.** zlib compresses on the libuv pool, one file at a
 *   time, so a large client never ties up more than one pool thread.
 * - **Bounded.** At most `MAX_PRECOMPRESS_SOURCES` files and
 *   `MAX_PRECOMPRESS_TOTAL_BYTES` of sources; one file over
 *   `MAX_PRECOMPRESS_FILE_BYTES` gets no sibling. Past a bound the run stops
 *   and the gateway keeps compressing on the fly.
 * - **Read-only resources stay read-only.** Nothing is written under the
 *   renderer root. A root that already holds siblings (a development build,
 *   the renderer build output) needs no generation and is left alone.
 */

export const PRECOMPRESS_CACHE_DIRECTORY = "web-client-precompressed";
export const MAX_PRECOMPRESS_SOURCES = 4096;
/** Directory entries the scan reads, sources or not, before it gives up. */
export const MAX_PRECOMPRESS_SCAN_ENTRIES = 16_384;
export const MAX_PRECOMPRESS_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PRECOMPRESS_TOTAL_BYTES = 256 * 1024 * 1024;

const STAGING_PREFIX = ".partial-";
const KEY_VERSION = "ork-precompress-v1";

/** `stopped` lasts only while `stop()` settles; it then returns to `idle`. */
export type PrecompressedCacheState =
  "idle" | "generating" | "ready" | "not-needed" | "unavailable" | "stopped";

type SourceRecord = { size: number; mtimeMs: number };

export type PrecompressedCacheOptions = {
  rendererRoot: string;
  dataDir: string;
  /** Test seam: called between files, so a test can stop a run part-way. */
  onFileWritten?: (relativePath: string) => void | Promise<void>;
  /** Test seam: lower bounds than the defaults below. */
  limits?: Partial<PrecompressLimits>;
};

export type PrecompressLimits = {
  sources: number;
  scanEntries: number;
  fileBytes: number;
  totalBytes: number;
};

class GenerationStopped extends Error {}

export class PrecompressedSiblingCache {
  readonly rendererRoot: string;
  readonly cacheRoot: string;
  private currentState: PrecompressedCacheState = "idle";
  private run: Promise<void> | null = null;
  private stopping = false;
  private readyDirectory: string | null = null;
  private sources = new Map<string, SourceRecord>();
  private readonly onFileWritten?: PrecompressedCacheOptions["onFileWritten"];
  private readonly limits: PrecompressLimits;

  constructor(options: PrecompressedCacheOptions) {
    this.rendererRoot = path.resolve(options.rendererRoot);
    this.cacheRoot = path.join(options.dataDir, PRECOMPRESS_CACHE_DIRECTORY);
    this.onFileWritten = options.onFileWritten;
    this.limits = {
      sources: MAX_PRECOMPRESS_SOURCES,
      scanEntries: MAX_PRECOMPRESS_SCAN_ENTRIES,
      fileBytes: MAX_PRECOMPRESS_FILE_BYTES,
      totalBytes: MAX_PRECOMPRESS_TOTAL_BYTES,
      ...options.limits,
    };
  }

  get state(): PrecompressedCacheState {
    return this.currentState;
  }

  /**
   * Starts generation once per process. Later calls, and calls after it
   * settled, do nothing: a failed run is not retried until the next start.
   */
  ensureStarted(): void {
    if (this.currentState !== "idle" || this.stopping) return;
    this.currentState = "generating";
    this.run = this.generate().then(
      (state) => {
        this.currentState = state;
      },
      (error: unknown) => {
        if (this.stopping || error instanceof GenerationStopped) {
          this.currentState = "stopped";
          return;
        }
        this.currentState = "unavailable";
        log.warn("static.precompress.failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      },
    );
  }

  /** Waits for the current run, if any. For tests and orderly shutdown. */
  async settled(): Promise<void> {
    await this.run;
  }

  /**
   * Stops a run between files and waits for it. A run it interrupted starts
   * again on the next `ensureStarted` (the gateway can be started again); a
   * finished set stays served.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    try {
      await this.run;
    } finally {
      this.stopping = false;
      if (this.currentState === "stopped") {
        this.currentState = "idle";
        this.run = null;
      }
    }
  }

  /**
   * The generated sibling for `filePath` under the renderer root, or null
   * when no complete set exists or the source changed since it was made.
   */
  siblingPath(
    filePath: string,
    source: { size: number; mtimeMs: number },
    encoding: PrecompressEncoding,
  ): string | null {
    if (this.currentState !== "ready" || !this.readyDirectory) return null;
    const relative = path.relative(this.rendererRoot, path.resolve(filePath));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    const recorded = this.sources.get(relative);
    if (!recorded || recorded.size !== source.size || recorded.mtimeMs !== source.mtimeMs) {
      return null;
    }
    return path.join(this.readyDirectory, `${relative}${precompressSiblingExtension(encoding)}`);
  }

  private checkStopping(): void {
    if (this.stopping) throw new GenerationStopped();
  }

  private async generate(): Promise<PrecompressedCacheState> {
    const scan = await scanRenderer(this.rendererRoot, this.limits);
    if (scan.kind === "has-siblings") return "not-needed";
    if (scan.kind === "over-bounds") {
      log.warn("static.precompress.over-bounds", { reason: scan.reason });
      return "unavailable";
    }
    this.checkStopping();
    const key = buildKey(scan.sources);
    const readyDirectory = path.join(this.cacheRoot, key);
    await mkdir(this.cacheRoot, { recursive: true });
    await this.removeOtherSets(key);
    if (!(await isDirectory(readyDirectory))) {
      const staging = path.join(
        this.cacheRoot,
        `${STAGING_PREFIX}${key}-${randomBytes(6).toString("hex")}`,
      );
      try {
        await this.writeSet(staging, scan.sources);
        this.checkStopping();
        await rename(staging, readyDirectory).catch(async (error: unknown) => {
          // Another run of this same build finished first: its set is as good.
          if (!(await isDirectory(readyDirectory))) throw error;
        });
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }
    this.sources = scan.sources;
    this.readyDirectory = readyDirectory;
    log.info("static.precompress.ready", { files: scan.sources.size });
    return "ready";
  }

  private async writeSet(staging: string, sources: Map<string, SourceRecord>): Promise<void> {
    await mkdir(staging, { recursive: true });
    for (const [relative, record] of sources) {
      this.checkStopping();
      if (record.size > this.limits.fileBytes) continue;
      const source = await readExactly(path.join(this.rendererRoot, relative), record);
      if (!source) throw new Error("renderer file changed while precompressing");
      for (const encoding of PRECOMPRESS_ENCODINGS) {
        this.checkStopping();
        const compressed = await precompressVariant(source, encoding);
        // As the build does: a sibling that is not smaller is not written.
        if (compressed.byteLength >= source.byteLength) continue;
        const target = path.join(staging, `${relative}${precompressSiblingExtension(encoding)}`);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, compressed, { flag: "wx" });
      }
      await this.onFileWritten?.(relative);
    }
  }

  /** Removes earlier builds' sets and any staging directory a run left. */
  private async removeOtherSets(key: string): Promise<void> {
    const entries = await readdir(this.cacheRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.slice(0, this.limits.scanEntries)) {
      if (entry.name === key) continue;
      await rm(path.join(this.cacheRoot, entry.name), { recursive: true, force: true });
    }
  }
}

type ScanResult =
  | { kind: "sources"; sources: Map<string, SourceRecord> }
  | { kind: "has-siblings" }
  | { kind: "over-bounds"; reason: "entries" | "sources" | "bytes" };

async function scanRenderer(root: string, limits: PrecompressLimits): Promise<ScanResult> {
  const sources = new Map<string, SourceRecord>();
  let entries = 0;
  let totalBytes = 0;
  const pending = [""];
  while (pending.length > 0) {
    const relativeDirectory = pending.pop() as string;
    const listing = await readdir(path.join(root, relativeDirectory), { withFileTypes: true });
    for (const entry of listing) {
      entries += 1;
      if (entries > limits.scanEntries) return { kind: "over-bounds", reason: "entries" };
      const relative = path.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        pending.push(relative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".br") || entry.name.endsWith(".gz")) return { kind: "has-siblings" };
      if (!shouldPrecompressPath(relative)) continue;
      const fileStat = await stat(path.join(root, relative));
      totalBytes += fileStat.size;
      if (sources.size >= limits.sources) return { kind: "over-bounds", reason: "sources" };
      if (totalBytes > limits.totalBytes) return { kind: "over-bounds", reason: "bytes" };
      sources.set(relative, { size: fileStat.size, mtimeMs: fileStat.mtimeMs });
    }
  }
  return { kind: "sources", sources };
}

function buildKey(sources: Map<string, SourceRecord>): string {
  const hash = createHash("sha256");
  hash.update(`${KEY_VERSION}\0br${PRECOMPRESS_BROTLI_QUALITY}\0gz${PRECOMPRESS_GZIP_LEVEL}\n`);
  for (const relative of [...sources.keys()].sort()) {
    const record = sources.get(relative) as SourceRecord;
    hash.update(`${relative}\0${record.size}\0${record.mtimeMs}\n`);
  }
  return hash.digest("hex").slice(0, 24);
}

async function isDirectory(target: string): Promise<boolean> {
  return (await stat(target).catch(() => null))?.isDirectory() ?? false;
}

/** Reads a file only while it still has the size and time it was scanned with. */
async function readExactly(filePath: string, record: SourceRecord): Promise<Buffer | null> {
  const handle = await open(filePath, "r");
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.size !== record.size || current.mtimeMs !== record.mtimeMs) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(record.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    const probe = Buffer.allocUnsafe(1);
    const { bytesRead: trailing } = await handle.read(probe, 0, 1, record.size);
    return trailing === 0 ? buffer : null;
  } finally {
    await handle.close().catch(() => {});
  }
}
