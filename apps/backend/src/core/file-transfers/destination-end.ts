import { decode, damaged } from "./coding.js";
import {
  hasBit,
  LONG_ANSWER_MS,
  setBit,
  within,
  type Begun,
  type Block,
  type Bundle,
  type Committed,
  type PendingFile,
  type TransferDestination,
} from "./ends.js";
import { asTransferError, fatal, transient, type TransferError } from "./errors.js";
import type { DestinationFiles, Digest, SmallFile, SourceFile, WriteRules } from "./files.js";
import { hashBlock } from "./hashing.js";
import {
  FILE_DONE,
  FILE_GONE,
  FILE_KEPT,
  FILE_OPEN,
  FILE_PUBLISHING,
  type JournalFile,
  type JournalTotals,
  type TransferJournal,
} from "./journal.js";
import {
  BLOCK_BYTES,
  blockCount,
  blockLength,
  BUNDLE_FILES,
  MAX_SOURCE_RESTARTS,
  PAGE_FILES,
  UPLOAD_PREFIX,
} from "./limits.js";
import type { SpaceBook } from "./space.js";

/** What to do with a file the destination already has. */
export type ExistingFiles = "overwrite" | "keep" | "fail";

/** Written blocks are synced and recorded together, this many or this long at most. */
const SYNC_BLOCKS = 32;
const SYNC_MS = 500;
/** Unsynced blocks at which writing waits for the disk. */
const MAX_UNSYNCED = 64;

interface OpenFile {
  row: JournalFile;
  version: string;
  size: number;
  executable: boolean;
  /** Written and checked; recorded in the journal once synced. */
  have: Uint8Array;
  haveBytes: number;
  /** The first block still missing. */
  next: number;
  digest: Digest;
  writing: Set<Promise<void>>;
  unsynced: Array<{ block: number; hash: string }>;
  timer: ReturnType<typeof setTimeout> | null;
  syncing: Promise<void> | null;
  failure: unknown;
}

const SETTLED = new Set([FILE_DONE, FILE_KEPT, FILE_GONE]);

/** The end a transfer's files arrive at, on this machine. */
export class DestinationEnd implements TransferDestination {
  private readonly open = new Map<number, OpenFile>();
  private readonly turns = new Map<number, Promise<unknown>>();
  private totals_: JournalTotals;
  /** Verified bytes an earlier run left in files not opened again yet. */
  private readonly unopened = new Map<number, number>();
  private closed = false;
  /** Bytes checked and written, ever growing: what counts as progress. */
  verified = 0;
  /** Files that started again because the source changed. */
  restarted = 0;
  lastProgressAt: number;

  constructor(
    readonly id: string,
    private readonly journal: TransferJournal,
    private readonly files: DestinationFiles,
    private readonly space: SpaceBook,
    private readonly options: { existing: ExistingFiles; now?: () => number },
  ) {
    this.totals_ = journal.totals(id, "destination");
    this.lastProgressAt = this.now();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private temp(file: number): string {
    return `${UPLOAD_PREFIX}${this.id}-${file}`;
  }

  private rules(row: JournalFile, executable: boolean): WriteRules {
    return {
      overwrite: this.options.existing === "overwrite",
      executable,
      ...(row.expected === null ? {} : { expectedSha256: row.expected || null }),
    };
  }

  /** One step at a time for each file. */
  private inTurn<T>(file: number, run: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(file) ?? Promise.resolve();
    const turn = previous.then(run, run);
    this.turns.set(file, turn);
    const forget = () => {
      if (this.turns.get(file) === turn) this.turns.delete(file);
    };
    turn.then(forget, forget);
    return turn;
  }

  /**
   * Every file is listed: refuses what cannot work before any data is sent,
   * and holds the room the transfer needs.
   */
  async seal(): Promise<void> {
    if (this.options.existing !== "overwrite") {
      let after = -1;
      for (;;) {
        const page = this.journal.filesAfter(this.id, "destination", after, PAGE_FILES, true);
        if (page.length === 0) break;
        after = page.at(-1)!.file;
        const waiting = page.filter((row) => row.status !== FILE_PUBLISHING);
        const occupied = await this.files.occupied(waiting.map((row) => row.path));
        const there = waiting.filter((_, index) => occupied[index]);
        if (there.length === 0) continue;
        if (this.options.existing === "fail") throw exists(there[0]!.path);
        this.settle(there.map((row) => ({ ...row, status: FILE_KEPT, sha256: null })));
      }
    }
    this.totals_ = this.journal.totals(this.id, "destination");
    for (const [file, blocks] of this.journal.blockCounts(this.id))
      if (!this.open.has(file)) this.unopened.set(file, blocks * BLOCK_BYTES);
    await this.space.claim(this.id, this.files, () => {
      const { bytes, bytesDone, bytesKept, bytesGone } = this.totals_;
      return Math.max(0, bytes - bytesDone - bytesKept - bytesGone - this.partial());
    });
  }

  /** Verified bytes of files that are not finished. */
  private partial(): number {
    let bytes = 0;
    for (const file of this.open.values()) bytes += file.haveBytes;
    for (const held of this.unopened.values()) bytes += held;
    return bytes;
  }

  /** Files and bytes settled so far, and the bytes of the open ones. */
  progress(): JournalTotals & { bytesOpen: number } {
    return { ...this.totals_, bytesOpen: this.partial() };
  }

  addTotals(files: number, bytes: number): void {
    this.totals_.files += files;
    this.totals_.bytes += bytes;
  }

  private settle(
    rows: ReadonlyArray<Pick<JournalFile, "file" | "size" | "status" | "sha256">>,
  ): void {
    this.journal.settleFiles(this.id, rows);
    for (const { status, size } of rows) {
      const kind =
        status === FILE_DONE ? "Done" : status === FILE_KEPT ? "Kept" : ("Gone" as const);
      this.totals_[`files${kind}`] += 1;
      this.totals_[`bytes${kind}`] += size;
    }
    this.progressed(0);
  }

  private progressed(bytes: number): void {
    this.verified += bytes;
    this.lastProgressAt = this.now();
  }

  private row(file: number): JournalFile {
    if (this.closed) throw transient("closed", "The transfer is not open on that machine.");
    const row = this.journal.file(this.id, "destination", file);
    if (!row) throw fatal("unknown-file", "That file is not part of this transfer.");
    return row;
  }

  async pending(after: number): Promise<PendingFile[]> {
    return this.journal
      .filesAfter(this.id, "destination", after, PAGE_FILES, true)
      .map(({ file, size }) => ({ file, size }));
  }

  begin(file: number, info: SourceFile): Promise<Begun> {
    return this.inTurn(file, () => this.beginNow(file, info));
  }

  private async beginNow(file: number, info: SourceFile): Promise<Begun> {
    let row = this.row(file);
    if (SETTLED.has(row.status)) return { state: "settled" };
    this.unopened.delete(file);
    const current = this.open.get(file);
    if (current?.version === info.version && !current.failure)
      return { state: "open", have: current.have.slice() };
    if (current) await this.shut(current);
    if (await this.alreadyPublished(row)) return { state: "settled" };

    const another = row.version !== null && row.version !== info.version;
    if (another) {
      const restarts = row.restarts + 1;
      this.restarted += 1;
      if (restarts > MAX_SOURCE_RESTARTS)
        throw fatal(
          "source-changed",
          `${row.path} changed ${restarts} times while it was being sent. Try again when nothing writes to it.`,
        );
      this.journal.dropBlocks(this.id, file);
      this.journal.updateFile(this.id, "destination", file, { restarts, version: null });
      await this.files.discard(row.path, this.temp(file));
    }
    this.totals_.bytes += info.size - row.size;
    row = { ...row, size: info.size };
    this.journal.updateFile(this.id, "destination", file, {
      size: info.size,
      executable: info.executable,
    });
    const prepared = await this.files.prepare(
      row.path,
      this.temp(file),
      info.size,
      this.rules(row, info.executable),
    );
    if (prepared.state === "exists") {
      this.keep(row);
      return { state: "settled" };
    }
    if (!prepared.resumed) this.journal.dropBlocks(this.id, file);
    this.journal.updateFile(this.id, "destination", file, {
      status: FILE_OPEN,
      version: info.version,
    });
    const count = blockCount(info.size, BLOCK_BYTES);
    const have = new Uint8Array(Math.ceil(count / 8));
    let haveBytes = 0;
    for (const block of this.journal.blocks(this.id, file)) {
      if (block >= count) continue;
      setBit(have, block);
      haveBytes += blockLength(info.size, BLOCK_BYTES, block);
    }
    const opened: OpenFile = {
      row,
      version: info.version,
      size: info.size,
      executable: info.executable,
      have,
      haveBytes,
      next: 0,
      digest: this.files.digest(row.path, info.size),
      writing: new Set(),
      unsynced: [],
      timer: null,
      syncing: null,
      failure: null,
    };
    this.advance(opened);
    this.open.set(file, opened);
    return { state: "open", have: have.slice() };
  }

  /** Whether a publish that went unrecorded had put the file in place. */
  private async alreadyPublished(row: JournalFile): Promise<boolean> {
    if (row.status !== FILE_PUBLISHING || !row.sha256) return false;
    if (!(await this.files.holds(row.path, row.size, row.sha256))) return false;
    await this.files.discard(row.path, this.temp(row.file));
    this.journal.dropBlocks(this.id, row.file);
    this.settle([{ ...row, status: FILE_DONE }]);
    return true;
  }

  private keep(row: JournalFile): void {
    if (this.options.existing === "fail") throw exists(row.path);
    this.journal.dropBlocks(this.id, row.file);
    this.settle([{ ...row, status: FILE_KEPT, sha256: null }]);
  }

  private advance(file: OpenFile): void {
    const count = blockCount(file.size, BLOCK_BYTES);
    while (file.next < count && hasBit(file.have, file.next)) file.next += 1;
    file.digest.advance(Math.min(file.size, file.next * BLOCK_BYTES));
  }

  private opened(file: number, version: string): OpenFile {
    const open = this.open.get(file);
    if (!open || open.version !== version || this.closed)
      throw transient("not-open", "The file is not open at the destination.");
    if (open.failure) throw open.failure;
    return open;
  }

  async write(file: number, version: string, block: number, coded: Block): Promise<void> {
    const open = this.opened(file, version);
    const count = blockCount(open.size, BLOCK_BYTES);
    if (!Number.isSafeInteger(block) || block < 0 || block >= count)
      throw fatal("unknown-block", "That block is not part of the file.");
    if (hasBit(open.have, block)) return;
    if (coded.size !== blockLength(open.size, BLOCK_BYTES, block)) throw damaged();
    const data = await decode(coded);
    if ((await hashBlock(data)) !== coded.hash) throw damaged();
    await this.space.allow(this.id, this.files, data.length);
    this.opened(file, version);
    const writing = this.files.write(open.row.path, block * BLOCK_BYTES, data);
    open.writing.add(writing);
    try {
      await writing;
    } catch (error) {
      throw this.lost(open, error);
    } finally {
      open.writing.delete(writing);
    }
    if (hasBit(open.have, block)) return;
    setBit(open.have, block);
    open.haveBytes += data.length;
    open.unsynced.push({ block, hash: coded.hash });
    this.advance(open);
    this.progressed(data.length);
    if (open.unsynced.length >= SYNC_BLOCKS) {
      const synced = this.sync(open);
      if (open.unsynced.length >= MAX_UNSYNCED) await synced;
    } else open.timer ??= setTimeout(() => void this.sync(open), SYNC_MS);
  }

  /**
   * Files that are not open any more, because their container stopped, are
   * opened again by the next `begin`. What was not recorded is sent again.
   */
  private lost(open: OpenFile, error: unknown): unknown {
    if (asTransferError(error).code === "not-open") open.failure ??= error;
    return error;
  }

  /** Syncs and records what is written so far. A failure surfaces at the next step. */
  private sync(open: OpenFile): Promise<void> {
    if (open.timer) clearTimeout(open.timer);
    open.timer = null;
    open.syncing ??= (async () => {
      try {
        while (open.unsynced.length > 0) {
          const blocks = open.unsynced.splice(0);
          await this.files.sync(open.row.path);
          this.journal.addBlocks(this.id, open.row.file, blocks);
          this.journal.touchEnd(this.id, "destination", this.now());
        }
      } catch (error) {
        open.failure = error;
      } finally {
        open.syncing = null;
      }
    })();
    return open.syncing;
  }

  /** Writes under way end, and what they wrote is recorded. */
  private async settleWrites(open: OpenFile): Promise<void> {
    await Promise.allSettled(Array.from(open.writing));
    await this.sync(open);
  }

  private async shut(open: OpenFile): Promise<void> {
    this.open.delete(open.row.file);
    await this.settleWrites(open);
    await this.files.release(open.row.path);
  }

  commit(file: number, version: string, sha256: string): Promise<Committed> {
    return this.inTurn(file, () => this.commitNow(file, version, sha256));
  }

  private async commitNow(file: number, version: string, sha256: string): Promise<Committed> {
    const row = this.row(file);
    if (SETTLED.has(row.status)) return { state: "settled" };
    const open = this.opened(file, version);
    if (open.next < blockCount(open.size, BLOCK_BYTES)) return { state: "incomplete" };
    const actual = await within(open.digest.sha256, LONG_ANSWER_MS).catch((error: unknown) => {
      throw this.lost(open, error);
    });
    if (actual === undefined) return { state: "hashing", at: open.digest.at };
    await this.settleWrites(open);
    if (open.failure) throw open.failure;
    if (actual !== sha256) {
      await this.dropDamaged(open);
      return { state: "incomplete" };
    }
    this.journal.updateFile(this.id, "destination", file, { status: FILE_PUBLISHING, sha256 });
    const outcome = await this.files.publish(
      open.row.path,
      open.size,
      this.rules(open.row, open.executable),
    );
    this.open.delete(file);
    await this.files.release(open.row.path);
    if (outcome === "exists") {
      this.keep({ ...row, size: open.size });
    } else {
      this.journal.dropBlocks(this.id, file);
      this.settle([{ file, size: open.size, status: FILE_DONE, sha256 }]);
    }
    return { state: "settled" };
  }

  /**
   * The whole file has another hash than the source's: finds the blocks that
   * are not what was recorded, so that only they are sent again. When every
   * block is as recorded, the file starts over.
   */
  private async dropDamaged(open: OpenFile): Promise<void> {
    const { file, path } = open.row;
    const bad: number[] = [];
    const count = blockCount(open.size, BLOCK_BYTES);
    for (let block = 0; block < count; block += 1) {
      const data = await this.files.read(
        path,
        block * BLOCK_BYTES,
        blockLength(open.size, BLOCK_BYTES, block),
      );
      if ((await hashBlock(data)) !== this.journal.blockHash(this.id, file, block)) bad.push(block);
    }
    await this.shut(open);
    if (bad.length > 0) {
      this.journal.dropBlocks(this.id, file, bad);
      return;
    }
    const restarts = open.row.restarts + 1;
    if (restarts > MAX_SOURCE_RESTARTS)
      throw fatal(
        "hash-mismatch",
        `${path} did not match its SHA-256 at the destination; nothing was written.`,
      );
    this.journal.dropBlocks(this.id, file);
    this.journal.updateFile(this.id, "destination", file, { restarts });
    await this.files.discard(path, this.temp(file));
  }

  async bundle(bundle: Bundle): Promise<void> {
    if (bundle.entries.length > BUNDLE_FILES)
      throw fatal("invalid-bundle", "Too many files in one bundle.");
    const data = await decode(bundle);
    const ready: Array<{ row: JournalFile; small: SmallFile }> = [];
    let at = 0;
    for (const entry of bundle.entries) {
      const content = data.subarray(at, at + entry.size);
      at += entry.size;
      if (content.length !== entry.size) throw damaged();
      const row = this.row(entry.file);
      if (SETTLED.has(row.status) || (await this.alreadyPublished(row))) continue;
      if ((await hashBlock(content)) !== entry.sha256) throw damaged();
      ready.push({
        row: { ...row, size: entry.size, sha256: entry.sha256 },
        small: {
          path: row.path,
          temp: this.temp(entry.file),
          data: content,
          sha256: entry.sha256,
          rules: this.rules(row, entry.executable),
        },
      });
      this.totals_.bytes += entry.size - row.size;
    }
    if (ready.length === 0) return;
    await this.space.allow(this.id, this.files, data.length);
    this.journal.settleFiles(
      this.id,
      ready.map(({ row }) => ({ ...row, status: FILE_PUBLISHING })),
    );
    const results = await this.files.writeSmall(ready.map(({ small }) => small));
    const settled = ready.map(({ row }, index) => ({
      row,
      kept: results[index]?.status !== "written",
    }));
    const taken = settled.find(({ kept }) => kept);
    if (taken && this.options.existing === "fail") throw exists(taken.row.path);
    this.settle(
      settled.map(({ row, kept }) =>
        kept ? { ...row, status: FILE_KEPT, sha256: null } : { ...row, status: FILE_DONE },
      ),
    );
    this.progressed(data.length);
  }

  async gone(file: number): Promise<void> {
    await this.inTurn(file, async () => {
      const row = this.row(file);
      if (SETTLED.has(row.status)) return;
      const open = this.open.get(file);
      if (open) await this.shut(open);
      await this.files.discard(row.path, this.temp(file));
      this.journal.dropBlocks(this.id, file);
      this.settle([{ ...row, status: FILE_GONE, sha256: null }]);
    });
  }

  /** Records what arrived and closes the files; the transfer can go on later. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.space.release(this.id);
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    await this.files.close();
  }

  /** Removes the temporary files; what is in place stays. */
  async discard(): Promise<void> {
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    for (const row of this.journal.openFiles(this.id))
      await this.files.discard(row.path, this.temp(row.file)).catch(() => undefined);
    await this.close();
  }
}

function exists(path: string): TransferError {
  return fatal("exists", `${path} already exists there.`);
}
