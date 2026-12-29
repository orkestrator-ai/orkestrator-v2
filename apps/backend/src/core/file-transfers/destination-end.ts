import { BlockState } from "./block-state.js";
import { decode, damaged } from "./coding.js";
import {
  LONG_ANSWER_MS,
  within,
  type Begun,
  type Block,
  type BlockWindow,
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
  FILE_WAITING,
  type JournalFile,
  type JournalTotals,
  type TransferJournal,
} from "./journal.js";
import {
  ARRIVAL_CREDIT_BYTES,
  BLOCK_BYTES,
  blockLength,
  BUNDLE_FILES,
  MAX_SOURCE_RESTARTS,
  PAGE_FILES,
  UPLOAD_PREFIX,
} from "./limits.js";
import type { SpaceBook } from "./space.js";
import { TransferSpace } from "./transfer-space.js";

/** What to do with a file the destination already has. */
export type ExistingFiles = "overwrite" | "keep" | "fail";

/** How far a destination is. */
export interface DestinationProgress extends JournalTotals {
  /** Verified bytes of files that are not finished. */
  bytesOpen: number;
  /** Grows with every sign of work, also where no byte is verified; the number means nothing. */
  work?: number;
}

export interface DestinationOptions {
  existing: ExistingFiles;
  now?: () => number;
  /** The workspace the files put in place so far are in (`DestinationFiles.place`). */
  place?: string;
  /** What was put in place is, or is checked to be, in this workspace. */
  onPlace?(place: string): void;
}

/** Written blocks are synced and recorded together, this many or this long at most. */
const SYNC_BLOCKS = 32;
const SYNC_MS = 500;
/** Unsynced blocks at which writing waits for the disk. */
const MAX_UNSYNCED = 64;
/** Damaged blocks forgotten in one commit. */
const DROP_BLOCKS = 1_000;

interface OpenFile {
  row: JournalFile;
  version: string;
  size: number;
  executable: boolean;
  /** Written and checked; recorded in the journal once synced. */
  blocks: BlockState;
  digest: Digest;
  /** The furthest the hash was seen. */
  hashed: number;
  writing: Set<Promise<void>>;
  unsynced: Array<{ block: number; hash: string }>;
  timer: ReturnType<typeof setTimeout> | null;
  syncing: Promise<void> | null;
  failure: unknown;
}

const SETTLED = new Set([FILE_DONE, FILE_KEPT, FILE_GONE]);
/** After these the file is opened again, and hashed from its start. */
const REOPEN = new Set(["not-open", "hash-failed", "hash-stopped"]);

/** The end a transfer's files arrive at, on this machine. */
export class DestinationEnd implements TransferDestination {
  private readonly open = new Map<number, OpenFile>();
  private readonly turns = new Map<number, Promise<unknown>>();
  /** Steps under way that may outlast a request, by what they do. */
  private readonly steps = new Map<string, Promise<unknown>>();
  private readonly space: TransferSpace;
  private totals_: JournalTotals;
  /** Verified bytes an earlier run left in files not opened again yet. */
  private readonly unopened = new Map<number, number>();
  private place: string | null;
  private moving: Promise<void> | null = null;
  private closed = false;
  /** Bytes checked and written, ever growing. */
  verified = 0;
  private work = 0;
  /** Bytes that may still arrive and count as work before a block is accepted. */
  private credit = ARRIVAL_CREDIT_BYTES;
  /** Files that started again because the source changed. */
  restarted = 0;

  constructor(
    readonly id: string,
    private readonly journal: TransferJournal,
    private readonly files: DestinationFiles,
    space: SpaceBook,
    private readonly options: DestinationOptions,
  ) {
    this.space = new TransferSpace(id, space, files);
    this.totals_ = journal.totals(id, "destination");
    this.place = options.place ?? null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private temp(file: number): string {
    return `${UPLOAD_PREFIX}${this.id}-${file}`;
  }

  private rules(row: JournalFile, executable: boolean): WriteRules {
    return {
      overwrite: this.options.existing === "overwrite" || replaces(row),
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
   * One step for however many requests ask for it: a second one, after the
   * first was lost, waits for the same. Undefined while it is not done.
   */
  private step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    let step = this.steps.get(name) as Promise<T> | undefined;
    if (!step) {
      step = run();
      this.steps.set(name, step);
      const forget = () => void this.steps.delete(name);
      step.then(forget, forget);
    }
    return within(step, LONG_ANSWER_MS);
  }

  /**
   * Every file is listed: refuses what cannot work before any data is sent,
   * and holds the room the transfer needs.
   */
  async seal(): Promise<void> {
    const place = (await this.files.place?.()) ?? null;
    if (this.place !== null && place !== this.place) await this.resetMissing();
    this.space.clear();
    const partial = this.partials();
    for (let after = -1; ;) {
      const page = this.journal.filesAfter(this.id, "destination", after, PAGE_FILES, true);
      if (page.length === 0) break;
      after = page.at(-1)!.file;
      await this.recogniseOwn(page);
      const kept = await this.keepOccupied(page);
      await this.space.add(
        page
          .filter((row) => !kept.has(row.file))
          .map(({ file, path, size }) => ({
            path,
            bytes: Math.max(0, size - (partial.get(file) ?? 0)),
          })),
      );
    }
    this.totals_ = this.journal.totals(this.id, "destination");
    this.unopened.clear();
    for (const [file, bytes] of this.partials())
      if (!this.open.has(file)) this.unopened.set(file, bytes);
    this.space.claim();
    this.place = place;
    if (place !== null) this.options.onPlace?.(place);
  }

  /** Recorded bytes of each unfinished file; a last, shorter block counts as a whole one. */
  private partials(): Map<number, number> {
    const partial = new Map<number, number>();
    for (const [file, blocks] of this.journal.blockCounts(this.id))
      partial.set(file, blocks * BLOCK_BYTES);
    return partial;
  }

  /**
   * Files an earlier list of this transfer put in place may be replaced by
   * this one, whatever is to happen to other files, while they are untouched.
   */
  private async recogniseOwn(page: JournalFile[]): Promise<void> {
    const paths = page.map((row) => row.path);
    for (const { path, size, sha256 } of this.journal.publishedAmong(this.id, paths)) {
      const row = page.find((each) => each.path === path)!;
      if (await this.files.holds(path, size, sha256)) {
        row.expected = sha256;
        this.journal.updateFile(this.id, "destination", row.file, { expected: sha256 });
      } else this.journal.forgetPublished(this.id, path);
    }
  }

  /** Leaves alone, or refuses, what is there and may not be replaced. */
  private async keepOccupied(page: JournalFile[]): Promise<ReadonlySet<number>> {
    if (this.options.existing === "overwrite") return new Set();
    const waiting = page.filter((row) => row.status !== FILE_PUBLISHING && !replaces(row));
    const occupied = await this.files.occupied(waiting.map((row) => row.path));
    const there = waiting.filter((_, index) => occupied[index]);
    if (there.length === 0) return new Set();
    if (this.options.existing === "fail") throw exists(there[0]!.path);
    for (const row of there) {
      if (row.status !== FILE_OPEN) continue;
      await this.files.discard(row.path, this.temp(row.file));
      this.journal.dropBlocks(this.id, row.file);
    }
    this.settle(there.map((row) => ({ ...row, status: FILE_KEPT, sha256: null })));
    return new Set(there.map((row) => row.file));
  }

  /** Another workspace took the place of the one before: what it lacks is sent again. */
  private async resetMissing(): Promise<void> {
    for (let after = -1; ;) {
      const page = this.journal.presentAfter(this.id, after, PAGE_FILES);
      if (page.length === 0) return;
      after = page.at(-1)!.file;
      const occupied = await this.files.occupied(page.map((row) => row.path));
      const missing: JournalFile[] = [];
      for (const [index, row] of page.entries()) {
        const { path, size, sha256 } = row;
        const there =
          occupied[index] &&
          (row.status === FILE_KEPT ||
            (sha256 !== null && (await this.files.holds(path, size, sha256))));
        if (!there) missing.push(row);
      }
      this.journal.settleFiles(
        this.id,
        missing.map((row) => ({ ...row, status: FILE_WAITING, sha256: null })),
      );
    }
  }

  /** Refuses to settle a file in another workspace; the next first `pending` looks at it. */
  private async samePlace(): Promise<void> {
    if (this.place === null || (await this.files.place?.()) === this.place) return;
    throw transient("workspace-replaced", "The environment has a new workspace.");
  }

  private async moveOver(): Promise<void> {
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    await this.seal();
  }

  /** Verified bytes of files that are not finished. */
  private partial(): number {
    let bytes = 0;
    for (const file of this.open.values()) bytes += file.blocks.bytes;
    for (const held of this.unopened.values()) bytes += held;
    return bytes;
  }

  /** Files and bytes settled so far, and the bytes of the open ones. */
  progress(): DestinationProgress {
    for (const open of this.open.values()) {
      if (open.digest.at <= open.hashed) continue;
      open.hashed = open.digest.at;
      this.work += 1;
    }
    return { ...this.totals_, bytesOpen: this.partial(), work: this.work };
  }

  /**
   * Bytes of a request came in, on a link so slow that a whole block takes
   * long. They count as work only so far: a route on which none is ever
   * accepted makes no progress.
   */
  arrived(bytes: number): void {
    if (this.credit <= 0) return;
    this.credit -= bytes;
    this.work += 1;
  }

  private settle(
    rows: ReadonlyArray<Pick<JournalFile, "file" | "size" | "status" | "sha256">>,
  ): void {
    this.journal.settleFiles(this.id, rows);
    for (const { file, status, size } of rows) {
      this.unopened.delete(file);
      const kind =
        status === FILE_DONE ? "Done" : status === FILE_KEPT ? "Kept" : ("Gone" as const);
      this.totals_[`files${kind}`] += 1;
      this.totals_[`bytes${kind}`] += size;
    }
    this.progressed(0);
  }

  private progressed(bytes: number): void {
    this.verified += bytes;
    this.work += 1;
    this.credit = ARRIVAL_CREDIT_BYTES;
  }

  private row(file: number): JournalFile {
    if (this.closed) throw transient("closed", "The transfer is not open on that machine.");
    const row = this.journal.file(this.id, "destination", file);
    if (!row) throw fatal("unknown-file", "That file is not part of this transfer.");
    return row;
  }

  async pending(after: number): Promise<PendingFile[]> {
    if (after < 0 && this.place !== null && (await this.files.place?.()) !== this.place) {
      if (!this.moving) {
        this.moving = this.moveOver().finally(() => {
          this.moving = null;
        });
        this.moving.catch(() => undefined);
      }
      const moved = await within(
        this.moving.then(() => true),
        LONG_ANSWER_MS,
      );
      if (!moved)
        throw transient("workspace-replaced", "Checking what the new workspace already has.");
    }
    return this.journal
      .filesAfter(this.id, "destination", after, PAGE_FILES, true)
      .map(({ file, size }) => ({ file, size }));
  }

  async begin(file: number, info: SourceFile): Promise<Begun> {
    const begun = await this.step(`begin ${file} ${info.version}`, () =>
      this.inTurn(file, () => this.beginNow(file, info)),
    );
    return begun ?? { state: "working" };
  }

  private async beginNow(file: number, info: SourceFile): Promise<Begun> {
    let row = this.row(file);
    if (SETTLED.has(row.status)) return { state: "settled" };
    const current = this.open.get(file);
    if (current?.version === info.version && !current.failure)
      return { state: "open", ...(await current.blocks.windowFrom(0)) };
    if (current) await this.shut(current);
    await this.samePlace();
    if (await this.alreadyPublished(row)) return { state: "settled" };

    const needed = row.size - this.held(file);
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
    // Open before the temporary file exists, so that cleaning up knows of it.
    this.journal.updateFile(this.id, "destination", file, {
      status: FILE_OPEN,
      size: info.size,
      executable: info.executable,
      sha256: null,
    });
    const prepared = await this.files.prepare(
      row.path,
      this.temp(file),
      info.size,
      this.rules(row, info.executable),
    );
    await this.samePlace();
    if (prepared.state === "exists") {
      this.space.changed(row.path, -needed);
      this.keep(row);
      return { state: "settled" };
    }
    // A block that reaches past the end of the file is not there any more.
    if (prepared.length < info.size)
      this.journal.dropBlocksFrom(this.id, file, Math.floor(prepared.length / BLOCK_BYTES));
    this.journal.updateFile(this.id, "destination", file, { version: info.version });
    const blocks = await BlockState.read(info.size, {
      list: (from, to) => this.journal.blocks(this.id, file, from, to),
      count: (from, to) => this.journal.countBlocks(this.id, file, from, to),
    });
    this.space.changed(row.path, info.size - blocks.bytes - needed);
    const opened: OpenFile = {
      row,
      version: info.version,
      size: info.size,
      executable: info.executable,
      blocks,
      digest: this.files.digest(row.path, info.size),
      hashed: 0,
      writing: new Set(),
      unsynced: [],
      timer: null,
      syncing: null,
      failure: null,
    };
    advance(opened);
    this.unopened.delete(file);
    this.open.set(file, opened);
    return { state: "open", ...(await blocks.windowFrom(0)) };
  }

  async window(file: number, version: string, from: number): Promise<BlockWindow> {
    return this.opened(file, version).blocks.windowFrom(from);
  }

  /** Verified bytes of a file that is not open now. */
  private held(file: number): number {
    return this.unopened.get(file) ?? 0;
  }

  /** Whether a publish that went unrecorded had put the file in place. */
  private async alreadyPublished(row: JournalFile): Promise<boolean> {
    if (row.status !== FILE_PUBLISHING || !row.sha256) return false;
    if (!(await this.files.holds(row.path, row.size, row.sha256))) return false;
    await this.files.announce?.(row.path);
    await this.files.discard(row.path, this.temp(row.file));
    this.journal.dropBlocks(this.id, row.file);
    this.space.changed(row.path, this.held(row.file) - row.size);
    this.settle([{ ...row, status: FILE_DONE }]);
    return true;
  }

  private keep(row: JournalFile): void {
    if (this.options.existing === "fail") throw exists(row.path);
    this.journal.dropBlocks(this.id, row.file);
    this.settle([{ ...row, status: FILE_KEPT, sha256: null }]);
  }

  private opened(file: number, version: string): OpenFile {
    const open = this.open.get(file);
    if (!open || open.version !== version || this.closed) throw notOpen();
    if (open.failure) throw open.failure;
    return open;
  }

  async write(file: number, version: string, block: number, coded: Block): Promise<void> {
    const open = this.opened(file, version);
    if (!Number.isSafeInteger(block) || block < 0 || block >= open.blocks.count)
      throw fatal("unknown-block", "That block is not part of the file.");
    if (open.blocks.has(block)) return;
    if (coded.size !== blockLength(open.size, BLOCK_BYTES, block)) throw damaged();
    const data = await decode(coded);
    if ((await hashBlock(data)) !== coded.hash) throw damaged();
    await this.space.allow(open.row.path, data.length);
    if (this.opened(file, version) !== open) throw notOpen();
    const writing = this.files.write(open.row.path, block * BLOCK_BYTES, data);
    open.writing.add(writing);
    try {
      await writing;
    } catch (error) {
      throw this.lost(open, error);
    } finally {
      open.writing.delete(writing);
    }
    if (open.blocks.has(block)) return;
    open.blocks.add(block);
    this.space.changed(open.row.path, -data.length);
    open.unsynced.push({ block, hash: coded.hash });
    advance(open);
    this.progressed(data.length);
    if (open.unsynced.length >= SYNC_BLOCKS) {
      const synced = this.sync(open);
      if (open.unsynced.length >= MAX_UNSYNCED) await synced;
    } else open.timer ??= setTimeout(() => void this.sync(open), SYNC_MS);
  }

  /**
   * A file that is not open any more, because its container stopped, or that
   * could not be hashed is opened again by the next `begin`. What was not
   * recorded is sent again.
   */
  private lost(open: OpenFile, error: unknown): unknown {
    if (REOPEN.has(asTransferError(error).code)) open.failure ??= error;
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
    const { file, path } = open.row;
    this.open.delete(file);
    this.unopened.set(file, open.blocks.bytes);
    await this.settleWrites(open);
    await this.files.release(path);
  }

  async commit(file: number, version: string, sha256: string): Promise<Committed> {
    const committed = await this.step(`commit ${file} ${version}`, () =>
      this.inTurn(file, () => this.commitNow(file, version, sha256)),
    );
    return committed ?? { state: "hashing", at: this.open.get(file)?.digest.at ?? 0 };
  }

  private async commitNow(file: number, version: string, sha256: string): Promise<Committed> {
    const row = this.row(file);
    if (SETTLED.has(row.status)) return { state: "settled" };
    const open = this.opened(file, version);
    if (!open.blocks.complete) return { state: "incomplete" };
    const actual = await within(open.digest.sha256, LONG_ANSWER_MS).catch((error: unknown) => {
      throw this.lost(open, error);
    });
    if (actual === undefined) return { state: "hashing", at: open.digest.at };
    await this.settleWrites(open);
    if (open.failure) throw open.failure;
    if (actual !== sha256) {
      if ((await this.dropDamaged(open)) === 0) await this.startOver(open);
      return { state: "incomplete" };
    }
    this.journal.updateFile(this.id, "destination", file, { status: FILE_PUBLISHING, sha256 });
    let outcome: "published" | "exists";
    try {
      outcome = await this.files.publish(
        open.row.path,
        open.size,
        this.rules(open.row, open.executable),
      );
    } catch (error) {
      if (asTransferError(error).code === "staged-changed") {
        // Its hash says nothing about what is in it now: blocks that differ
        // are sent again, and the file is hashed from its start.
        this.journal.updateFile(this.id, "destination", file, { status: FILE_OPEN, sha256: null });
        await this.dropDamaged(open);
        return { state: "incomplete" };
      }
      // It may be in place all the same, so the next `begin` looks there first.
      await this.shut(open).catch(() => undefined);
      throw error;
    }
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
   * Finds the blocks that are not what was recorded, so that only they are
   * sent again, and closes the file. Answers how many there were.
   */
  private async dropDamaged(open: OpenFile): Promise<number> {
    const { file, path } = open.row;
    let bad: number[] = [];
    let dropped = 0;
    let bytes = 0;
    const drop = () => {
      this.journal.dropBlocks(this.id, file, bad);
      dropped += bad.length;
      bad = [];
    };
    for (let block = 0; block < open.blocks.count; block += 1) {
      const length = blockLength(open.size, BLOCK_BYTES, block);
      const data = await this.files.read(path, block * BLOCK_BYTES, length);
      if ((await hashBlock(data)) === this.journal.blockHash(this.id, file, block)) continue;
      bytes += length;
      if (bad.push(block) >= DROP_BLOCKS) drop();
    }
    if (bad.length > 0) drop();
    await this.shut(open);
    this.unopened.set(file, open.blocks.bytes - bytes);
    this.space.changed(path, bytes);
    return dropped;
  }

  /** Every block is as recorded and the whole is not the source's: from the start again. */
  private async startOver({ row, size }: OpenFile): Promise<void> {
    const { file, path } = row;
    const restarts = row.restarts + 1;
    if (restarts > MAX_SOURCE_RESTARTS)
      throw fatal(
        "hash-mismatch",
        `${path} did not match its SHA-256 at the destination; nothing was written.`,
      );
    this.journal.dropBlocks(this.id, file);
    this.journal.updateFile(this.id, "destination", file, { restarts });
    this.unopened.delete(file);
    this.space.changed(path, size);
    await this.files.discard(path, this.temp(file));
  }

  async bundle(bundle: Bundle): Promise<void> {
    if (bundle.entries.length > BUNDLE_FILES)
      throw fatal("invalid-bundle", "Too many files in one bundle.");
    const data = await decode(bundle);
    await this.samePlace();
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
      this.space.changed(row.path, entry.size - row.size);
    }
    if (ready.length === 0) return;
    for (const { row } of ready) await this.space.allow(row.path, row.size);
    this.journal.settleFiles(
      this.id,
      ready.map(({ row }) => ({ ...row, status: FILE_PUBLISHING })),
    );
    const results = await this.files.writeSmall(ready.map(({ small }) => small));
    await this.samePlace();
    for (const { row } of ready) this.space.changed(row.path, -row.size);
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
      this.space.changed(row.path, this.held(file) - row.size);
      this.settle([{ ...row, status: FILE_GONE, sha256: null }]);
    });
  }

  /**
   * The source has built its list anew, so the numbers of this one lead to
   * other files. What it put in place stays, and is remembered as its own.
   */
  async forgetList(): Promise<void> {
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    await this.discardPartials();
    this.journal.forgetList(this.id);
    this.space.clear();
    this.unopened.clear();
    this.totals_ = this.journal.totals(this.id, "destination");
  }

  /** Throws what waiting can fix; a file that can never be reached again is given up. */
  private async discardPartials(): Promise<void> {
    for (const row of this.journal.openFiles(this.id)) {
      try {
        await this.files.discard(row.path, this.temp(row.file));
      } catch (error) {
        const known = asTransferError(error);
        if (known.kind === "transient") throw known;
      }
    }
  }

  /** Records what arrived and closes the files; the transfer can go on later. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.space.release();
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    await this.files.close();
  }

  /**
   * Removes the temporary files; what is in place stays. Closes in any case,
   * and throws when some could not be reached now.
   */
  async discard(): Promise<void> {
    for (const open of Array.from(this.open.values())) await this.shut(open).catch(() => undefined);
    try {
      await this.discardPartials();
    } finally {
      await this.close();
    }
  }
}

/** Whether the file there may be replaced because it is the one that was compared. */
function replaces(row: JournalFile): boolean {
  return Boolean(row.expected);
}

function advance({ size, blocks, digest }: OpenFile): void {
  digest.advance(Math.min(size, blocks.next * BLOCK_BYTES));
}

function notOpen(): TransferError {
  return transient("not-open", "The file is not open at the destination.");
}

function exists(path: string): TransferError {
  return fatal("exists", `${path} already exists there.`);
}
