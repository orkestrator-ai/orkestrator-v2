import { expect, spyOn, test } from "bun:test";
import { startRenderer } from "./renderer-entry";
import * as root from "./lib/app-renderer";
import * as startup from "./lib/app-startup";
import * as snapshots from "./lib/node-snapshots";

test("the first render waits for the command node's primed snapshot", async () => {
  const snapshot = Promise.withResolvers<void>();
  const prime = spyOn(snapshots, "primeCommandScopeSnapshot").mockReturnValue(snapshot.promise);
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
    expect(start.mock.calls[0]?.[0].ready).toBe(snapshot.promise);
    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();

    snapshot.resolve();
    await ready;
    expect(render).toHaveBeenCalledTimes(1);
  } finally {
    snapshot.resolve();
    start.mockRestore();
    render.mockRestore();
    prime.mockRestore();
  }
});
