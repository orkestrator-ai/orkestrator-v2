import { describe, expect, test } from "bun:test";
import { TERMINAL_RESIZE_INTERVAL_MS, TerminalResizeCoalescer } from "./terminal-resize-coalescer";

/** A manual clock and timer queue, so the throttle is driven frame by frame. */
function harness(options: { owned?: () => boolean } = {}) {
  let now = 0;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const sendTimes: number[] = [];
  const sent: Array<[number, number]> = [];
  const owned = options.owned ?? (() => true);
  const coalescer: TerminalResizeCoalescer = new TerminalResizeCoalescer({
    send: (cols, rows) => {
      if (!owned()) return;
      void coalescer.publish(cols, rows, () => {
        sendTimes.push(now);
        sent.push([cols, rows]);
        return true;
      });
    },
    now: () => now,
    setTimeoutFn: (callback, delayMs) => {
      const handle = nextHandle++;
      timers.set(handle, { at: now + delayMs, callback });
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= until)
        .sort(([, a], [, b]) => a.at - b.at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = until;
  };
  return { coalescer, sent, sendTimes, advance, pendingTimers: () => timers.size };
}

/** One layout fit per 60 Hz frame across a drag, then the drag's settle time. */
function drag(
  h: ReturnType<typeof harness>,
  sizes: Array<[number, number]>,
  frameMs = 1000 / 60,
): void {
  for (const [cols, rows] of sizes) {
    h.coalescer.request(cols, rows);
    h.advance(frameMs);
  }
  h.advance(TERMINAL_RESIZE_INTERVAL_MS * 2);
}

describe("TerminalResizeCoalescer", () => {
  test("a burst of unchanged sizes sends nothing after the first", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    expect(h.sent).toEqual([[80, 24]]);
    for (let frame = 0; frame < 30; frame += 1) {
      h.coalescer.request(80, 24);
      h.advance(16);
    }
    h.advance(1000);
    expect(h.sent).toEqual([[80, 24]]);
    expect(h.pendingTimers()).toBe(0);
  });

  test("a single change after a quiet period is sent at once", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    h.advance(500);
    h.coalescer.request(100, 30);
    expect(h.sent).toEqual([
      [80, 24],
      [100, 30],
    ]);
  });

  test("a drag sends far fewer resizes than frames, and the last carries the final size", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    // Two seconds of a 60 Hz drag that widens the terminal by one column a frame.
    const frames = Array.from({ length: 120 }, (_, index) => [81 + index, 24] as [number, number]);
    drag(h, frames);
    const dragSends = h.sent.length - 1;
    expect(dragSends).toBeLessThanOrEqual(Math.ceil(2000 / TERMINAL_RESIZE_INTERVAL_MS) + 1);
    expect(dragSends).toBeLessThan(frames.length / 4);
    expect(h.sent.at(-1)).toEqual([200, 24]);
    expect(h.pendingTimers()).toBe(0);
  });

  test("never sends twice inside one interval", () => {
    const h = harness();
    const sizes = Array.from({ length: 60 }, (_, index) => [80 + index, 24] as [number, number]);
    drag(h, sizes, 7);
    expect(h.sendTimes.length).toBeGreaterThan(2);
    expect(h.sendTimes.at(-1)).toBeGreaterThan(59 * 7);
    for (let index = 1; index < h.sendTimes.length; index += 1) {
      expect(h.sendTimes[index]! - h.sendTimes[index - 1]!).toBeGreaterThanOrEqual(
        TERMINAL_RESIZE_INTERVAL_MS,
      );
    }
    expect(h.sent.at(-1)).toEqual([139, 24]);
  });

  test("a drag that returns to the published size sends nothing more", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    h.coalescer.request(81, 24);
    h.coalescer.request(80, 24);
    h.advance(1000);
    expect(h.sent).toEqual([[80, 24]]);
  });

  test("a view that does not own the size sends nothing and keeps trying", () => {
    let owned = false;
    const h = harness({ owned: () => owned });
    drag(h, [
      [80, 24],
      [90, 24],
      [100, 24],
    ]);
    expect(h.sent).toEqual([]);
    owned = true;
    h.coalescer.request(100, 24);
    h.advance(1000);
    expect(h.sent).toEqual([[100, 24]]);
  });

  test("a size another path gave the PTY is not sent again, and a stale wait is dropped", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    h.coalescer.request(90, 24);
    // The visibility redraw settled the PTY at the same size first.
    void h.coalescer.publish(90, 24, () => true);
    h.advance(1000);
    expect(h.sent).toEqual([[80, 24]]);
    expect(h.pendingTimers()).toBe(0);
  });

  test("forget makes the next layout publish an unchanged size", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    h.advance(500);
    h.coalescer.forget();
    h.coalescer.request(80, 24);
    expect(h.sent).toEqual([
      [80, 24],
      [80, 24],
    ]);
  });

  test("an acknowledgement from a forgotten session cannot suppress its replacement's layout", async () => {
    const h = harness();
    const old = Promise.withResolvers<boolean>();
    const done = h.coalescer.publish(90, 24, () => old.promise);
    h.coalescer.forget();
    h.coalescer.request(80, 24);
    old.resolve(true);
    await done;
    h.coalescer.request(90, 24);
    h.advance(1000);
    expect(h.sent).toEqual([
      [80, 24],
      [90, 24],
    ]);
  });

  test("dispose stops the trailing timer", () => {
    const h = harness();
    h.coalescer.request(80, 24);
    h.coalescer.request(90, 24);
    expect(h.pendingTimers()).toBe(1);
    h.coalescer.dispose();
    expect(h.pendingTimers()).toBe(0);
    h.advance(1000);
    expect(h.sent).toEqual([[80, 24]]);
  });
});
