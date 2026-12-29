import {
  hasBit,
  type Begun,
  type Block,
  type BlockWindow,
  type PendingFile,
  type TransferDestination,
  type TransferSource,
} from "./ends.js";
import { asTransferError, fatal, transient, TransferError } from "./errors.js";
import type { SourceFile } from "./files.js";
import { Lanes } from "./lanes.js";
import {
  BLOCK_BYTES,
  blockCount,
  blockLength,
  BUNDLE_BYTES,
  BUNDLE_FILE_BYTES,
  BUNDLE_FILES,
  MAX_DAMAGED_BLOCKS,
  WINDOW_BLOCKS,
} from "./limits.js";
import { sleep } from "./sleep.js";
import type { SpeedLimit } from "./speed-limit.js";

/** Large files under way at once. */
const MAX_OPEN_FILES = 4;
/** A task may fail this often in a row for a passing reason before the run stops. */
const MAX_TASK_FAILURES = 3;

/** Lets a program that is writing the source file get further. */
const REOPEN_PAUSE_MS = 250;

type Task = () => Promise<void>;

interface Job {
  file: number;
  info: SourceFile | null;
  /** The blocks whose state is known; those before it were all sent or there. */
  window: BlockWindow;
  /** The next window is being asked for. */
  loading: boolean;
  next: number;
  again: number[];
  active: number;
  state: "new" | "opening" | "open" | "finishing";
  damaged: number;
  /** The block whose lane opens the file again, because its source changed. */
  reopener: number | null;
}

export interface PumpOptions {
  source: TransferSource;
  destination: TransferDestination;
  signal: AbortSignal;
  /** This machine's own limit; left out for a copy that stays on it. */
  speedLimit?: SpeedLimit;
  /** Bytes the destination accepted, as sent. */
  onBytes?: (bytes: number) => void;
  /**
   * Something that no byte tells was achieved: a file is settled, or the hash
   * of `file` has reached `at`.
   */
  onWork?: (file: number, at?: number) => void;
}

/**
 * Copies everything the destination still misses, several blocks at once.
 * It keeps nothing: what is done is in the destination's journal, so a pump
 * that stops for any reason is simply started again, on any route.
 *
 * Resolves when every file is settled. Rejects with the first
 * {@link TransferError} that sending the same thing again cannot settle.
 */
export async function pump(options: PumpOptions): Promise<void> {
  await new Pump(options).run();
}

class Pump {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private readonly lanes = new Lanes();
  private readonly small: PendingFile[] = [];
  private readonly large: number[] = [];
  private readonly jobs: Job[] = [];
  private readonly bundles: Task[] = [];
  private cursor = -1;
  private loading = false;
  private exhausted = false;
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(private readonly options: PumpOptions) {
    this.signal = AbortSignal.any([options.signal, this.stop.signal]);
  }

  async run(): Promise<void> {
    let failure: unknown = null;
    const running = new Set<Promise<void>>();
    const lane = async (index: number) => {
      try {
        for (;;) {
          this.signal.throwIfAborted();
          const task = index < this.lanes.width ? this.take() : null;
          if (task) {
            this.active += 1;
            try {
              await task();
            } finally {
              this.active -= 1;
              this.wake();
            }
          } else if (this.finished()) return;
          else await this.changed();
        }
      } catch (error) {
        failure ??= error;
        this.stop.abort();
        this.wake();
      }
    };
    const abort = () => this.wake();
    this.signal.addEventListener("abort", abort);
    try {
      for (let index = 0; index < this.lanes.limit; index += 1) running.add(lane(index));
      await Promise.all(running);
    } finally {
      this.signal.removeEventListener("abort", abort);
      this.lanes.stop();
    }
    if (this.options.signal.aborted) throw transient("stopped", "The transfer was stopped.");
    if (failure) throw asTransferError(failure);
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private finished(): boolean {
    return (
      this.exhausted &&
      this.active === 0 &&
      this.jobs.length === 0 &&
      this.small.length === 0 &&
      this.large.length === 0 &&
      this.bundles.length === 0
    );
  }

  /** Runs a task, again after a lost connection, until it settles. */
  private async persist<T>(task: () => Promise<T>): Promise<T> {
    for (let failures = 1; ; failures += 1) {
      try {
        return await task();
      } catch (error) {
        const known = asTransferError(error);
        if (known.code === "busy") this.lanes.busy();
        if (known.kind !== "transient" || failures >= MAX_TASK_FAILURES || this.signal.aborted)
          throw known;
        await sleep(100 * failures, this.signal);
      }
    }
  }

  private take(): Task | null {
    if (!this.exhausted && !this.loading && this.small.length + this.large.length < BUNDLE_FILES) {
      this.loading = true;
      return () => this.persist(() => this.load());
    }
    const again = this.bundles.pop();
    if (again) return again;
    // Small files and blocks share the lanes, so that neither waits for the other.
    const bundle = this.active % 2 === 0 || this.jobs.length === 0;
    if (bundle && this.small.length > 0) return this.takeBundle();
    for (const job of this.jobs) {
      const task = this.takeBlock(job);
      if (task) return task;
    }
    if (this.large.length > 0 && this.jobs.length < MAX_OPEN_FILES) {
      const job: Job = {
        file: this.large.shift()!,
        info: null,
        window: { at: 0, have: new Uint8Array() },
        loading: false,
        next: 0,
        again: [],
        active: 0,
        state: "opening",
        damaged: 0,
        reopener: null,
      };
      this.jobs.push(job);
      return () => this.persist(() => this.open(job));
    }
    return this.small.length > 0 ? this.takeBundle() : null;
  }

  private async load(): Promise<void> {
    try {
      const page = await this.options.destination.pending(this.cursor, this.signal);
      for (const entry of page) {
        if (entry.size <= BUNDLE_FILE_BYTES) this.small.push(entry);
        else this.large.push(entry.file);
        this.cursor = entry.file;
      }
      this.exhausted = page.length === 0;
      this.loading = false;
    } finally {
      this.wake();
    }
  }

  private takeBundle(): Task {
    const files: number[] = [];
    let bytes = 0;
    while (this.small.length > 0 && files.length < BUNDLE_FILES) {
      const next = this.small[0]!;
      if (files.length > 0 && bytes + next.size > BUNDLE_BYTES) break;
      files.push(next.file);
      bytes += next.size;
      this.small.shift();
    }
    return () => this.persist(() => this.bundle(files, 0));
  }

  private async bundle(files: readonly number[], damaged: number): Promise<void> {
    const { source, destination } = this.options;
    const bundle = await source.bundle(files, this.lanes.rate, this.signal);
    const sent = new Set(bundle.entries.map(({ file }) => file));
    // What cannot be bundled any more travels, or fails, on its own.
    const alone = files.filter((file) => !sent.has(file));
    if (bundle.entries.length > 0) {
      await this.options.speedLimit?.take(bundle.data.length, this.signal);
      try {
        await destination.bundle(bundle, this.lanes.rate, this.signal);
      } catch (error) {
        if (!(error instanceof TransferError) || error.kind !== "damaged") throw error;
        if (damaged + 1 >= MAX_DAMAGED_BLOCKS) throw brokenRoute();
        this.bundles.push(() => this.persist(() => this.bundle(files, damaged + 1)));
        return;
      }
      this.moved(bundle.data.length);
    }
    this.large.push(...alone);
  }

  /** Only what the destination has accepted counts: a route that loses it all is broken. */
  private moved(bytes: number): void {
    this.lanes.moved(bytes);
    this.options.onBytes?.(bytes);
  }

  private takeBlock(job: Job): Task | null {
    if (job.state !== "open" || !job.info) return null;
    const { size, version } = job.info;
    const block = job.again.pop() ?? this.nextBlock(job);
    if (block !== null) {
      job.active += 1;
      return async () => {
        try {
          await this.persist(() => this.block(job, version, block));
          if (job.state === "opening" && job.reopener === block) {
            job.reopener = null;
            await sleep(REOPEN_PAUSE_MS, this.signal);
            await this.persist(() => this.open(job));
          }
        } finally {
          job.active -= 1;
        }
      };
    }
    if (job.loading) return null;
    if (job.next < blockCount(size, BLOCK_BYTES)) {
      job.loading = true;
      return () => this.nextWindow(job, version);
    }
    if (job.active > 0) return null;
    job.state = "finishing";
    return () => this.finish(job);
  }

  /** The next missing block of the window; null once there is none in it. */
  private nextBlock(job: Job): number | null {
    const { at, have } = job.window;
    const end = Math.min(at + have.length * 8, blockCount(job.info!.size, BLOCK_BYTES));
    while (job.next < end) {
      const block = job.next++;
      if (!hasBit(have, block - at)) return block;
    }
    return null;
  }

  private async nextWindow(job: Job, version: string): Promise<void> {
    const { destination } = this.options;
    try {
      const window = await this.persist(() =>
        destination.window(job.file, version, job.next, this.signal),
      );
      // The file may have started again meanwhile, with a window of its own.
      if (job.state !== "open" || job.info?.version !== version) return;
      this.show(job, window, job.next);
    } catch (error) {
      if (job.state === "open" && job.info?.version === version) throw error;
    } finally {
      job.loading = false;
    }
  }

  /** Goes on with a window the destination answered, at or after block `from`. */
  private show(job: Job, window: BlockWindow, from: number): void {
    const { at, have } = window;
    const count = blockCount(job.info!.size, BLOCK_BYTES);
    const known =
      at === count
        ? have.length === 0
        : at >= from &&
          at < count &&
          at % WINDOW_BLOCKS === 0 &&
          have.length === Math.ceil(Math.min(WINDOW_BLOCKS, count - at) / 8);
    if (!known) throw fatal("protocol", "The destination answered with an unknown list of blocks.");
    job.window = window;
    job.next = at;
  }

  private async open(job: Job): Promise<void> {
    const { source, destination } = this.options;
    const info = await source.open(job.file, this.signal);
    if ("gone" in info) {
      await destination.gone(job.file, this.signal);
      this.done(job);
      return;
    }
    let begun: Begun;
    do {
      begun = await destination.begin(job.file, info, this.signal);
      this.signal.throwIfAborted();
    } while (begun.state === "working");
    if (begun.state === "settled") {
      this.done(job);
      return;
    }
    job.info = info;
    this.show(job, begun, 0);
    job.again = [];
    job.state = "open";
  }

  private done(job: Job): void {
    this.options.onWork?.(job.file);
    this.jobs.splice(this.jobs.indexOf(job), 1);
  }

  private async block(job: Job, version: string, block: number): Promise<void> {
    const { source, destination } = this.options;
    if (job.info?.version !== version || job.state !== "open") return;
    let data: Block;
    try {
      data = await source.block(job.file, version, block, this.lanes.rate, this.signal);
      if (data.size !== blockLength(job.info.size, BLOCK_BYTES, block))
        throw transient("protocol", "A block had another size than announced.");
      await this.options.speedLimit?.take(data.data.length, this.signal);
      await destination.write(job.file, version, block, data, this.lanes.rate, this.signal);
    } catch (error) {
      const known = asTransferError(error);
      // Another lane noticed first; every block of that version is void.
      if (job.info.version !== version || job.state !== "open") return;
      if (known.kind === "changed") {
        job.state = "opening";
        job.reopener = block;
        return;
      }
      if (known.kind !== "damaged") throw known;
      job.damaged += 1;
      if (job.damaged > MAX_DAMAGED_BLOCKS) throw brokenRoute();
      job.again.push(block);
      return;
    }
    this.moved(data.data.length);
  }

  private async finish(job: Job): Promise<void> {
    if (await this.persist(() => this.verify(job))) {
      this.done(job);
      return;
    }
    job.state = "opening";
    await sleep(REOPEN_PAUSE_MS, this.signal);
    await this.persist(() => this.open(job));
  }

  /** Checks the whole file and puts it in place; false when blocks must be sent again. */
  private async verify(job: Job): Promise<boolean> {
    const { source, destination } = this.options;
    const { version } = job.info!;
    let sha256: string | undefined;
    try {
      while (sha256 === undefined) {
        const answer = await source.digest(job.file, version, this.signal);
        ({ sha256 } = answer);
        this.options.onWork?.(job.file, answer.at);
      }
    } catch (error) {
      if (asTransferError(error).kind === "changed") return false;
      throw error;
    }
    for (;;) {
      const { state, at = 0 } = await destination.commit(job.file, version, sha256, this.signal);
      this.signal.throwIfAborted();
      if (state === "settled") return true;
      if (state === "hashing") {
        this.options.onWork?.(job.file, at);
        continue;
      }
      job.damaged += 1;
      if (job.damaged > MAX_DAMAGED_BLOCKS) throw brokenRoute();
      return false;
    }
  }
}

function brokenRoute(): TransferError {
  return transient("damaged-route", "Blocks kept arriving damaged.");
}
