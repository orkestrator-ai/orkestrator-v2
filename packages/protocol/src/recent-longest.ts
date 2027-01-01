/**
 * The longest duration seen within the last minutes, from one number a minute:
 * cheap enough for a path that runs at every timer tick or storage call.
 */
const BUCKET_MS = 60_000;

export class RecentLongest {
  private readonly minutes: number[];
  private readonly longest: number[];

  /** `windowMs`: the longest window that will be asked for. */
  constructor(windowMs: number) {
    const buckets = Math.ceil(windowMs / BUCKET_MS) + 1;
    this.minutes = Array.from({ length: buckets }, () => -1);
    this.longest = Array.from({ length: buckets }, () => 0);
  }

  /** `atMs`: when it ended, on any clock that only moves forward. */
  record(durationMs: number, atMs: number): void {
    const minute = Math.floor(atMs / BUCKET_MS);
    const slot = minute % this.minutes.length;
    if (this.minutes[slot] !== minute) {
      this.minutes[slot] = minute;
      this.longest[slot] = durationMs;
    } else if (durationMs > this.longest[slot]!) this.longest[slot] = durationMs;
  }

  /** Null when nothing was recorded. It can reach back up to a minute further than asked. */
  within(windowMs: number, nowMs: number): number | null {
    const first = Math.floor((nowMs - windowMs) / BUCKET_MS);
    let found: number | null = null;
    for (const [slot, minute] of this.minutes.entries()) {
      if (minute < 0 || minute < first) continue;
      found = Math.max(found ?? 0, this.longest[slot]!);
    }
    return found;
  }
}
