import { expect, spyOn, test } from "bun:test";
import { startRenderer } from "./renderer-entry";
import * as root from "./lib/app-renderer";
import * as startup from "./lib/app-startup";
import * as snapshots from "./lib/node-snapshots";
import * as handoff from "./lib/startup-handoff";

test("the first render waits for the primed snapshot and the startup hand-off", async () => {
  const snapshot = Promise.withResolvers<void>();
  const startupReads = Promise.withResolvers<void>();
  const prime = spyOn(snapshots, "primeCommandScopeSnapshot").mockReturnValue(snapshot.promise);
  const primeHandoff = spyOn(handoff, "primeStartupHandoff").mockReturnValue(startupReads.promise);
  const render = spyOn(root, "renderReactRoot").mockImplementation(() => {});
  const startApp = startup.startApp;
  const start = spyOn(startup, "startApp").mockImplementation((options) =>
    startApp({
      ...options,
      hydrate: async () => {},
      seed: async () => {},
      timer: { set: () => undefined, clear: () => {} },
    }),
  );
  try {
    const ready = startRenderer();
    expect(prime).toHaveBeenCalledTimes(1);
    expect(primeHandoff).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[0].ready).toBeInstanceOf(Promise);
    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();

    snapshot.resolve();
    for (let i = 0; i < 4; i++) await Promise.resolve();
    // The UI-performance 2002 hand-off is still out: no render yet.
    expect(render).not.toHaveBeenCalled();

    startupReads.resolve();
    await ready;
    expect(render).toHaveBeenCalledTimes(1);
  } finally {
    snapshot.resolve();
    startupReads.resolve();
    start.mockRestore();
    render.mockRestore();
    primeHandoff.mockRestore();
    prime.mockRestore();
  }
});

test("a connection reply after the first-render deadline is discarded", async () => {
  const list = { activeConnectionId: "local", localAvailable: true, connections: [] };
  const connections = Promise.withResolvers<typeof list>();
  const priorApi = window.orkestrator;
  window.orkestrator = {
    connections: { list: () => connections.promise },
  } as unknown as NonNullable<Window["orkestrator"]>;
  const prime = spyOn(snapshots, "primeCommandScopeSnapshot").mockResolvedValue();
  const render = spyOn(root, "renderReactRoot").mockImplementation(handoff.clearStartupHandoff);
  const startApp = startup.startApp;
  let expire!: () => void;
  const start = spyOn(startup, "startApp").mockImplementation((options) =>
    startApp({
      ...options,
      hydrate: async () => {},
      seed: async () => {},
      timer: {
        set: (callback, ms) => {
          if (ms === 300) expire = callback;
          return undefined;
        },
        clear: () => {},
      },
    }),
  );
  try {
    const ready = startRenderer();
    expect(render).not.toHaveBeenCalled();
    expect(expire).toBeDefined();
    expire();
    await ready;
    expect(render).toHaveBeenCalledTimes(1);
    connections.resolve(list);
    await start.mock.calls[0]![0].ready;
    expect(handoff.startupConnectionList()).toBeNull();
  } finally {
    connections.resolve(list);
    handoff.clearStartupHandoff();
    window.orkestrator = priorApi;
    start.mockRestore();
    render.mockRestore();
    prime.mockRestore();
  }
});
