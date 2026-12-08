/**
 * Coalesces the PTY resizes a terminal's layout produces.
 *
 * A splitter, sidebar or window drag refits the terminal every frame. Fitting
 * stays per frame so the terminal follows the drag locally, but each resize
 * sent to the backend resizes its headless terminal, schedules a checkpoint and
 * makes a full-screen program redraw. So:
 *
 * - A size equal to the last one this view published is not sent again.
 * - The first change after a quiet period is sent at once, so a single layout
 *   change (opening a panel) costs no latency.
 * - Further changes inside `TERMINAL_RESIZE_INTERVAL_MS` wait on a trailing
 *   timer that sends the latest size when it fires. Throttling may delay a
 *   resize; it never drops the final one.
 *
 * Layout, claims and the visibility redraw share one acknowledgement record.
 * Only a delivered size can suppress a later layout once its send settles.
 *
 * It owns one timer; `dispose()` stops it (AGENTS.md invariant 15).
 */

/** Shortest gap between two layout resizes sent while the size keeps changing. */
export const TERMINAL_RESIZE_INTERVAL_MS = 100;

type TerminalSize = { cols: number; rows: number };

type TimerHandle = ReturnType<typeof setTimeout>;

export type TerminalResizeCoalescerOptions = {
  /** Starts an ownership-checked publication via `publish`. */
  send: (cols: number, rows: number) => void;
  intervalMs?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
};

export class TerminalResizeCoalescer {
  private last: TerminalSize | null = null;
  private inFlight: TerminalSize | null = null;
  private pending: TerminalSize | null = null;
  private timer: TimerHandle | null = null;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private readonly send: (cols: number, rows: number) => void;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly setTimeoutFn: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly clearTimeoutFn: (handle: TimerHandle) => void;

  constructor(options: TerminalResizeCoalescerOptions) {
    this.send = options.send;
    this.intervalMs = options.intervalMs ?? TERMINAL_RESIZE_INTERVAL_MS;
    this.now = options.now ?? (() => performance.now());
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
  }

  /** A layout produced this size: publish it now, later, or not at all. */
  request(cols: number, rows: number): void {
    if (sameSize(this.inFlight ?? this.last, cols, rows)) {
      // Back where the PTY already is: whatever was waiting is stale.
      this.cancelPending();
      return;
    }
    this.pending = { cols, rows };
    this.schedulePending();
  }

  private schedulePending(): void {
    if (!this.pending || this.inFlight || this.timer !== null) return;
    const waitMs = this.lastAttemptAt + this.intervalMs - this.now();
    if (waitMs <= 0) {
      this.flush();
      return;
    }
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.flush();
    }, waitMs);
  }

  /** Send geometry now, committing its size only on a current positive reply. */
  async publish(
    cols: number,
    rows: number,
    send: (cols: number, rows: number) => boolean | Promise<boolean>,
    discardPending = false,
  ): Promise<void> {
    if (discardPending) this.cancelPending();
    const attempt = { cols, rows };
    this.inFlight = attempt;
    this.last = null;
    try {
      const result = send(cols, rows);
      const applied = typeof result === "boolean" ? result : await result;
      if (this.inFlight === attempt && applied) {
        this.last = attempt;
        if (this.pending && sameSize(attempt, this.pending.cols, this.pending.rows)) {
          this.cancelPending();
        }
      }
    } finally {
      if (this.inFlight === attempt) {
        this.inFlight = null;
        this.schedulePending();
      }
    }
  }

  /** Invalidate geometry and queued work across session, ownership or focus changes. */
  forget(): void {
    this.cancelPending();
    this.last = null;
    this.inFlight = null;
    this.lastAttemptAt = Number.NEGATIVE_INFINITY;
  }

  dispose(): void {
    this.forget();
  }

  private flush(): void {
    if (this.inFlight) return;
    const next = this.pending;
    this.pending = null;
    if (!next || sameSize(this.last, next.cols, next.rows)) return;
    this.lastAttemptAt = this.now();
    this.send(next.cols, next.rows);
  }

  private cancelPending(): void {
    this.pending = null;
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }
}

function sameSize(size: TerminalSize | null, cols: number, rows: number): boolean {
  return size !== null && size.cols === cols && size.rows === rows;
}
