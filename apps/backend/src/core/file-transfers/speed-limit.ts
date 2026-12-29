import { sleep } from "./sleep.js";

/**
 * This machine's own speed limit for transfers, shared by all of them. Off
 * unless the user set one. Bytes are let through as the limit earns them.
 */
export class SpeedLimit {
  private rate = 0;
  /** When the bytes let through so far are paid for. */
  private paidAt = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Bytes per second; 0 for no limit. */
  set(rate: number): void {
    const next = Number.isFinite(rate) && rate > 0 ? rate : 0;
    if (next === this.rate) return;
    this.rate = next;
    this.paidAt = 0;
  }

  async take(bytes: number, signal: AbortSignal): Promise<void> {
    if (this.rate === 0 || bytes === 0) return;
    const now = this.now();
    // Up to a quarter of a second may be spent at once.
    const start = Math.max(this.paidAt, now - 250);
    this.paidAt = start + (bytes / this.rate) * 1000;
    if (this.paidAt > now) await sleep(this.paidAt - now, signal);
  }
}
