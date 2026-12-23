import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  isDesktopRenderer,
  startDesktopRenderer,
  waitForDesktopConnection,
} from "./desktop-startup";

function clock() {
  const pending = new Map<number, () => void>();
  return {
    timer: {
      set: (callback: () => void, delay: number) => {
        pending.set(delay, callback);
        return delay;
      },
      clear: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    async fire(delay: number) {
      const callback = pending.get(delay);
      pending.delete(delay);
      callback?.();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
    pending,
  };
}
function api(remote = false, localAvailable = true) {
  return {
    connections: {
      list: mock(async () => ({
        activeConnectionId: remote ? "remote" : "local",
        localAvailable,
      })),
    },
    invoke: mock(async () => ({})),
  } as unknown as NonNullable<Window["orkestrator"]>;
}

describe("desktop startup connection", () => {
  test("waits for a delayed preload and confirms a backend read before continuing", async () => {
    const time = clock();
    let bridge: ReturnType<typeof api> | undefined;
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    let resolved = false;
    void ready.then(() => {
      resolved = true;
    });
    expect(resolved).toBe(false);
    bridge = api();
    await time.fire(250);
    expect(await ready).toBe("ready");
    expect(bridge.invoke).toHaveBeenCalledWith("get_config");
    expect(time.pending.size).toBe(0);
  });

  test("retries a transient rejected request without overlapping requests", async () => {
    const time = clock();
    const bridge = api();
    bridge.invoke = mock().mockRejectedValueOnce(new Error("not ready")).mockResolvedValue({});
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    await time.fire(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    await time.fire(250);
    expect(await ready).toBe("ready");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  });

  test("a window on the direct transport proves the connection through its preload host", async () => {
    const time = clock();
    const bridge = api();
    const original = window.orkestrator;
    window.orkestrator = undefined;
    window.orkestratorDesktopHost = { api: bridge as never, baseUrl: "http://127.0.0.1:50123" };
    try {
      expect(await waitForDesktopConnection({ timer: time.timer })).toBe("ready");
      expect(bridge.invoke).toHaveBeenCalledWith("get_config");
    } finally {
      window.orkestrator = original;
      window.orkestratorDesktopHost = undefined;
    }
  });

  test("readiness retries stay on preload IPC after preparation installs the gateway", async () => {
    const time = clock();
    const bridge = api();
    bridge.invoke = mock().mockRejectedValueOnce(new Error("not ready")).mockResolvedValue({});
    const gateway = api();
    gateway.invoke = mock().mockRejectedValue(new Error("gateway unreachable"));
    const original = window.orkestrator;
    const originalHost = window.orkestratorDesktopHost;
    window.orkestrator = undefined;
    window.orkestratorDesktopHost = { api: bridge as never, baseUrl: "http://127.0.0.1:50123" };
    try {
      const ready = waitForDesktopConnection({
        timer: time.timer,
        onReachable: () => {
          window.orkestrator = gateway;
        },
      });
      await time.fire(0);
      expect(bridge.invoke).toHaveBeenCalledTimes(1);
      expect(window.orkestrator === gateway).toBe(true);

      await time.fire(250);
      expect(bridge.invoke).toHaveBeenCalledTimes(2);
      expect(gateway.invoke).not.toHaveBeenCalled();
      expect(await ready).toBe("ready");
      expect(time.pending.size).toBe(0);
    } finally {
      window.orkestrator = original;
      window.orkestratorDesktopHost = originalHost;
    }
  });

  test("a missing preload expires without leaving retries running", async () => {
    const time = clock();
    const ready = waitForDesktopConnection({ getApi: () => undefined, timer: time.timer });
    await time.fire(10_000);
    expect(await ready).toBe("bridge-unavailable");
    expect(time.pending.size).toBe(0);
  });

  test("a hung backend expires and owns a late rejection without starting more work", async () => {
    const time = clock();
    const bridge = api();
    let reject!: (error: Error) => void;
    bridge.invoke = mock(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    ) as typeof bridge.invoke;
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    await time.fire(0);
    await time.fire(10_000);
    expect(await ready).toBe("backend-unavailable");
    reject(new Error("late failure"));
    await time.fire(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(time.pending.size).toBe(0);
  });

  test("a timed-out IPC handshake cannot issue a late backend request", async () => {
    const time = clock();
    const bridge = api();
    let resolve!: (value: unknown) => void;
    bridge.connections!.list = mock(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    ) as never;
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    await time.fire(10_000);
    expect(await ready).toBe("bridge-unavailable");
    resolve({ activeConnectionId: "local", localAvailable: true });
    await time.fire(0);
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  test("remote windows can reach their connection settings even when the remote host is offline", async () => {
    const time = clock();
    const bridge = api(true);
    expect(await waitForDesktopConnection({ getApi: () => bridge, timer: time.timer })).toBe(
      "ready",
    );
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  test("a permanently unavailable Local backend mounts the degraded application state", async () => {
    const time = clock();
    const bridge = api(false, false);
    expect(await waitForDesktopConnection({ getApi: () => bridge, timer: time.timer })).toBe(
      "ready",
    );
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  test("keeps a confirmed backend failure when a retry connection-list request hangs", async () => {
    const time = clock();
    const bridge = api();
    bridge.invoke = mock(async () => {
      throw new Error("backend stopped");
    }) as typeof bridge.invoke;
    let hang!: () => void;
    bridge.connections!.list = mock()
      .mockResolvedValueOnce({ activeConnectionId: "local", localAvailable: true })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            hang = () => resolve({ activeConnectionId: "local", localAvailable: true });
          }),
      ) as never;

    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    await time.fire(0);
    await time.fire(250);
    await time.fire(10_000);
    expect(await ready).toBe("backend-unavailable");
    hang();
    await time.fire(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  });
});

describe("loading the renderer while the backend read is out (UI-performance item 1003)", () => {
  test("reaches once, after the connection list and while get_config is still pending", async () => {
    const time = clock();
    const bridge = api();
    const order: string[] = [];
    let answer!: () => void;
    bridge.invoke = mock(() => {
      order.push("get_config");
      return new Promise((done) => {
        answer = () => done({});
      });
    }) as typeof bridge.invoke;
    let result: string | undefined;
    void waitForDesktopConnection({
      getApi: () => bridge,
      timer: time.timer,
      onReachable: () => order.push("reachable"),
    }).then((value) => {
      result = value;
    });
    await time.fire(0);
    expect(order).toEqual(["get_config", "reachable"]);
    expect(result).toBeUndefined();
    answer();
    await time.fire(0);
    expect(result).toBe("ready");
    expect(order).toEqual(["get_config", "reachable"]);
  });

  test("a hung backend still ends on the failure answer after the renderer began loading", async () => {
    const time = clock();
    const bridge = api();
    bridge.invoke = mock(() => new Promise(() => undefined)) as typeof bridge.invoke;
    const onReachable = mock(() => undefined);
    const ready = waitForDesktopConnection({
      getApi: () => bridge,
      timer: time.timer,
      onReachable,
    });
    await time.fire(0);
    await time.fire(10_000);
    expect(await ready).toBe("backend-unavailable");
    expect(onReachable).toHaveBeenCalledTimes(1);
  });

  test("a retried read does not reach twice, and a throwing caller does not stop the check", async () => {
    const time = clock();
    const bridge = api();
    bridge.invoke = mock().mockRejectedValueOnce(new Error("not ready")).mockResolvedValue({});
    const onReachable = mock(() => {
      throw new Error("diagnostics failed");
    });
    const ready = waitForDesktopConnection({
      getApi: () => bridge,
      timer: time.timer,
      onReachable,
    });
    await time.fire(0);
    await time.fire(250);
    expect(await ready).toBe("ready");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    expect(onReachable).toHaveBeenCalledTimes(1);
  });

  test("nothing is loaded early while main answers starting, or when it reports failure", async () => {
    const time = clock();
    const bridge = api();
    bridge.connections!.list = mock()
      .mockResolvedValueOnce({
        activeConnectionId: "local",
        connections: [],
        startupState: "starting",
      })
      .mockResolvedValueOnce({
        activeConnectionId: "local",
        connections: [],
        startupState: "failed",
      }) as never;
    const onReachable = mock(() => undefined);
    const ready = waitForDesktopConnection({
      getApi: () => bridge,
      timer: time.timer,
      onReachable,
    });
    await time.fire(0);
    await time.fire(250);
    expect(await ready).toBe("backend-unavailable");
    expect(onReachable).not.toHaveBeenCalled();
  });

  test("the startup passes its prepare step to the connection check", async () => {
    const view = target();
    const prepare = mock(() => undefined);
    const start = mock(async () => {});
    const connect = mock(async ({ onReachable }: { onReachable?: () => void }) => {
      onReachable?.();
      return "ready" as const;
    });
    await startDesktopRenderer({ target: view as never, start, prepare, connect });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("desktop startup while the backend starts", () => {
  const startupReply = (startupState: "starting" | "failed") => ({
    activeConnectionId: "local",
    connections: [],
    startupState,
  });

  test("keeps waiting past the deadline while main answers starting", async () => {
    const time = clock();
    const bridge = api();
    bridge.connections!.list = mock(async () => startupReply("starting")) as never;
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    let result: string | undefined;
    void ready.then((value) => {
      result = value;
    });
    await time.fire(0);
    // Forty answers of "starting" span the original ten-second deadline.
    for (let attempt = 0; attempt < 40; attempt += 1) await time.fire(250);
    expect(result).toBeUndefined();
    expect(time.pending.has(10_000)).toBe(true);
    // A main process that stops answering still times out.
    bridge.connections!.list = mock(() => new Promise(() => undefined)) as never;
    await time.fire(250);
    await time.fire(10_000);
    expect(result).toBe("bridge-unavailable");
  });

  test("ends the wait at once when main reports the connection failed", async () => {
    const time = clock();
    const bridge = api();
    bridge.connections!.list = mock(async () => startupReply("failed")) as never;
    const ready = waitForDesktopConnection({ getApi: () => bridge, timer: time.timer });
    await time.fire(0);
    expect(await ready).toBe("backend-unavailable");
    expect(time.pending.size).toBe(0);
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
});

function target(protocol = "file:", userAgent = "Electron/42", rootHtml = "") {
  const document = window.document.implementation.createHTMLDocument();
  document.body.innerHTML = `<div id="root">${rootHtml}</div>`;
  return { document, location: { protocol, reload: mock(() => {}) }, navigator: { userAgent } };
}

describe("desktop startup during a database upgrade", () => {
  const FRAME =
    '<div data-startup-frame><div class="ork-startup-main"><p role="status">Starting…</p></div></div>';
  type Connect = NonNullable<Parameters<typeof startDesktopRenderer>[0]["connect"]>;
  type Report = NonNullable<Parameters<Connect>[0]["onUpgrade"]>;

  test("each starting answer passes on the upgrade it carries", async () => {
    const time = clock();
    const bridge = api();
    const reply = { activeConnectionId: "local", connections: [], startupState: "starting" };
    let startupUpgrade: { completed: number; total: number } | undefined;
    bridge.connections!.list = mock(async () => ({ ...reply, startupUpgrade })) as never;
    const onUpgrade = mock(() => undefined);
    void waitForDesktopConnection({ getApi: () => bridge, timer: time.timer, onUpgrade });
    await time.fire(0);
    startupUpgrade = { completed: 1, total: 3 };
    await time.fire(250);
    expect(onUpgrade.mock.calls as unknown[]).toEqual([[null], [{ completed: 1, total: 3 }]]);
  });

  test.each([
    ["the static frame", FRAME],
    ["the startup panel", ""],
  ])("says so inside %s, counts the steps, and puts the screen back", async (_name, html) => {
    const view = target("file:", "Electron/42", html);
    let report!: Report;
    let finish!: (result: "ready") => void;
    const startup = startDesktopRenderer({
      target: view as never,
      start: async () => {},
      connect: ({ onUpgrade }) => {
        report = onUpgrade!;
        return new Promise((resolve) => (finish = resolve));
      },
    });
    const root = view.document.getElementById("root")!;
    const before = root.innerHTML;
    report(null);
    expect(root.innerHTML).toBe(before);

    report({ completed: 1, total: 3 });
    expect(root.textContent).toContain("Upgrading your data");
    expect(root.textContent).toContain("Leave the app open");
    expect(root.textContent).toContain("1 of 3 steps complete");
    expect(root.querySelectorAll('section[role="status"]')).toHaveLength(1);
    if (html) expect(root.querySelector("[data-startup-frame]")).not.toBeNull();
    report({ completed: 2, total: 3 });
    expect(root.textContent).toContain("2 of 3 steps complete");
    report({ completed: 3, total: 3 });
    expect(root.textContent).toContain("Finishing");

    report(null);
    expect(root.innerHTML).toBe(before);
    finish("ready");
    await startup;
  });
});

describe("desktop startup screen", () => {
  test("never imports or mounts the workspace on connection failure and offers reload", async () => {
    const view = target();
    const start = mock(async () => {});
    await startDesktopRenderer({
      target: view as never,
      start,
      connect: async () => "bridge-unavailable",
    });
    expect(start).not.toHaveBeenCalled();
    expect(view.document.querySelector('[role="alert"]')?.textContent).toContain(
      "couldn’t connect",
    );
    expect(view.document.body.textContent).not.toContain("Docker");
    view.document.querySelector("button")!.click();
    expect(view.location.reload).toHaveBeenCalledTimes(1);
  });

  test("does not load the app until the connection is ready", async () => {
    const view = target();
    let resolve!: (result: "ready") => void;
    const connect = () =>
      new Promise<"ready">((done) => {
        resolve = done;
      });
    const start = mock(async () => {});
    const startup = startDesktopRenderer({ target: view as never, start, connect });
    expect(start).not.toHaveBeenCalled();
    expect(view.document.querySelector('[role="status"]')).not.toBeNull();
    resolve("ready");
    await startup;
    expect(start).toHaveBeenCalledTimes(1);
  });

  test("the application mount replaces the temporary startup panel", async () => {
    const view = target();
    const start = mock(async () => {
      const application = view.document.createElement("section");
      application.dataset.testid = "application";
      view.document.getElementById("root")!.replaceChildren(application);
    });

    await startDesktopRenderer({ target: view as never, start, connect: async () => "ready" });

    expect(view.document.querySelector('[role="status"]')).toBeFalsy();
    expect(view.document.querySelector('[data-testid="application"]')).not.toBeNull();
    expect(view.document.getElementById("root")?.children).toHaveLength(1);
  });

  test("reports the workspace mounted once its first render replaces the startup screen", async () => {
    const view = target();
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    try {
      let mount!: () => void;
      const start = mock(async () => {
        // React commits after `render()` returns, in a later task.
        mount = () =>
          view.document
            .getElementById("root")!
            .replaceChildren(view.document.createElement("section"));
      });
      await startDesktopRenderer({ target: view as never, start, connect: async () => "ready" });
      await Promise.resolve();
      expect(info.mock.calls.flat()).toEqual([
        "[DesktopStartup] checking",
        "[DesktopStartup] ready",
      ]);
      mount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      view.document.getElementById("root")!.append(view.document.createElement("div"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(info.mock.calls.flat()).toEqual([
        "[DesktopStartup] checking",
        "[DesktopStartup] ready",
        "[DesktopStartup] mounted",
      ]);
    } finally {
      info.mockRestore();
    }
  });

  test("ordinary browser gateways bypass the desktop check", async () => {
    const view = target("https:", "Chrome/140");
    const connect = mock(async () => "ready" as const);
    const start = mock(async () => {});
    await startDesktopRenderer({ target: view as never, start, connect });
    expect(connect).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(isDesktopRenderer(target("http:", "Electron/42") as never)).toBe(true);
    expect(isDesktopRenderer(target("file:", "Chrome/140") as never)).toBe(true);
  });

  test("a failed renderer import has a reload action instead of a blank window", async () => {
    const view = target();
    const error = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await startDesktopRenderer({
        target: view as never,
        connect: async () => "ready",
        start: async () => {
          throw new Error("chunk missing");
        },
      });
      expect(view.document.querySelector("button")?.textContent).toBe("Reload window");
      const lines = error.mock.calls.map(([line]) => String(line));
      expect(lines[0]).toBe("[DesktopStartup] renderer-load-failed");
      expect(lines[1]).toStartWith("[web.startup] renderer.load-failed error.name=Error");
      expect(lines[1]).toContain('error.message="chunk missing"');
      expect(lines[1]).toContain("error.stack=");
    } finally {
      error.mockRestore();
    }
  });
});

// The static frame `index.html` paints before any script (UI-performance item 2002).
const FRAME =
  '<div class="ork-startup-frame" data-startup-frame aria-busy="true">' +
  '<div class="ork-startup-main"><p role="status">Starting…</p></div></div>';

describe("desktop startup with the static frame", () => {
  test("keeps the frame while connecting instead of a second starting screen", async () => {
    const view = target("file:", "Electron/42", FRAME);
    let resolve!: (result: "ready") => void;
    const startup = startDesktopRenderer({
      target: view as never,
      start: async () => undefined,
      connect: () =>
        new Promise<"ready">((done) => {
          resolve = done;
        }),
    });
    expect(view.document.querySelector("[data-startup-frame]")).not.toBeNull();
    expect(view.document.body.textContent).not.toContain("Starting Orkestrator");
    resolve("ready");
    await startup;
  });

  test("a failed start replaces the frame with the failure screen", async () => {
    const view = target("file:", "Electron/42", FRAME);
    await startDesktopRenderer({
      target: view as never,
      start: async () => undefined,
      connect: async () => "backend-unavailable",
    });
    expect(view.document.querySelector("[data-startup-frame]") === null).toBe(true);
    expect(view.document.querySelector('[role="alert"]')?.textContent).toContain(
      "couldn’t connect",
    );
  });

  test("the mounted marker ignores the frame and fires once the app replaces it", async () => {
    const view = target("file:", "Electron/42", FRAME);
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    try {
      let mount!: () => void;
      const root = () => view.document.getElementById("root")!;
      await startDesktopRenderer({
        target: view as never,
        connect: async () => "ready",
        start: async () => {
          mount = () => root().replaceChildren(view.document.createElement("section"));
        },
      });
      // Something changing #root while the frame is still there is not a mount.
      root().querySelector("[data-startup-frame]")!.append(view.document.createElement("span"));
      root().append(view.document.createElement("div"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(info.mock.calls.flat()).not.toContain("[DesktopStartup] mounted");
      // Nor is #root left empty.
      root().replaceChildren();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(info.mock.calls.flat()).not.toContain("[DesktopStartup] mounted");
      mount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(info.mock.calls.flat().filter((line) => line === "[DesktopStartup] mounted")).toEqual([
        "[DesktopStartup] mounted",
      ]);
    } finally {
      info.mockRestore();
    }
  });
});
