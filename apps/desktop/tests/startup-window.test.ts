import { EventEmitter } from "node:events";
import { describe, expect, mock, test } from "bun:test";
import type { ConnectionList } from "@orkestrator/protocol/connections";
import { registerWindowAllClosedQuit } from "../electron/quit-policy.js";
import {
  STARTUP_DOCUMENT_QUERY,
  StartupConnectionGate,
  isStartupDocumentUrl,
} from "../electron/startup-connection-gate.js";
import {
  bindStartupWindow,
  loadStartupDocument,
  openStartupWindow,
  type StartupWindowDependencies,
} from "../electron/startup-window.js";

class FakeWindow extends EventEmitter {
  destroyed = false;
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
}

function list(activeConnectionId = "local"): ConnectionList {
  return {
    activeConnectionId,
    credentialStorage: "secure",
    localAvailable: true,
    features: {},
    supportedRouteKinds: ["https"],
    connections: [
      { id: activeConnectionId, kind: "local", active: true, name: "Local" },
    ] as unknown as ConnectionList["connections"],
  } as ConnectionList;
}

function harness(options: { legacy?: boolean; bound?: string } = {}) {
  let firstLoad: (window: FakeWindow) => Promise<void> = async () => {};
  const steps: string[] = [];
  const windows: FakeWindow[] = [];
  let legacyClaimed = options.legacy === false;
  let bindResult: () => Promise<ConnectionList> = async () => list(options.bound);
  let quitting = false;
  const deps = {
    allocateSlot: mock(() => 1),
    releaseSlot: mock((_slot: number) => steps.push("release-slot")),
    newScope: () => "scope-1",
    claimLegacyDefaultSession: () => {
      const claimed = !legacyClaimed;
      legacyClaimed = true;
      return claimed;
    },
    partitionFor: (slot: number, connectionId: string, legacy: boolean) =>
      legacy ? undefined : `persist:${slot}-${connectionId}`,
    createWindow: mock(
      async (input: {
        partition: string | undefined;
        query: Record<string, string>;
        beforeLoad(window: FakeWindow): void;
      }) => {
        const window = new FakeWindow();
        windows.push(window);
        input.beforeLoad(window);
        steps.push(`load:${JSON.stringify(input.query)}`);
        await loadStartupDocument(window, firstLoad);
        return window;
      },
    ),
    markMainWindowCreated: mock((): void => undefined),
    bind: mock((scope: string, connectionId: string) => {
      steps.push(`bind:${scope}:${connectionId}`);
      return bindResult();
    }),
    activeConnectionId: () => "local",
    releaseScope: mock((_scope: string) => steps.push("release-scope")),
    isQuitting: () => quitting,
    quittingError: () => new Error("quitting"),
    attach: mock((_window: FakeWindow, scope: string, slot: number, connectionId: string) => {
      steps.push(`attach:${scope}:${slot}:${connectionId}`);
    }),
    loadWorkspace: mock(async (_window: FakeWindow) => {
      steps.push("load-workspace");
    }),
    bound: mock(() => steps.push("bound")),
    openReplacement: mock(async (connectionId: string) => {
      steps.push(`replacement:${connectionId}`);
    }),
  } satisfies StartupWindowDependencies<FakeWindow>;
  const tracker = {
    created: mock((_window: FakeWindow) => steps.push("created")),
    loaded: mock(() => steps.push("loaded")),
  };
  return {
    deps,
    tracker,
    steps,
    windows,
    setFirstLoad(load: typeof firstLoad) {
      firstLoad = load;
    },
    setBind(result: () => Promise<ConnectionList>) {
      bindResult = result;
    },
    setQuitting(value: boolean) {
      quitting = value;
    },
  };
}

describe("startup connection gate", () => {
  test("recognises only the tagged startup document", () => {
    expect(isStartupDocumentUrl("http://127.0.0.1:1420/?orkestrator-startup=pending")).toBe(true);
    expect(isStartupDocumentUrl("file:///app/web/index.html?orkestrator-startup=pending")).toBe(
      true,
    );
    expect(isStartupDocumentUrl("http://127.0.0.1:1420/")).toBe(false);
    expect(isStartupDocumentUrl("file:///app/web/index.html?orkestrator-startup=done")).toBe(false);
    expect(isStartupDocumentUrl("not a url")).toBe(false);
    expect(isStartupDocumentUrl(undefined)).toBe(false);
  });

  test("answers the startup document starting, then failed; any other document passes", () => {
    const gate = new StartupConnectionGate();
    const startup = { senderFrame: { url: "http://127.0.0.1:1420/?orkestrator-startup=pending" } };
    const workspace = { senderFrame: { url: "http://127.0.0.1:1420/" } };
    expect(gate.stateFor(startup)).toBe("starting");
    expect(gate.stateFor(workspace)).toBeUndefined();
    expect(gate.stateFor()).toBeUndefined();
    gate.fail();
    expect(gate.stateFor(startup)).toBe("failed");
    expect(gate.stateFor(workspace)).toBeUndefined();
  });

  test("tells only a starting startup document about a database upgrade", () => {
    const gate = new StartupConnectionGate();
    const startup = { senderFrame: { url: "http://127.0.0.1:1420/?orkestrator-startup=pending" } };
    const workspace = { senderFrame: { url: "http://127.0.0.1:1420/" } };
    expect(gate.replyFor(startup)).toEqual({ startupState: "starting" });
    gate.setUpgrade({ completed: 1, total: 3 });
    expect(gate.replyFor(startup)).toEqual({
      startupState: "starting",
      startupUpgrade: { completed: 1, total: 3 },
    });
    expect(gate.replyFor(workspace)).toBeUndefined();
    gate.fail();
    expect(gate.replyFor(startup)).toEqual({ startupState: "failed" });
    gate.setUpgrade(null);
    expect(new StartupConnectionGate().replyFor(startup)).toEqual({ startupState: "starting" });
  });
});

describe("startup window", () => {
  test("opens tagged and connecting, and binds, attaches and loads its workspace only when told", async () => {
    const { deps, tracker, steps } = harness();
    const handle = await openStartupWindow(deps, tracker, null);
    // Before the connection is ready: a window showing its connecting state,
    // with no connection bound and no context attached.
    expect(steps).toEqual(["created", `load:${JSON.stringify(STARTUP_DOCUMENT_QUERY)}`]);
    expect(deps.createWindow.mock.calls[0]![0].partition).toBeUndefined();
    expect(deps.markMainWindowCreated).toHaveBeenCalledTimes(1);
    expect(deps.bind).not.toHaveBeenCalled();
    expect(deps.attach).not.toHaveBeenCalled();

    await bindStartupWindow(deps, handle, tracker);
    expect(steps.slice(2)).toEqual([
      "bind:scope-1:local",
      "attach:scope-1:1:local",
      "bound",
      "load-workspace",
      "loaded",
    ]);
    // An attached window's context releases its slot, not the startup handle.
    handle.window.destroy();
    expect(deps.releaseSlot).not.toHaveBeenCalled();
  });

  test("a window closed while connecting gives its slot back once and is not bound", async () => {
    const { deps, tracker } = harness();
    const handle = await openStartupWindow(deps, tracker, null);
    handle.window.destroy();
    handle.releaseSlot();
    expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
    await bindStartupWindow(deps, handle, tracker);
    expect(deps.bind).not.toHaveBeenCalled();
    expect(tracker.loaded).not.toHaveBeenCalled();
  });

  test("a failed bind releases its resources and keeps the tagged window for failure reporting", async () => {
    const { deps, tracker, setBind } = harness();
    const handle = await openStartupWindow(deps, tracker, null);
    setBind(async () => {
      throw new Error("bind failed");
    });
    await expect(bindStartupWindow(deps, handle, tracker)).rejects.toThrow("bind failed");
    expect(handle.window.isDestroyed()).toBe(false);
    expect(deps.releaseScope).toHaveBeenCalledWith("scope-1");
    expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
    expect(deps.attach).not.toHaveBeenCalled();
    handle.window.destroy();
    expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
  });

  test("a quit during the bind releases the scope and slot without attaching", async () => {
    const { deps, tracker, setQuitting } = harness();
    const handle = await openStartupWindow(deps, tracker, null);
    setQuitting(true);
    await expect(bindStartupWindow(deps, handle, tracker)).rejects.toThrow("quitting");
    expect(deps.releaseScope).toHaveBeenCalledWith("scope-1");
    expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
    expect(deps.attach).not.toHaveBeenCalled();
  });

  test("a partition chosen for another connection gives way to the usual window", async () => {
    const { deps, tracker, steps } = harness({ legacy: false, bound: "local" });
    const handle = await openStartupWindow(deps, tracker, "remote-1");
    expect(deps.createWindow.mock.calls[0]![0].partition).toBe("persist:1-remote-1");
    await bindStartupWindow(deps, handle, tracker);
    expect(handle.window.isDestroyed()).toBe(true);
    expect(deps.attach).not.toHaveBeenCalled();
    expect(steps).toContain("replacement:local");
    expect(deps.releaseScope).toHaveBeenCalledWith("scope-1");
    expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
  });

  test("a workspace load that fails cleans up and rejects, unless the user closed the window", async () => {
    const failing = harness();
    const handle = await openStartupWindow(failing.deps, failing.tracker, null);
    failing.deps.loadWorkspace.mockImplementationOnce(async () => {
      throw new Error("load failed");
    });
    await expect(bindStartupWindow(failing.deps, handle, failing.tracker)).rejects.toThrow(
      "load failed",
    );
    expect(handle.window.isDestroyed()).toBe(false);
    expect(failing.deps.loadWorkspace).toHaveBeenCalledTimes(1);
    expect(failing.tracker.loaded).not.toHaveBeenCalled();

    const closing = harness();
    const closed = await openStartupWindow(closing.deps, closing.tracker, null);
    closing.deps.loadWorkspace.mockImplementationOnce(async (window: FakeWindow) => {
      window.destroy();
      throw new Error("ERR_ABORTED");
    });
    await expect(bindStartupWindow(closing.deps, closed, closing.tracker)).resolves.toBeUndefined();
  });
  for (const [platform, alwaysQuit, quits] of [
    ["darwin", false, false],
    ["darwin", true, true],
    ["linux", false, true],
    ["win32", false, true],
  ] as const) {
    test(`closing during the first navigation follows the close policy on ${platform} (supervised: ${alwaysQuit})`, async () => {
      const { deps, tracker, windows, setFirstLoad } = harness();
      const loading = Promise.withResolvers<void>();
      setFirstLoad(() => loading.promise);
      const app = Object.assign(new EventEmitter(), { quit: mock(() => undefined) });
      const policy = registerWindowAllClosedQuit({
        app: app as unknown as Electron.App,
        platform,
        alwaysQuit,
      });
      deps.markMainWindowCreated.mockImplementation(policy.markMainWindowCreated);
      const opening = openStartupWindow(deps, tracker, null);
      const window = windows[0]!;
      window.once("closed", () => app.emit("window-all-closed"));
      window.destroy();
      loading.reject(Object.assign(new Error("navigation cancelled"), { code: "ERR_ABORTED" }));

      const handle = await opening;
      await bindStartupWindow(deps, handle, tracker);
      expect(app.quit).toHaveBeenCalledTimes(quits ? 1 : 0);
      expect(deps.releaseSlot).toHaveBeenCalledTimes(1);
      expect(deps.bind).not.toHaveBeenCalled();
      expect(tracker.loaded).not.toHaveBeenCalled();
    });
  }

  for (const errorFields of [{ errno: -3 }, { code: "ERR_ABORTED" }]) {
    test(`a reload that aborts with ${JSON.stringify(errorFields)} retries the untagged load once`, async () => {
      const { deps, tracker } = harness();
      const handle = await openStartupWindow(deps, tracker, null);
      deps.loadWorkspace.mockRejectedValueOnce(
        Object.assign(new Error("navigation cancelled"), errorFields),
      );
      await bindStartupWindow(deps, handle, tracker);
      expect(handle.window.isDestroyed()).toBe(false);
      expect(deps.loadWorkspace.mock.calls).toEqual([[handle.window], [handle.window]]);
      expect(tracker.loaded).toHaveBeenCalledTimes(1);
      expect(deps.attach).toHaveBeenCalledTimes(1);
    });
  }
});
