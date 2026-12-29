import { MAX_LANES, START_LANES } from "./limits.js";

const STEP_MS = 1_000;
const LAG_PROBE_MS = 50;
/** The event loop may be late by this much before a transfer steps back. */
const MAX_LAG_MS = 100;
/** Steps a width that did not help is not tried again. */
const REST_STEPS = 10;

/**
 * How many blocks travel at once. It grows while that makes the transfer
 * faster and shrinks when it does not, when a machine says it is busy, and
 * when this process answers late.
 */
export class Lanes {
  readonly limit = MAX_LANES;
  width = START_LANES;
  /** What the link carries lately, in bytes per second. */
  rate = 0;
  private bytes = 0;
  private started = performance.now();
  private best = 0;
  private grew = false;
  private rest = 0;
  private lag = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor() {
    let expected = performance.now() + LAG_PROBE_MS;
    this.timer = setInterval(() => {
      const now = performance.now();
      this.lag = Math.max(this.lag, now - expected);
      expected = now + LAG_PROBE_MS;
      if (now - this.started >= STEP_MS) this.step(now);
    }, LAG_PROBE_MS);
    this.timer.unref?.();
  }

  moved(bytes: number): void {
    this.bytes += bytes;
    if (this.rate === 0) {
      // A first guess, so that compressing can start to pay early.
      const seconds = (performance.now() - this.started) / 1000;
      if (seconds > 0.05) this.rate = this.bytes / seconds;
    }
  }

  busy(): void {
    this.width = Math.max(1, Math.floor(this.width / 2));
    this.grew = false;
    this.rest = REST_STEPS;
  }

  private step(now: number): void {
    const rate = (this.bytes * 1000) / (now - this.started);
    const { lag } = this;
    this.bytes = 0;
    this.started = now;
    this.lag = 0;
    if (rate === 0) return;
    this.rate = this.rate === 0 ? rate : this.rate * 0.5 + rate * 0.5;
    if (lag > MAX_LAG_MS) {
      this.width = Math.max(2, this.width - 1);
      this.grew = false;
      this.rest = REST_STEPS;
      this.best = rate;
      return;
    }
    if (this.grew && rate < this.best * 1.05) {
      this.width -= 1;
      this.grew = false;
      this.rest = REST_STEPS;
      return;
    }
    this.best = Math.max(rate, this.grew ? this.best : 0);
    this.grew = false;
    if (this.rest > 0) this.rest -= 1;
    else if (this.width < this.limit) {
      this.width += 1;
      this.grew = true;
    }
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
