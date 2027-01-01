import { afterEach, describe, expect, mock, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { bootstrapRenderer } from "./renderer-bootstrap";
import { startRendererDiagnostics } from "./renderer-diagnostics";
import { RENDERER_ERROR_PENDING_KEY, startRendererErrorUpload } from "./renderer-error-upload";
import { startDesktopRenderer, waitForDesktopConnection } from "./desktop-startup";
import { applyRendererLogLevel } from "./debug-log";
import { rendererErrorRing } from "./renderer-error-ring";

describe("renderer entry bootstrap", () => {
  let logs: LogCapture | undefined;
  afterEach(() => logs?.restore());

  test("installs global diagnostics before dynamically loading and starting the renderer", async () => {
    const order: string[] = [];
    const listeners = new Map<string, (event: any) => void>();
    logs = captureLogs();
    const emitMarker = mock((_event: string) => undefined);
    const target = {
      addEventListener: (type: string, listener: (event: any) => void) => {
        order.push(`listen:${type}`);
        listeners.set(type, listener);
      },
    };
    const startRenderer = mock(async () => {
      order.push("renderer:start");
    });
    const loadRenderer = mock(async () => {
      order.push("renderer:import");
      return { startRenderer };
    });
    const startDesktop = mock(async ({ start }: { start(): Promise<void> }) => {
      order.push("desktop:start");
      listeners.get("error")?.({
        message: "startup failed",
        filename: "renderer.js",
        lineno: 1,
        colno: 2,
        error: new Error("startup failed"),
      });
      await start();
    });

    await bootstrapRenderer({
      target: target as never,
      startDesktop: startDesktop as never,
      loadRenderer,
      emitMarker,
    });

    expect(order).toEqual([
      "listen:error",
      "listen:unhandledrejection",
      "desktop:start",
      "renderer:import",
      "renderer:start",
    ]);
    expect(emitMarker.mock.calls).toEqual([["renderer-error"]]);
    expect(loadRenderer).toHaveBeenCalledTimes(1);
  });

  test("preparation loads once and starts diagnostics after readiness", async () => {
    const order: string[] = [];
    const startRenderer = mock(async () => {
      order.push("renderer:start");
    });
    const loadRenderer = mock(async () => {
      order.push("renderer:import");
      return { startRenderer };
    });
    const startDesktop = mock(
      async ({ start, prepare }: { start(): Promise<void>; prepare?: () => void }) => {
        prepare?.();
        order.push("connection:ready");
        await start();
      },
    );

    await bootstrapRenderer({
      target: { addEventListener: () => undefined } as never,
      startDiagnostics: () => {
        order.push("diagnostics");
      },
      startDesktop: startDesktop as never,
      loadRenderer,
      emitMarker: () => undefined,
    });

    expect(order).toEqual(["renderer:import", "connection:ready", "diagnostics", "renderer:start"]);
    expect(loadRenderer).toHaveBeenCalledTimes(1);
  });

  test("a prepared load that fails is reported once, by start", async () => {
    logs = captureLogs();
    const failure = new Error("chunk missing");
    let started: Promise<void> | undefined;
    await bootstrapRenderer({
      target: { addEventListener: () => undefined } as never,
      startDiagnostics: () => undefined,
      startDesktop: (async ({
        start,
        prepare,
      }: {
        start(): Promise<void>;
        prepare?: () => void;
      }) => {
        prepare?.();
        // Let the rejection settle before start awaits it.
        await new Promise((resolve) => setTimeout(resolve, 0));
        started = start();
        await started.catch(() => undefined);
      }) as never,
      loadRenderer: () => Promise.reject(failure),
      emitMarker: () => undefined,
    });
    await expect(started!).rejects.toBe(failure);
  });

  test("keeps runtime error details in DevTools without emitting startup markers", async () => {
    const listeners = new Map<string, (event: any) => void>();
    logs = captureLogs();
    const emitMarker = mock((_event: string) => undefined);
    await bootstrapRenderer({
      target: {
        addEventListener: (type: string, listener: (event: any) => void) => {
          listeners.set(type, listener);
        },
      } as never,
      startDesktop: (async ({ start }: { start(): Promise<void> }) => start()) as never,
      loadRenderer: async () => ({ startRenderer: async () => undefined }),
      emitMarker,
    });

    listeners.get("error")?.({
      message: "later failure",
      filename: "http://localhost:1420/assets/runtime.js?v=private",
      lineno: 3,
      colno: 4,
      error: new Error("later failure"),
    });
    listeners.get("unhandledrejection")?.({ reason: new Error("later rejection") });

    expect(emitMarker).not.toHaveBeenCalled();
    const records = logs.records();
    expect(records.map(({ level, area, event }) => [level, area, event])).toEqual([
      ["error", "web.window", "error.unhandled"],
      ["error", "web.window", "rejection.unhandled"],
    ]);
    expect(records[0]?.fields).toMatchObject({
      error: { name: "Error", message: "later failure" },
      file: "runtime.js",
      line: 3,
      column: 4,
    });
    expect(records[1]?.fields).toMatchObject({ error: { message: "later rejection" } });
    expect(logs.lines.join("\n")).not.toContain("private");
  });

  test("a window error with no error object keeps its message", async () => {
    const listeners = new Map<string, (event: any) => void>();
    logs = captureLogs();
    await bootstrapRenderer({
      target: {
        addEventListener: (type: string, listener: (event: any) => void) => {
          listeners.set(type, listener);
        },
      } as never,
      startDesktop: (async ({ start }: { start(): Promise<void> }) => start()) as never,
      loadRenderer: async () => ({ startRenderer: async () => undefined }),
    });

    listeners.get("error")?.({ message: "Script error.", lineno: 0, colno: 0 });

    expect(logs.lines.join("\n")).toContain("Script error.");
  });

  describe("the browser's ResizeObserver notice", () => {
    const NOTICES = [
      "ResizeObserver loop completed with undelivered notifications.",
      "ResizeObserver loop limit exceeded",
    ];

    /** Bootstraps with a fake window; `during` runs before startup has finished. */
    async function windowErrors(during?: (report: (event: object) => void) => void) {
      let listener: ((event: any) => void) | undefined;
      const report = (event: object) => listener?.({ lineno: 0, colno: 0, ...event });
      const emitMarker = mock((_event: string) => undefined);
      logs = captureLogs();
      rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);
      await bootstrapRenderer({
        target: {
          addEventListener: (type: string, added: (event: any) => void) => {
            if (type === "error") listener = added;
          },
        } as never,
        startDiagnostics: () => undefined,
        startDesktop: (async ({ start }: { start(): Promise<void> }) => {
          during?.(report);
          await start();
        }) as never,
        loadRenderer: async () => ({ startRenderer: async () => undefined }),
        emitMarker,
      });
      return { report, emitMarker };
    }
    const unsent = () => rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);

    test.each(NOTICES)("is not recorded, once or many times: %s", async (message) => {
      // Chromium and WebKit send `error: null`, Firefox `undefined`.
      const { report, emitMarker } = await windowErrors((early) => early({ message, error: null }));
      for (let index = 0; index < 200; index += 1) {
        report({ message, error: index % 2 ? null : undefined });
      }

      expect(logs!.records()).toEqual([]);
      expect(unsent()).toEqual([]);
      expect(emitMarker).not.toHaveBeenCalled();
    });

    test("does not keep a real error that follows it from being recorded", async () => {
      const { report } = await windowErrors();
      for (let index = 0; index < 200; index += 1) {
        report({ message: NOTICES[index % NOTICES.length], error: null });
      }
      report({ message: "Uncaught TypeError: broken", error: new TypeError("broken") });

      expect(logs!.records().map(({ event, fields }) => [event, fields])).toMatchObject([
        ["error.unhandled", { error: { name: "TypeError", message: "broken" } }],
      ]);
      expect(unsent()).toMatchObject([{ errorClass: "TypeError", boundary: "window", count: 1 }]);
    });

    test.each<{ message: string; error?: Error }>([
      // Another text, with and without an error object.
      { message: "ResizeObserver is not defined" },
      { message: `Uncaught Error: ${NOTICES[0]}` },
      { message: `${NOTICES[1]} by the sidebar` },
      { message: "Uncaught TypeError", error: new TypeError("ResizeObserver.observe failed") },
      // The notice's own text, but something threw it.
      { message: NOTICES[0]!, error: new Error(NOTICES[0]) },
    ])("another error that mentions ResizeObserver is recorded: %j", async (event) => {
      const { report } = await windowErrors();
      report(event);

      expect(logs!.records().map(({ level, event: name }) => [level, name])).toEqual([
        ["error", "error.unhandled"],
      ]);
      expect(unsent()).toMatchObject([{ boundary: "window", count: 1 }]);
    });
  });

  test("records window errors and rejections in the error ring, not as markers", async () => {
    const listeners = new Map<string, (event: any) => void>();
    logs = captureLogs();
    const emitMarker = mock((_event: string) => undefined);
    await bootstrapRenderer({
      target: {
        addEventListener: (type: string, listener: (event: any) => void) => {
          listeners.set(type, listener);
        },
      } as never,
      startDesktop: (async ({ start }: { start(): Promise<void> }) => start()) as never,
      loadRenderer: async () => ({ startRenderer: async () => undefined }),
      emitMarker,
    });
    rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);

    listeners.get("error")?.({ message: "x", error: new RangeError("secret text") });
    listeners.get("unhandledrejection")?.({ reason: "secret text" });

    const recorded = rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);
    expect(recorded.map(({ errorClass, boundary }) => [errorClass, boundary])).toEqual([
      ["RangeError", "window"],
      ["NonErrorThrow", "rejection"],
    ]);
    expect(JSON.stringify(recorded)).not.toContain("secret");
    expect(emitMarker).not.toHaveBeenCalled();
  });
});

test("a rejected import still reports debug and uploads content-free failure on the startup screen", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const original = window.orkestrator;
  const report = mock(async () => true);
  const invoke = mock(async () => ({}));
  window.orkestrator = { invoke, window: { setRendererDebugLogging: report } } as never;
  localStorage.setItem("orkestrator:debug", "1");
  applyRendererLogLevel();
  let tick: (() => void) | undefined;
  let stop: (() => void) | undefined;
  rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);
  try {
    await bootstrapRenderer({
      startDiagnostics: () => {
        stop = startRendererDiagnostics(window, (options) =>
          startRendererErrorUpload({
            ...options,
            timer: {
              set: (callback) => {
                tick = callback;
                return 1;
              },
              clear: () => {},
            },
          }),
        );
      },
      startDesktop: (options) =>
        startDesktopRenderer({
          ...options,
          target: { location: { protocol: "file:", reload() {} }, navigator, document } as never,
          connect: async ({ onReachable }) => {
            onReachable?.();
            await Promise.resolve();
            return "ready";
          },
        }),
      loadRenderer: async () => {
        throw new TypeError("private bundle path");
      },
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("couldn’t connect");
    expect(report).toHaveBeenCalledWith(true);
    await tick?.();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain("private");
    expect(invoke.mock.calls[0]).toMatchObject([
      "record_renderer_errors",
      { entries: [{ errorClass: "TypeError", boundary: "window" }] },
    ]);
  } finally {
    stop?.();
    window.orkestrator = original;
    localStorage.removeItem("orkestrator:debug");
    applyRendererLogLevel();
  }
});

test("backend-unavailable still reports debug without importing the app or uploading", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const original = window.orkestrator;
  const report = mock(async () => true);
  window.orkestrator = { window: { setRendererDebugLogging: report } } as never;
  localStorage.setItem("orkestrator:debug", "1");
  applyRendererLogLevel();
  const loadRenderer = mock(async () => ({ startRenderer: async () => {} }));
  const startDiagnostics = mock(() => undefined);
  try {
    await bootstrapRenderer({
      startDiagnostics,
      startDesktop: (options) =>
        startDesktopRenderer({
          ...options,
          target: { location: { protocol: "file:", reload() {} }, navigator, document } as never,
          connect: async () => "backend-unavailable",
        }),
      loadRenderer,
    });
    expect(report).toHaveBeenCalledWith(true);
    expect(loadRenderer).not.toHaveBeenCalled();
    expect(startDiagnostics).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("couldn’t connect");
  } finally {
    window.orkestrator = original;
    localStorage.removeItem("orkestrator:debug");
    applyRendererLogLevel();
  }
});

test("prepared startup that times out leaves a pending diagnostics batch queued", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const original = window.orkestrator;
  const pendingBatch = JSON.stringify([
    {
      errorClass: "TypeError",
      boundary: "window",
      route: "window",
      fingerprint: "0a1b2c3d",
      count: 1,
    },
  ]);
  const originalBatch = sessionStorage.getItem(RENDERER_ERROR_PENDING_KEY);
  sessionStorage.setItem(RENDERER_ERROR_PENDING_KEY, pendingBatch);
  const proof = Promise.withResolvers<never>();
  const invoke = mock((command: string) =>
    command === "get_config" ? proof.promise : Promise.resolve({}),
  );
  window.orkestrator = {
    invoke,
    connections: { list: async () => ({ activeConnectionId: "local", localAvailable: true }) },
  } as never;
  let deadline: (() => void) | undefined;
  let tick: (() => void) | undefined;
  let stop: (() => void) | undefined;
  const prepared = Promise.withResolvers<void>();
  const startRenderer = mock(async () => {});
  const startDiagnostics = mock(() => {
    stop = startRendererDiagnostics(window, (options) =>
      startRendererErrorUpload({
        ...options,
        timer: {
          set: (callback) => {
            tick = callback;
            return callback;
          },
          clear: () => {},
        },
      }),
    );
    return stop;
  });
  try {
    const startup = bootstrapRenderer({
      target: { addEventListener: () => {} },
      startDiagnostics,
      startDesktop: (options) =>
        startDesktopRenderer({
          ...options,
          target: { location: { protocol: "file:", reload() {} }, navigator, document } as never,
          connect: ({ onReachable }) =>
            waitForDesktopConnection({
              onReachable,
              timer: {
                set: (callback) => {
                  deadline = callback;
                  return callback;
                },
                clear: () => {},
              },
            }),
        }),
      loadRenderer: async () => {
        prepared.resolve();
        return { startRenderer };
      },
    });
    await prepared.promise;
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Starting");
    deadline?.();
    await startup;
    await tick?.();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain("couldn’t connect");
    expect(startRenderer).not.toHaveBeenCalled();
    expect(startDiagnostics).not.toHaveBeenCalled();
    expect(invoke.mock.calls).toEqual([["get_config"]]);
    expect(sessionStorage.getItem(RENDERER_ERROR_PENDING_KEY)).toBe(pendingBatch);
  } finally {
    proof.reject(new Error("late backend failure"));
    stop?.();
    window.orkestrator = original;
    rendererErrorRing.takeUnsent(Number.MAX_SAFE_INTEGER);
    if (originalBatch === null) sessionStorage.removeItem(RENDERER_ERROR_PENDING_KEY);
    else sessionStorage.setItem(RENDERER_ERROR_PENDING_KEY, originalBatch);
  }
});

test("tells the iOS shell its debug state at start, before the app loads or the backend answers", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const originalShell = window.orkestratorNativeShell;
  const order: string[] = [];
  const setWebInspectable = mock(async (enabled: boolean) => {
    order.push(`inspectable:${enabled}`);
  });
  window.orkestratorNativeShell = { setWebInspectable } as never;
  localStorage.setItem("orkestrator:debug", "1");
  applyRendererLogLevel();
  const loadRenderer = mock(async () => ({ startRenderer: async () => {} }));
  try {
    // A failed connection check is exactly when inspection is wanted.
    await bootstrapRenderer({
      target: { addEventListener: () => {} } as never,
      startDiagnostics: () => undefined,
      startDesktop: async () => {
        order.push("desktop:start");
      },
      loadRenderer,
    });
    expect(order).toEqual(["inspectable:true", "desktop:start"]);
    expect(setWebInspectable).toHaveBeenCalledTimes(1);

    // Off is reported too, so a page that starts without debug turns it off.
    localStorage.removeItem("orkestrator:debug");
    applyRendererLogLevel();
    await bootstrapRenderer({
      target: { addEventListener: () => {} } as never,
      startDiagnostics: () => undefined,
      startDesktop: async () => {},
      loadRenderer,
    });
    expect(setWebInspectable.mock.calls.at(-1)).toEqual([false]);
  } finally {
    window.orkestratorNativeShell = originalShell;
    localStorage.removeItem("orkestrator:debug");
    applyRendererLogLevel();
  }
});
