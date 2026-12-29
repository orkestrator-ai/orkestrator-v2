import type { TransferDestination, TransferSource } from "./ends.js";
import { asTransferError, TransferError } from "./errors.js";
import { pump } from "./pump.js";
import { sleep } from "./sleep.js";
import type { SpeedLimit } from "./speed-limit.js";

const FIRST_PAUSE_MS = 500;
const LONGEST_PAUSE_MS = 30_000;
/** Long enough for a slow link, short enough to notice a dead one. */
const PROVE_MS = 10_000;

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
  /** Bytes moved by this run, as sent. */
  moved: number;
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
      const before = this.moved;
      try {
        await this.options.prove(AbortSignal.any([signal, AbortSignal.timeout(PROVE_MS)]));
        await pump({
          source: this.options.source,
          destination: this.options.destination,
          signal,
          speedLimit: this.options.speedLimit,
          onBytes: (bytes) => {
            this.moved += bytes;
            this.current = "running";
            this.lostAt = null;
            this.options.onBytes?.(bytes);
          },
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
      if (this.moved > before) pause = FIRST_PAUSE_MS;
      await sleep(pause * (0.75 + Math.random() / 2), signal).catch(() => undefined);
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }

  state(): RunState {
    return {
      state: this.current,
      moved: this.moved,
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
