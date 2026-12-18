import { describe, expect, test } from "bun:test";
import {
  NATIVE_READ_BACKOFF_INITIAL_MS,
  NATIVE_READ_BACKOFF_MAX_MS,
  NativeReadBackoff,
  type NativeReadBackoffTimers,
} from "./native-read-backoff";

function fakeTimers() {
  let nextId = 1;
  const pending = new Map<number, { run: () => void; ms: number }>();
  const scheduled: number[] = [];
  const timers: NativeReadBackoffTimers = {
    set(run, ms) {
      const id = nextId++;
      pending.set(id, { run, ms });
      scheduled.push(ms);
      return id;
    },
    clear(handle) {
      pending.delete(handle as number);
    },
  };
  const fire = () => {
    const entries = Array.from(pending);
    pending.clear();
    for (const [, entry] of entries) entry.run();
  };
  return { timers, pending, scheduled, fire };
}

describe("NativeReadBackoff", () => {
  test("doubles the delay on each overloaded round up to the 8 s cap", () => {
    const clock = fakeTimers();
    const backoff = new NativeReadBackoff(clock.timers);
    let invalidations = 0;
    for (let round = 0; round < 7; round += 1) {
      backoff.retry(() => (invalidations += 1));
      expect(backoff.waiting).toBe(true);
      clock.fire();
      expect(backoff.waiting).toBe(false);
    }
    expect(clock.scheduled).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(invalidations).toBe(7);
    expect(backoff.nextDelayMs).toBe(NATIVE_READ_BACKOFF_MAX_MS);
  });

  test("coalesces repeated retries while one is waiting", () => {
    const clock = fakeTimers();
    const backoff = new NativeReadBackoff(clock.timers);
    let invalidations = 0;
    backoff.retry(() => (invalidations += 1));
    backoff.retry(() => (invalidations += 100));
    backoff.retry(() => (invalidations += 100));
    expect(clock.pending.size).toBe(1);
    expect(clock.scheduled).toEqual([500]);
    clock.fire();
    expect(invalidations).toBe(1);
    // The coalesced calls did not advance the schedule either.
    expect(backoff.nextDelayMs).toBe(1000);
  });

  test("reset cancels the pending retry and restarts the schedule", () => {
    const clock = fakeTimers();
    const backoff = new NativeReadBackoff(clock.timers);
    let invalidations = 0;
    backoff.retry(() => (invalidations += 1));
    clock.fire();
    backoff.retry(() => (invalidations += 1));
    expect(clock.scheduled).toEqual([500, 1000]);
    backoff.reset();
    expect(backoff.waiting).toBe(false);
    expect(clock.pending.size).toBe(0);
    clock.fire();
    expect(invalidations).toBe(1);
    expect(backoff.nextDelayMs).toBe(NATIVE_READ_BACKOFF_INITIAL_MS);
    backoff.retry(() => (invalidations += 1));
    expect(clock.scheduled.at(-1)).toBe(NATIVE_READ_BACKOFF_INITIAL_MS);
  });

  test("uses real timers by default and reset leaves none behind", async () => {
    const backoff = new NativeReadBackoff();
    let invalidations = 0;
    backoff.retry(() => (invalidations += 1));
    backoff.reset();
    await Bun.sleep(NATIVE_READ_BACKOFF_INITIAL_MS + 50);
    expect(invalidations).toBe(0);
  });
});
