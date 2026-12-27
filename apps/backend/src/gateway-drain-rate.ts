/**
 * How far behind an event-stream client may fall before push frames wait
 * (docs/architecture/remote-gateway.md, "Slow clients").
 *
 * The limit is a time, not a size: about {@link PUSH_BACKLOG_TARGET_MS} of the
 * rate this connection has been seen to drain at. A fixed size is either tens
 * of seconds on a phone's link or far too little for a LAN.
 *
 * Only what the gateway itself still holds is visible here. Bytes the kernel,
 * a proxy or a tunnel has accepted count as drained, so the first of a backlog
 * is not seen until those buffers are full.
 */

/** The backlog, in time, that a push frame may be written behind. */
export const PUSH_BACKLOG_TARGET_MS = 1_000;
/** One whole push frame (`PUSH_LIMITS.maxFrameBytes`): less would hold a frame behind itself. */
export const PUSH_BACKLOG_MIN_BYTES = 16 * 1024;
/**
 * The most a backlog is allowed before its own rate is measured. Holding a
 * frame costs a fast client one retry; writing it costs a slow one the whole
 * queue.
 */
export const PUSH_BACKLOG_UNMEASURED_BYTES = 64 * 1024;
/** The rate whose limit is {@link PUSH_BACKLOG_UNMEASURED_BYTES}. */
const UNMEASURED_RATE = (PUSH_BACKLOG_UNMEASURED_BYTES * 1_000) / PUSH_BACKLOG_TARGET_MS;
/** Backlogged time one rate sample covers. */
const SAMPLE_MS = 200;

/** The queued bytes above which push frames wait, for a client draining at `rate` bytes a second. */
export function pushBacklogLimit(rate: number | null, maxBytes: number): number {
  if (rate === null) return Math.min(maxBytes, PUSH_BACKLOG_UNMEASURED_BYTES);
  const target = (rate * PUSH_BACKLOG_TARGET_MS) / 1_000;
  return Math.min(maxBytes, Math.max(PUSH_BACKLOG_MIN_BYTES, target));
}

/**
 * Bytes a second a connection drains, from the intervals in which it had a
 * backlog throughout: an idle or fully drained connection says nothing about
 * how fast the link is. Sampled before each write and each limit check, so no
 * timer is needed. Constant size.
 *
 * An estimate that is too high costs a slow client seconds of queue, and one
 * that is too low costs a fast client a short wait, so it falls faster than it
 * rises: a slower measurement replaces it, a faster one is averaged in, and a
 * new backlog starts no higher than an unmeasured one, because the link may
 * have changed since the last.
 */
export class DrainRateEstimator {
  private last: { at: number; behind: boolean; drained: number } | null = null;
  private busyMs = 0;
  private busyBytes = 0;
  private rate: number | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * `behind`: bytes are queued now. `drained`: bytes the connection has taken
   * since it opened, which only grows. Answers the rate so far.
   */
  sample(behind: boolean, drained: number): number | null {
    const at = this.now();
    const last = this.last;
    this.last = { at, behind, drained };
    if (!last?.behind) {
      if (behind && this.rate !== null) this.rate = Math.min(this.rate, UNMEASURED_RATE);
      return this.rate;
    }
    const elapsed = at - last.at;
    const bytes = Math.max(0, drained - last.drained);
    if (!behind) {
      // It emptied somewhere in this interval, so the interval only bounds the
      // rate from below. That is enough to lift an estimate that is too low.
      if (this.rate !== null && elapsed > 0) {
        this.rate = Math.max(this.rate, (bytes / elapsed) * 1_000);
      }
      this.busyMs = 0;
      this.busyBytes = 0;
      return this.rate;
    }
    this.busyMs += elapsed;
    this.busyBytes += bytes;
    if (this.busyMs < SAMPLE_MS) return this.rate;
    const measured = (this.busyBytes / this.busyMs) * 1_000;
    this.rate = this.rate === null || measured < this.rate ? measured : (this.rate + measured) / 2;
    this.busyMs = 0;
    this.busyBytes = 0;
    return this.rate;
  }
}
