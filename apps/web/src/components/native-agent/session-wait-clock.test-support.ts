import { spyOn } from "bun:test";
import { FakeClock } from "@/lib/testing/read-coordinator";

// Control the 15-second composer and manual-read deadlines independently of
// both the read coordinator and Testing Library's own timers.
export function installSessionWaitClock() {
  const clock = new FakeClock();
  const startedAt = Date.now();
  const now = spyOn(Date, "now").mockImplementation(() => startedAt + clock.time);
  const realTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  const handles = new Set<number>();
  const originalTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== undefined && delay > 14_000 && delay <= 15_000 && typeof handler === "function") {
      const handle = -clock.setTimeout(() => handler(...args), delay);
      handles.add(handle);
      return handle;
    }
    return realTimeout(handler, delay, ...args);
  }) as typeof window.setTimeout;
  window.clearTimeout = ((handle?: number) => {
    if (handle !== undefined && handles.delete(handle)) clock.clearTimeout(-handle);
    else realClearTimeout(handle);
  }) as typeof window.clearTimeout;
  return {
    clock,
    restore: () => {
      window.setTimeout = originalTimeout;
      window.clearTimeout = originalClearTimeout;
      now.mockRestore();
    },
  };
}
