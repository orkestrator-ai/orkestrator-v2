import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  IDLE_TIMER_FALLBACK_MS,
  intentPreloadHandlers,
  prefersReducedDataUse,
  runIdlePreloads,
} from "./idle-preload";

// Plan item 1001 (LZ-1): the idle list fetches one chunk at a time, after the
// first paint, through a timer where `requestIdleCallback` is missing, and
// not at all on a data-saving connection.

type Callback = () => void;

/** A hand-driven stand-in for the window's frame, idle and timer queues. */
function installFakeScheduler({ idle }: { idle: boolean }) {
  const saved = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    requestIdleCallback: globalThis.requestIdleCallback,
    cancelIdleCallback: globalThis.cancelIdleCallback,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const frames = new Map<number, Callback>();
  const idles = new Map<number, Callback>();
  const timers = new Map<number, { callback: Callback; delay: number }>();
  let nextId = 1;
  const g = globalThis as Record<string, unknown>;
  g.requestAnimationFrame = (callback: Callback) => {
    frames.set(nextId, callback);
    return nextId++;
  };
  g.cancelAnimationFrame = (id: number) => frames.delete(id);
  if (idle) {
    g.requestIdleCallback = (callback: Callback) => {
      idles.set(nextId, callback);
      return nextId++;
    };
    g.cancelIdleCallback = (id: number) => idles.delete(id);
  } else {
    delete g.requestIdleCallback;
    delete g.cancelIdleCallback;
  }
  g.setTimeout = (callback: Callback, delay = 0) => {
    timers.set(nextId, { callback, delay });
    return nextId++;
  };
  g.clearTimeout = (id: number) => timers.delete(id);

  const drain = <T>(queue: Map<number, T>, run: (entry: T) => void) => {
    const entries = [...queue.entries()];
    queue.clear();
    for (const [, entry] of entries) run(entry);
  };
  return {
    frames,
    idles,
    timers,
    paint: () => drain(frames, (callback) => callback()),
    runTimers: (filter: (delay: number) => boolean = () => true) => {
      for (const [id, timer] of Array.from(timers.entries())) {
        if (!filter(timer.delay)) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    runIdle: () => drain(idles, (callback) => callback()),
    restore: () => Object.assign(g, saved),
  };
}

/** A preload whose fetch settles when the test says so. */
function heldPreload() {
  const settle = Promise.withResolvers<void>();
  const preload = mock(() => settle.promise);
  return { preload, settle: () => settle.resolve(), fail: () => settle.reject(new Error("x")) };
}

/** Lets the settled preload's continuation run. */
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));
async function flushAll() {
  for (let i = 0; i < 5; i++) await flush();
}

let scheduler: ReturnType<typeof installFakeScheduler> | null = null;
const navigatorConnection = Object.getOwnPropertyDescriptor(navigator, "connection");

beforeEach(() => {
  Object.defineProperty(navigator, "connection", { configurable: true, value: undefined });
});

afterEach(() => {
  scheduler?.restore();
  scheduler = null;
  delete window.__orkestratorReducedDataUse;
  if (navigatorConnection) Object.defineProperty(navigator, "connection", navigatorConnection);
  else delete (navigator as { connection?: unknown }).connection;
});

describe("runIdlePreloads", () => {
  test("requests each chunk once, in order, one at a time, and nothing before the first paint", async () => {
    scheduler = installFakeScheduler({ idle: true });
    const first = heldPreload();
    const second = heldPreload();
    const third = heldPreload();
    const stop = runIdlePreloads([first.preload, second.preload, third.preload]);

    // Nothing at the call, nor in an idle period before the frame is painted.
    expect(scheduler.idles.size).toBe(0);
    scheduler.paint();
    expect(scheduler.idles.size).toBe(0);
    scheduler.runTimers();
    expect(first.preload).not.toHaveBeenCalled();

    scheduler.runIdle();
    expect(first.preload).toHaveBeenCalledTimes(1);
    expect(second.preload).not.toHaveBeenCalled();
    // The next waits for the previous fetch to settle, then for an idle period.
    expect(scheduler.idles.size).toBe(0);
    first.settle();
    await flushAll();
    expect(second.preload).not.toHaveBeenCalled();
    scheduler.runIdle();
    expect(second.preload).toHaveBeenCalledTimes(1);

    // A failed fetch does not stop the list.
    second.fail();
    await flushAll();
    scheduler.runIdle();
    expect(third.preload).toHaveBeenCalledTimes(1);
    third.settle();
    await flushAll();
    expect(scheduler.idles.size).toBe(0);

    expect(first.preload).toHaveBeenCalledTimes(1);
    expect(second.preload).toHaveBeenCalledTimes(1);
    stop();
  });

  test("runs through the timer fallback where requestIdleCallback is missing", async () => {
    scheduler = installFakeScheduler({ idle: false });
    const first = heldPreload();
    const second = heldPreload();
    runIdlePreloads([first.preload, second.preload]);

    scheduler.paint();
    // The after-paint task, then the fallback's own delay.
    scheduler.runTimers((delay) => delay === 0);
    expect(first.preload).not.toHaveBeenCalled();
    expect([...scheduler.timers.values()].map((timer) => timer.delay)).toEqual([
      IDLE_TIMER_FALLBACK_MS,
    ]);
    scheduler.runTimers();
    expect(first.preload).toHaveBeenCalledTimes(1);

    first.settle();
    await flushAll();
    scheduler.runTimers();
    expect(second.preload).toHaveBeenCalledTimes(1);
  });

  test("stopping cancels what is scheduled and requests nothing more", async () => {
    scheduler = installFakeScheduler({ idle: true });
    const first = heldPreload();
    const second = heldPreload();
    const stop = runIdlePreloads([first.preload, second.preload]);
    scheduler.paint();
    scheduler.runTimers();
    scheduler.runIdle();
    expect(first.preload).toHaveBeenCalledTimes(1);

    stop();
    first.settle();
    await flushAll();
    scheduler.runIdle();
    expect(second.preload).not.toHaveBeenCalled();
    expect(scheduler.idles.size + scheduler.timers.size + scheduler.frames.size).toBe(0);
  });

  test("is skipped on a data-saving or very slow connection", () => {
    scheduler = installFakeScheduler({ idle: true });
    for (const connection of [
      { saveData: true },
      { effectiveType: "2g" },
      { effectiveType: "slow-2g" },
    ]) {
      Object.defineProperty(navigator, "connection", { configurable: true, value: connection });
      expect(prefersReducedDataUse()).toBe(true);
      const { preload } = heldPreload();
      runIdlePreloads([preload]);
      expect(scheduler.frames.size + scheduler.timers.size + scheduler.idles.size).toBe(0);
    }
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: false, effectiveType: "4g" },
    });
    expect(prefersReducedDataUse()).toBe(false);
  });

  test("ends when the iOS app reports that the connection became limited", async () => {
    scheduler = installFakeScheduler({ idle: true });
    const first = heldPreload();
    const second = heldPreload();
    window.__orkestratorReducedDataUse = false;
    runIdlePreloads([first.preload, second.preload]);
    scheduler.paint();
    scheduler.runTimers();
    scheduler.runIdle();
    expect(first.preload).toHaveBeenCalledTimes(1);

    window.__orkestratorReducedDataUse = true;
    first.settle();
    await flushAll();
    scheduler.runIdle();
    expect(second.preload).not.toHaveBeenCalled();
    expect(prefersReducedDataUse()).toBe(true);
  });
});

describe("intentPreloadHandlers", () => {
  test("hover, focus and press each start the preload, even on a data-saving connection", () => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    const preload = mock(() => Promise.resolve());
    const handlers = intentPreloadHandlers(preload);
    handlers.onPointerEnter();
    handlers.onFocus();
    handlers.onPointerDown();
    expect(preload).toHaveBeenCalledTimes(3);
  });

  test("swallows a failed fetch: the feature's own boundary reports it on use", async () => {
    const preload = mock(() => Promise.reject(new Error("offline")));
    intentPreloadHandlers(preload).onFocus();
    await flushAll();
    expect(preload).toHaveBeenCalledTimes(1);
  });
});
