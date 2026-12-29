import type { TransferDestination, TransferSource } from "./ends.js";
import { asTransferError, TransferError } from "./errors.js";
import { pump } from "./pump.js";
import { sleep } from "./sleep.js";
import type { SpeedLimit } from "./speed-limit.js";

const FIRST_PAUSE_MS = 500;
const LONGEST_PAUSE_MS = 30_000;
/** Long enough for a slow link, short enough to notice a dead one. */
const PROVE_MS = 10_000;
/** Files whose hash position is remembered; a few are under way at once. */
const MAX_HASHED = 64;

/** What the run is doing, for the command node and the people watching. */
export interface RunState {
  state:
    | "running"
    /** Lost the connection; tries again by itself. */
    | "waiting"
    | "finished"
    | "failed"
    /** The other machine needs a new pass from the command node. */
    | "needs-pass"
    /** The address did not lead to the right machine. */
    | "refused";
  /** Bytes the destination accepted in this run, as sent. */
  moved: number;
  /** Grows with every sign of work: accepted bytes, settled files, hashed parts. */
  work: number;
  /** How long nothing has moved while waiting. */
  waitingMs: number;
  failure?: { kind: string; code: string; message: string };
}

export interface TransferRunOptions {
  source: TransferSource;
  destination: TransferDestination;
  /** Checks the machines at the other end of the links, before anything else is sent. */
  prove(signal: AbortSignal): Promise<void>;
  speedLimit?: SpeedLimit;
  onBytes?: (bytes: number) => void;
  now?: () => number;
}

/**
 * Moves the data of one transfer until it is done or something other than
 * time must change. A lost connection is tried again with growing pauses, by
 * this machine alone, so that it works without the command node too.
 */
export class TransferRun {
  private readonly stopper = new AbortController();
  private current: RunState["state"] = "running";
  private failure: TransferError | null = null;
  private moved = 0;
  private work = 0;
  /** How far the hash of each file under way was seen. */
  private readonly hashed = new Map<number, number>();
  private lostAt: number | null = null;
  /** Resolves when the run ends by itself or is stopped. */
  readonly settled: Promise<void>;

  constructor(private readonly options: TransferRunOptions) {
    this.settled = this.loop();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async loop(): Promise<void> {
    const { signal } = this.stopper;
    let pause = FIRST_PAUSE_MS;
    while (!signal.aborted) {
      const before = this.work;
      try {
        await this.options.prove(AbortSignal.any([signal, AbortSignal.timeout(PROVE_MS)]));
        await pump({
          source: this.options.source,
          destination: this.options.destination,
          signal,
          speedLimit: this.options.speedLimit,
          onBytes: (bytes) => {
            this.moved += bytes;
            this.worked();
            this.options.onBytes?.(bytes);
          },
          onWork: (file, at) => this.settledOrHashed(file, at),
        });
        this.current = "finished";
        this.failure = null;
        return;
      } catch (error) {
        if (signal.aborted) return;
        const failure = asTransferError(error);
        this.failure = failure;
        if (failure.kind === "fatal") this.current = "failed";
        if (failure.kind === "pass") this.current = "needs-pass";
        if (failure.kind === "identity") this.current = "refused";
        if (["fatal", "pass", "identity"].includes(failure.kind)) return;
        this.current = "waiting";
        this.lostAt ??= this.now();
      }
      if (this.work > before) pause = FIRST_PAUSE_MS;
      await sleep(pause * (0.75 + Math.random() / 2), signal).catch(() => undefined);
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }

  private worked(): void {
    this.work += 1;
    this.current = "running";
    this.lostAt = null;
  }

  private settledOrHashed(file: number, at?: number): void {
    if (at === undefined) this.hashed.delete(file);
    else {
      // After a lost connection the same position is told again.
      if (at <= (this.hashed.get(file) ?? 0)) return;
      if (this.hashed.size >= MAX_HASHED && !this.hashed.has(file)) this.hashed.clear();
      this.hashed.set(file, at);
    }
    this.worked();
  }

  state(): RunState {
    return {
      state: this.current,
      moved: this.moved,
      work: this.work,
      waitingMs: this.lostAt === null ? 0 : Math.max(0, this.now() - this.lostAt),
      ...(this.failure && this.current !== "running"
        ? {
            failure: {
              kind: this.failure.kind,
              code: this.failure.code,
              message: this.failure.message,
            },
          }
        : {}),
    };
  }

  async stop(): Promise<void> {
    this.stopper.abort();
    await this.settled;
  }
}
