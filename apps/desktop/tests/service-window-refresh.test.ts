import { describe, expect, test } from "bun:test";
import { createServiceWindowRefresh } from "../electron/service-window-refresh";

function fakeWindow() {
  const state = { destroyed: false, moved: 0 };
  return {
    state,
    window: {
      isDestroyed: () => state.destroyed,
      // A refresh must never reload: that would discard what the user typed.
      reload: () => {
        throw new Error("a service move must not reload a window");
      },
      moved: () => {
        state.moved++;
      },
    },
  };
}

function harness() {
  const bound = new Map<string, string>([
    ["local-a", "local"],
    ["local-b", "local"],
    ["remote", "remote:desk"],
  ]);
  const windows = new Map([...bound.keys()].map((scope) => [scope, fakeWindow()]));
  let origin: string | undefined = "http://127.0.0.1:48001";
  let quitting = false;
  const { refresh, record } = createServiceWindowRefresh({
    currentOrigin: () => origin,
    windows: () => Array.from(windows, ([scope, { window }]) => ({ scope, window })),
    boundConnectionId: (scope) => bound.get(scope) ?? null,
    isQuitting: () => quitting,
    notifyMoved: (window) => window.moved(),
  });
  return {
    refresh,
    record,
    bound,
    moves: () => Object.fromEntries(Array.from(windows, ([scope, w]) => [scope, w.state.moved])),
    destroy: (scope: string) => {
      windows.get(scope)!.state.destroyed = true;
    },
    setOrigin: (next: string | undefined) => {
      origin = next;
    },
    quit: () => {
      quitting = true;
    },
  };
}

describe("service window refresh", () => {
  test("the origin recorded at start counts: the first restart onto a new port moves Local windows", () => {
    const h = harness();
    h.record("http://127.0.0.1:48001");
    h.setOrigin("http://127.0.0.1:48002");
    expect(h.refresh()).toBe(2);
    expect(h.moves()).toEqual({ "local-a": 1, "local-b": 1, remote: 0 });
  });

  test("with nothing recorded the first call records the origin; a same-origin recovery moves nothing", () => {
    const h = harness();
    expect(h.refresh()).toBe(0);
    expect(h.refresh()).toBe(0);
    expect(h.moves()).toEqual({ "local-a": 0, "local-b": 0, remote: 0 });
  });

  test("a new verified origin tells only live Local-bound windows, once", () => {
    const h = harness();
    h.refresh();
    h.destroy("local-b");
    h.setOrigin("http://127.0.0.1:48002");
    expect(h.refresh()).toBe(1);
    expect(h.moves()).toEqual({ "local-a": 1, "local-b": 0, remote: 0 });
    // The restart and the recovery that follows both report the new origin.
    expect(h.refresh()).toBe(0);
    expect(h.moves()).toEqual({ "local-a": 1, "local-b": 0, remote: 0 });
  });

  test("a window that switched to Local since is told; one that left Local is not", () => {
    const h = harness();
    h.refresh();
    h.bound.set("remote", "local");
    h.bound.set("local-a", "remote:desk");
    h.setOrigin("http://127.0.0.1:48002");
    expect(h.refresh()).toBe(2);
    expect(h.moves()).toEqual({ "local-a": 0, "local-b": 1, remote: 1 });
  });

  test("no client or a quit neither moves windows nor forgets the known origin", () => {
    const h = harness();
    h.refresh();
    h.setOrigin(undefined);
    expect(h.refresh()).toBe(0);
    h.setOrigin("http://127.0.0.1:48002");
    h.quit();
    expect(h.refresh()).toBe(0);
    expect(h.moves()).toEqual({ "local-a": 0, "local-b": 0, remote: 0 });
  });

  test("an origin seen after no client still counts as a change", () => {
    const h = harness();
    h.refresh();
    h.setOrigin(undefined);
    h.refresh();
    h.setOrigin("http://127.0.0.1:48003");
    expect(h.refresh()).toBe(2);
  });
});
