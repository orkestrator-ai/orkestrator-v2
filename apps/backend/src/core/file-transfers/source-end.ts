import type {
  Block,
  Bundle,
  BundleEntry,
  DigestAnswer,
  OpenedSource,
  TransferSource,
} from "./ends.js";
import { LONG_ANSWER_MS, within } from "./ends.js";
import { asTransferError, changed, fatal, transient, TransferError } from "./errors.js";
import type { OmittedReason, SourceFiles } from "./files.js";
import { hashBlock } from "./hashing.js";
import { FILE_GONE, type JournalFile, type TransferJournal } from "./journal.js";
import {
  BLOCK_BYTES,
  blockCount,
  blockLength,
  BUNDLE_BYTES,
  BUNDLE_FILE_BYTES,
  BUNDLE_FILES,
  MAX_NAMED_OMISSIONS,
  PAGE_FILES,
} from "./limits.js";

/** Source files kept open at once; the least recently used one closes first. */
const MAX_OPEN_SOURCES = 8;

export interface SourcePage {
  files: Array<{ file: number; path: string; size: number; executable: boolean }>;
  /** The list is complete and this page reaches its end. */
  done: boolean;
}

/** The end a transfer's files come from, on this machine. */
export class SourceEnd implements TransferSource {
  private listing: Promise<void> | null = null;
  private listed = false;
  private closed = false;
  /** Why the list could not be built. */
  failure: TransferError | null = null;
  private wake: Array<() => void> = [];
  private next = 0;
  private readonly stop = new AbortController();
  /** Open files, oldest use first, with the calls using each now. */
  private readonly open_ = new Map<string, { version: string; active: number }>();

  constructor(
    readonly id: string,
    private readonly journal: TransferJournal,
    private readonly files: SourceFiles,
  ) {}

  /**
   * Starts building the list in the background. `listed` means an earlier
   * run finished it; a half-built one starts over.
   */
  start(
    paths: readonly string[],
    options: { listed: boolean; expected?: Readonly<Record<string, string>>; onListed(): void },
  ): void {
    if (options.listed) {
      this.listed = true;
      return;
    }
    if (this.listing && !this.failure) return;
    this.failure = null;
    this.next = 0;
    this.journal.clearFiles(this.id, "source");
    this.listing = this.files
      .list(
        outermost(paths),
        (page) => {
          // A list nobody waits for any more must not write into the next one.
          this.stop.signal.throwIfAborted();
          this.journal.addFiles(
            this.id,
            "source",
            page.map((file) => ({
              ...file,
              file: this.next++,
              expected: options.expected?.[file.path] ?? null,
            })),
          );
          this.notify();
        },
        (path, reason) => this.omit(path, reason),
        this.stop.signal,
      )
      .then(() => {
        this.stop.signal.throwIfAborted();
        this.listed = true;
        options.onListed();
      })
      .catch((error: unknown) => {
        this.failure = this.closed
          ? transient("closed", "The transfer was closed.")
          : asTransferError(error);
      })
      .finally(() => this.notify());
  }

  private notify(): void {
    const waiting = this.wake;
    this.wake = [];
    for (const resolve of waiting) resolve();
  }

  private omit(path: string, reason: OmittedReason): void {
    this.journal.addOmitted(this.id, { path, reason }, MAX_NAMED_OMISSIONS);
  }

  /** A page of the list, waiting for it while the list is being built. */
  async page(after: number, limit = PAGE_FILES, waitMs = LONG_ANSWER_MS): Promise<SourcePage> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (this.failure) throw this.failure;
      const listed = this.listed;
      const files = this.journal.filesAfter(this.id, "source", after, limit);
      const left = deadline - Date.now();
      if (files.length > 0 || listed || left <= 0)
        return {
          files: files.map(({ file, path, size, executable }) => ({
            file,
            path,
            size,
            executable,
          })),
          done: listed && files.length < limit,
        };
      await within(new Promise<void>((resolve) => this.wake.push(resolve)), left);
    }
  }

  private file(file: number): JournalFile {
    const found = this.journal.file(this.id, "source", file);
    if (!found) throw fatal("unknown-file", "That file is not part of this transfer.");
    return found;
  }

  /** Keeps `path` open while `run` uses it. */
  private async using<T>(path: string, version: string, run: () => Promise<T>): Promise<T> {
    const known = this.open_.get(path);
    const entry = known ?? { version, active: 0 };
    entry.version = version;
    entry.active += 1;
    this.open_.delete(path);
    this.open_.set(path, entry);
    try {
      return await run();
    } finally {
      entry.active -= 1;
      await this.closeUnused();
    }
  }

  private async closeUnused(): Promise<void> {
    for (const [path, entry] of Array.from(this.open_)) {
      if (this.open_.size <= MAX_OPEN_SOURCES) return;
      if (entry.active > 0) continue;
      this.open_.delete(path);
      await this.files.release(path);
    }
  }

  async open(file: number): Promise<OpenedSource> {
    const entry = this.file(file);
    try {
      const info = await this.files.open(entry.path);
      await this.using(entry.path, info.version, () => Promise.resolve());
      return info;
    } catch (error) {
      if (!entry.found || !(error instanceof TransferError) || error.kind !== "fatal") throw error;
      if (entry.status !== FILE_GONE) {
        this.journal.updateFile(this.id, "source", file, { status: FILE_GONE });
        this.omit(entry.path, error.code === "not-found" ? "gone" : "unreadable");
      }
      return { gone: true };
    }
  }

  async block(file: number, version: string, block: number): Promise<Block> {
    const { path } = this.file(file);
    return this.using(path, version, async () => {
      const info = await this.files.open(path);
      if (info.version !== version) throw changed(path);
      if (!Number.isSafeInteger(block) || block < 0 || block >= blockCount(info.size, BLOCK_BYTES))
        throw fatal("unknown-block", "That block is not part of the file.");
      const length = blockLength(info.size, BLOCK_BYTES, block);
      const offset = block * BLOCK_BYTES;
      const data = await this.files.read(path, version, offset, length);
      this.files.digest(path, version).advance(offset + length);
      return { data, size: length, coding: "identity", hash: await hashBlock(data) };
    });
  }

  async bundle(files: readonly number[]): Promise<Bundle> {
    const parts: Uint8Array[] = [];
    const entries: BundleEntry[] = [];
    let size = 0;
    const wanted = files.slice(0, BUNDLE_FILES).map((file) => this.file(file));
    for (let at = 0; at < wanted.length; at += 32) {
      const read = await Promise.all(wanted.slice(at, at + 32).map((entry) => this.small(entry)));
      for (const [index, content] of read.entries()) {
        if (!content || size + content.data.length > BUNDLE_BYTES) continue;
        const { expected, path, file } = wanted[at + index]!;
        if (expected !== null && expected !== content.sha256) throw comparedChanged(path);
        entries.push({
          file,
          size: content.data.length,
          sha256: content.sha256,
          executable: content.executable,
        });
        parts.push(content.data);
        size += content.data.length;
      }
    }
    return { entries, data: Buffer.concat(parts, size), size, coding: "identity" };
  }

  /** One small file whole; null when it must travel on its own, which also reports why. */
  private async small({ path }: JournalFile) {
    if (this.open_.has(path)) return null;
    try {
      const info = await this.files.open(path);
      if (info.size > BUNDLE_FILE_BYTES) return null;
      const data = await this.files.read(path, info.version, 0, info.size);
      return { data, sha256: await hashBlock(data), executable: info.executable };
    } catch (error) {
      if (error instanceof TransferError && error.kind !== "transient") return null;
      throw error;
    } finally {
      if (!this.open_.has(path)) await this.files.release(path);
    }
  }

  async digest(file: number, version: string): Promise<DigestAnswer> {
    const { path, expected } = this.file(file);
    return this.using(path, version, async () => {
      const info = await this.files.open(path);
      if (info.version !== version) throw changed(path);
      const digest = this.files.digest(path, version);
      digest.advance(info.size);
      const sha256 = await within(digest.sha256, LONG_ANSWER_MS);
      if (sha256 === undefined) return { at: digest.at };
      if (expected !== null && expected !== sha256) throw comparedChanged(path);
      return { sha256, at: info.size };
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    this.notify();
    await this.listing;
    await this.files.close();
  }
}

function comparedChanged(path: string): TransferError {
  return fatal("changed", `${path} changed there since it was compared.`);
}

/** Without repeats and without what another named folder already covers. */
export function outermost(paths: readonly string[]): string[] {
  const clean = Array.from(
    new Set(
      paths.map(
        (entry) =>
          entry
            .replaceAll("\\", "/")
            .replace(/\/(?:\.?\/)+/g, "/")
            .replace(/^(\.\/)+/, "")
            .replace(/(?:\/\.?)+$/, "") || ".",
      ),
    ),
  );
  if (clean.includes(".")) return ["."];
  const named = new Set(clean);
  return clean.filter((entry) => {
    for (let at = entry.lastIndexOf("/"); at > 0; at = entry.lastIndexOf("/", at - 1))
      if (named.has(entry.slice(0, at))) return false;
    return true;
  });
}
