/**
 * The longest duration seen within the last minutes. It keeps only what can
 * still become the longest: a later duration at least as long makes an earlier
 * one pointless, so what is kept gets shorter from the oldest to the newest.
 * Cheap enough for a path that runs at every timer tick or storage call.
 */

/** One entry a second at most, which bounds the list. */
const SLOT_MS = 1_000;

interface Entry {
  atMs: number;
  durationMs: number;
}

export class RecentLongest {
  private readonly entries: Entry[] = [];

  /** `windowMs`: the longest window that will be asked for. */
  constructor(private readonly windowMs: number) {}

  /** `atMs`: when it ended, on any clock that only moves forward. */
  record(durationMs: number, atMs: number): void {
    const { entries } = this;
    while (entries.length && entries[0]!.atMs < atMs - this.windowMs) entries.shift();
    while (entries.length && entries.at(-1)!.durationMs <= durationMs) entries.pop();
    const last = entries.at(-1);
    // A shorter one within the same second would outlive the longer by less than that.
    if (last && Math.floor(last.atMs / SLOT_MS) === Math.floor(atMs / SLOT_MS)) return;
    entries.push({ atMs, durationMs });
  }

  /** Of those that ended in the last `windowMs`. Null when there was none. */
  within(windowMs: number, nowMs: number): number | null {
    return this.entries.find(({ atMs }) => atMs >= nowMs - windowMs)?.durationMs ?? null;
  }
}
