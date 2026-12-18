export const NATIVE_READ_BACKOFF_INITIAL_MS = 500;
export const NATIVE_READ_BACKOFF_MAX_MS = 8000;

/** Timer seam so tests can drive the schedule without waiting in real time. */
export interface NativeReadBackoffTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: NativeReadBackoffTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Coalesce poll ticks and push invalidations until the next retry. The retry
 * invalidates the shared coordinator, so hidden views stay paused. Explicit
 * reads (including post-mutation reconciliation) always bypass this gate.
 */
export class NativeReadBackoff {
  private timer?: unknown;
  private delay = NATIVE_READ_BACKOFF_INITIAL_MS;

  constructor(private readonly timers: NativeReadBackoffTimers = realTimers) {}

  get waiting() {
    return this.timer !== undefined;
  }

  /** The delay the next {@link retry} will wait. */
  get nextDelayMs() {
    return this.delay;
  }

  retry(invalidate: () => void) {
    if (this.waiting) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      invalidate();
    }, this.delay);
    this.delay = Math.min(NATIVE_READ_BACKOFF_MAX_MS, this.delay * 2);
  }

  reset() {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    this.delay = NATIVE_READ_BACKOFF_INITIAL_MS;
  }
}
