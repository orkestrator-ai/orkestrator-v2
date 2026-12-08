import { describe, expect, mock, spyOn, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { FIRST_RENDER_READY_BUDGET_MS, startApp } from "./app-startup";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Timers keyed by delay: the first-render budget and the seed's bound. */
function controlledTimer() {
  const pending = new Map<number, () => void>();
  const set = mock((callback: () => void, delayMs: number) => {
    pending.set(delayMs, callback);
    return delayMs;
  });
  const clear = mock((handle: unknown) => {
    pending.delete(handle as number);
  });
  return {
    timer: { set, clear },
    fire(delayMs: number) {
      const callback = pending.get(delayMs);
      pending.delete(delayMs);
      callback?.();
    },
    pending,
  };
}

const ticks = async (count = 20) => {
  for (let tick = 0; tick < count; tick += 1) await Promise.resolve();
};

describe("startApp", () => {
  test("renders without waiting for the catalogue read, which fills the stores when it lands", async () => {
    const read = deferred<void>();
    const order: string[] = [];
    const time = controlledTimer();
    await startApp({
      hydrate: async () => {
        order.push("read-started");
        await read.promise;
        order.push("stores-filled");
      },
      seed: async () => {
        order.push("seed");
      },
      render: () => {
        order.push("render");
      },
      timer: time.timer,
    });

    // The read left before the render and is still out.
    expect(order).toEqual(["read-started", "render"]);
    read.resolve();
    await ticks();
    expect(order).toEqual(["read-started", "render", "stores-filled", "seed"]);
    expect(time.pending.size).toBe(0);
  });

  test("the first render waits for the snapshot read when it settles within its budget", async () => {
    const snapshot = deferred<void>();
    const render = mock(() => {});
    const time = controlledTimer();
    const startup = startApp({
      ready: snapshot.promise,
      hydrate: () => new Promise<void>(() => {}),
      seed: async () => {},
      render,
      timer: time.timer,
    });

    await ticks();
    expect(render).not.toHaveBeenCalled();
    expect(time.timer.set).toHaveBeenCalledWith(expect.any(Function), FIRST_RENDER_READY_BUDGET_MS);
    snapshot.resolve();
    await startup;
    expect(render).toHaveBeenCalledTimes(1);
    expect(time.pending.has(FIRST_RENDER_READY_BUDGET_MS)).toBe(false);
  });

  test("a slow snapshot read cannot hold the first render beyond its budget", async () => {
    const render = mock(() => {});
    const time = controlledTimer();
    const startup = startApp({
      ready: new Promise(() => {}),
      hydrate: async () => {},
      seed: async () => {},
      render,
      readyBudgetMs: 40,
      timer: time.timer,
    });

    await ticks();
    expect(render).not.toHaveBeenCalled();
    time.fire(40);
    await startup;
    expect(render).toHaveBeenCalledTimes(1);
  });

  test("a failed snapshot read does not stop the render", async () => {
    const render = mock(() => {});
    await startApp({
      ready: Promise.reject(new Error("indexeddb unavailable")),
      hydrate: async () => {},
      seed: async () => {},
      render,
      timer: controlledTimer().timer,
    });
    expect(render).toHaveBeenCalledTimes(1);
  });

  test("warns and still renders when hydration rejects", async () => {
    const error = new Error("cache unavailable");
    const render = mock(() => {});
    const logs = captureLogs();
    try {
      await startApp({
        hydrate: () => Promise.reject(error),
        seed: async () => {},
        render,
        timer: controlledTimer().timer,
      });
      await ticks();
      expect(logs.records().map(({ level, area, event }) => [level, area, event])).toEqual([
        ["warn", "web.startup", "model-catalogue.restore-failed"],
      ]);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      logs.restore();
    }
  });

  test("renders before a slow seed resolves, and the seed then updates the stores", async () => {
    const seed = deferred<void>();
    const order: string[] = [];
    let seeded = false;
    await startApp({
      hydrate: async () => {
        order.push("cached-read");
      },
      seed: async () => {
        order.push("seed-started");
        await seed.promise;
        seeded = true;
      },
      render: () => {
        order.push("render");
      },
      timer: controlledTimer().timer,
    });

    await ticks();
    expect(order).toEqual(["cached-read", "render", "seed-started"]);
    expect(seeded).toBe(false);

    seed.resolve();
    await ticks();
    expect(seeded).toBe(true);
  });

  test("renders when the seed fails, and warns once", async () => {
    const render = mock(() => {});
    const logs = captureLogs();
    try {
      await startApp({
        hydrate: async () => {},
        seed: () => Promise.reject(new Error("grok returned an empty model catalogue")),
        render,
        timer: controlledTimer().timer,
      });
      expect(render).toHaveBeenCalledTimes(1);
      await ticks();
      expect(logs.records().map(({ level, event }) => [level, event])).toEqual([
        ["warn", "model-catalogue.seed-failed"],
      ]);
    } finally {
      logs.restore();
    }
  });

  test("a never-settling cached read starts the seed once, after its bound", async () => {
    const read = deferred<void>();
    const seed = mock(async () => {});
    const render = mock(() => {});
    const time = controlledTimer();
    await startApp({ hydrate: () => read.promise, seed, render, timer: time.timer });

    expect(render).toHaveBeenCalledTimes(1);
    await ticks();
    expect(seed).not.toHaveBeenCalled();
    expect(time.timer.set).toHaveBeenCalledWith(expect.any(Function), 2_000);
    time.fire(2_000);
    await ticks();
    expect(seed).toHaveBeenCalledTimes(1);

    read.resolve();
    await ticks();
    expect(seed).toHaveBeenCalledTimes(1);
    expect(time.pending.size).toBe(0);
  });

  test("the default first read asks for the stored cache only", async () => {
    const backend = await import("@/lib/backend");
    const calls: unknown[] = [];
    const spy = spyOn(backend, "getAgentModelCatalogCache").mockImplementation(
      async (_machine, options) => {
        calls.push(options);
        // The seed never answers: render must not wait for it.
        return options?.seed === true ? new Promise(() => {}) : { schemaVersion: 1 as const };
      },
    );
    const render = mock(() => {});
    try {
      await startApp({ render, timer: controlledTimer().timer });
      expect(render).toHaveBeenCalledTimes(1);
      await ticks(10);
      expect(calls).toEqual([{ seed: false }, { seed: true }]);
    } finally {
      spy.mockRestore();
    }
  });
});
