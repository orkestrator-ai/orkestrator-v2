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
 * The coalescer does not decide ownership: `send` does (see
 * `terminal-geometry-owner.ts`), and reports what it published through
 * `noteSent`. A view that does not own the size therefore records nothing and
 * keeps trying with each layout change, exactly as before. Every other path
 * that resizes the PTY (the visibility redraw's bounce) reports through
 * `noteSent` too, so the remembered size is the one the PTY was last given.
 *
 * It owns one timer; `dispose()` stops it (AGENTS.md invariant 15).
 */

/** Shortest gap between two layout resizes sent while the size keeps changing. */
export const TERMINAL_RESIZE_INTERVAL_MS = 100;

type TerminalSize = { cols: number; rows: number };

type TimerHandle = ReturnType<typeof setTimeout>;

export type TerminalResizeCoalescerOptions = {
  /** Publishes a size when this view owns it; calls `noteSent` when it does. */
  send: (cols: number, rows: number) => void;
  intervalMs?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
};

export class TerminalResizeCoalescer {
  private last: TerminalSize | null = null;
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
    if (sameSize(this.last, cols, rows)) {
      // Back where the PTY already is: whatever was waiting is stale.
      this.cancelPending();
      return;
    }
    this.pending = { cols, rows };
    if (this.timer !== null) return;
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

  /** Records a size the PTY was given, by this coalescer or any other path. */
  noteSent(cols: number, rows: number): void {
    this.last = { cols, rows };
    if (this.pending && sameSize(this.last, this.pending.cols, this.pending.rows)) {
      this.cancelPending();
    }
  }

  /**
   * Forgets the published size, so the next layout publishes even when it is
   * unchanged: the view's session, ownership or window focus changed, and the
   * PTY may no longer have this view's size.
   */
  forget(): void {
    this.last = null;
  }

  /** Stops the trailing timer and drops anything waiting on it. */
  dispose(): void {
    this.cancelPending();
  }

  private flush(): void {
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
