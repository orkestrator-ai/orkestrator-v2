import { describe, expect, mock, test } from "bun:test";
import { createApplicationMenuTemplate } from "../electron/application-menu";
import type { MenuItemConstructorOptions } from "electron";
import { RendererDebugTools, type DebugRenderer } from "../electron/renderer-debug-tools";
import { registerMainIpc } from "../electron/ipc";
import {
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_RICH_TEXT_CHARS,
  type ClipboardItemLike,
} from "../electron/clipboard";
import { fixtureTargets } from "@orkestrator/protocol/testing/web-annotations-fixtures";

const CAPTURE_ID = "capture-0f8fad5b-d9cb-469f-a165-70867728950e";

type IpcEvent = {
  senderFrame: { url: string } | null;
  sender?: {
    id: number;
    capturePage?(): Promise<{ isEmpty(): boolean; toPNG(): Uint8Array }>;
  };
};
type Handler = (event: IpcEvent, ...args: unknown[]) => unknown;

function createHarness(
  options: {
    backend?: { invoke: ReturnType<typeof mock> } | null;
    window?: unknown;
    browserPreviews?: boolean;
    routeBrowserPreviews?: boolean;
    debugTools?: RendererDebugTools;
    lookupRenderer?: (id: number) => DebugRenderer | undefined;
  } = {},
) {
  const trustedRendererUrl = "file:///app/web/index.html";
  const handlers = new Map<string, Handler>();
  const syncHandlers = new Map<
    string,
    (event: IpcEvent & { returnValue: unknown }, ...args: unknown[]) => void
  >();
  const backend =
    options.backend === undefined
      ? {
          invoke: mock(async (_command: string, args: Record<string, unknown>) => ({
            ok: true,
            args,
          })),
        }
      : options.backend;
  const setZoomFactor = mock(() => undefined);
  const window =
    options.window === undefined ? { id: 1, webContents: { setZoomFactor } } : options.window;
  const resizedClipboardImage = {
    isEmpty: mock(() => false),
    getSize: mock(() => ({ width: 2000, height: 1000 })),
    resize: mock(() => {
      throw new Error("already resized");
    }),
    toDataURL: mock(() => "data:image/png;base64,resized"),
    toPNG: mock(() => Buffer.from("resized-png")),
  };
  const clipboardImage = {
    isEmpty: mock(() => false),
    getSize: mock(() => ({ width: 16, height: 9 })),
    resize: mock(() => resizedClipboardImage),
    toDataURL: mock(() => "data:image/png;base64,abc"),
    toPNG: mock(() => Buffer.from("png")),
  };
  // The image decoded from a renderer data URL for clipboard writes.
  const writtenImage = {
    isEmpty: mock(() => false),
    getSize: mock(() => ({ width: 2, height: 2 })),
    resize: mock(() => writtenImage),
    toDataURL: mock(() => "data:image/png;base64,def"),
    toPNG: mock(() => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  };
  const nativeImage = {
    createFromBuffer: mock((_buffer: Buffer) => clipboardImage),
    createFromDataURL: mock((_dataUrl: string) => writtenImage),
  };
  const appApi = {
    exit: mock(() => undefined),
    quit: mock(() => undefined),
    relaunch: mock(() => undefined),
  };
  const clipboardPng = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  const clipboardImageItem: ClipboardItemLike = {
    types: ["text/plain", "image/png"],
    getType: mock(async (_type: string): Promise<unknown> => clipboardPng),
  };
  const clipboardApi = {
    readText: mock(async () => "copied"),
    writeText: mock(async (_text: string) => undefined),
    read: mock(async (): Promise<ClipboardItemLike[]> => [clipboardImageItem]),
    write: mock(async (_items: ClipboardItemLike[]) => undefined),
  };
  const createClipboardItem = mock((items: Record<string, Blob>) => ({
    types: Object.keys(items),
    getType: async (type: string): Promise<unknown> => items[type],
    items,
  }));
  const shellApi = {
    openExternal: mock(async () => undefined),
  };
  const getMacOsPermissions = mock(async () => ({
    supported: true,
    missing: [],
  }));
  const getMacOsPermissionHandoff = mock((): { supported: boolean; missing: never[] } | null => ({
    supported: true,
    missing: [],
  }));
  const webClientStatus = {
    enabled: true,
    running: true,
    url: "http://100.88.12.3:34121/",
    error: null,
  };
  const getWebClientStatus = mock(() => webClientStatus);
  const setWebClientEnabled = mock(async (enabled: boolean) => ({
    ...webClientStatus,
    enabled,
    running: enabled,
    url: enabled ? webClientStatus.url : null,
  }));
  const resetWebClientServe = mock(async () => webClientStatus);
  const gatewayTokenSettings = {
    token: "test-token-123456",
    editable: true,
    source: "file" as const,
  };
  const getGatewayTokenSettings = mock(async () => gatewayTokenSettings);
  const setGatewayToken = mock(async (token: string) => ({ ...gatewayTokenSettings, token }));
  const connectionList = {
    activeConnectionId: "local",
    connections: [
      {
        id: "local",
        name: "Local",
        address: null,
        kind: "local" as const,
        active: true,
        requiresToken: false,
      },
    ],
  };
  const listConnections = mock(() => connectionList);
  const probeConnection = mock(async () => true);
  const connectToRemote = mock(async () => connectionList);
  const updateConnectionToken = mock(async () => connectionList);
  const renameConnection = mock(async () => connectionList);
  const useConnection = mock(async () => connectionList);
  const previewCommandHandover = mock(async () => ({ kind: "already-command-node" as const }));
  const handOverCommandNode = mock(async () => null);
  const forgetConnection = mock(async () => connectionList);
  const openConnectionWindow = mock(async () => undefined);
  const setRendererDebugLogging = mock((event: { sender?: { id: number } }, enabled: boolean) => {
    options.debugTools?.reportSender(event, enabled, options.lookupRenderer ?? (() => undefined));
  });
  const attentionBadge = {
    report: mock(() => undefined),
    claim: mock(() => false),
    share: mock(() => undefined),
  };
  const browserPreviewState = {
    tabId: "browser-1",
    url: "http://localhost:3000/",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: null,
  };
  const browserPreviews = {
    attach: mock(async () => browserPreviewState),
    setBounds: mock(() => browserPreviewState),
    setVisible: mock(() => browserPreviewState),
    goBack: mock(() => browserPreviewState),
    goForward: mock(() => browserPreviewState),
    reload: mock(() => browserPreviewState),
    openDevTools: mock(() => browserPreviewState),
    startCapture: mock(async () => ({ status: "inactive" as const })),
    getCaptureStatus: mock(async () => ({ status: "inactive" as const })),
    cancelCapture: mock(async () => undefined),
    listPendingCaptures: mock(async () => []),
    readPendingCaptureWire: mock(async () => null),
    replacePendingCaptureImage: mock(async () => ({}) as never),
    acknowledgePendingCapture: mock(async () => undefined),
    discardPendingCapture: mock(async () => undefined),
    showPins: mock(async () => []),
    clearPins: mock(async () => undefined),
    getCaptureCapabilities: mock(() => ({}) as never),
    recordPendingCaptureReceipt: mock(async () => null),
    listExpiredCaptureNotices: mock(async () => []),
    dismissExpiredCaptureNotices: mock(async () => undefined),
    getPinResults: mock(async () => null),
    getCaptureDiagnostics: mock(async () => ({}) as never),
    showOnPage: mock(async () => ({}) as never),
    captureResponsiveSet: mock(async () => ({}) as never),
    startTrace: mock(async () => ({ recording: true, steps: 0, elapsedMs: 0, stopReason: null })),
    traceStatus: mock(() => ({ recording: true, steps: 1, elapsedMs: 1, stopReason: null })),
    markTrace: mock(() => ({ recording: true, steps: 2, elapsedMs: 2, stopReason: null })),
    stopTrace: mock(async () => ({}) as never),
    destroy: mock(() => undefined),
  };
  const routedPreview = mock(() => browserPreviews);

  registerMainIpc({
    getBackend: () => backend,
    getMainWindow: () => window as never,
    ipc: {
      handle: (channel, listener) => handlers.set(channel, listener),
      on: (channel, listener) => syncHandlers.set(channel, listener),
    },
    clipboardApi,
    createClipboardItem,
    shellApi,
    appApi,
    nativeImageApi: nativeImage,
    getMacOsPermissions,
    getMacOsPermissionHandoff,
    getWebClientStatus,
    setWebClientEnabled,
    resetWebClientServe,
    getGatewayTokenSettings,
    setGatewayToken,
    listConnections,
    probeConnection,
    connectToRemote,
    updateConnectionToken,
    renameConnection,
    useConnection,
    previewCommandHandover,
    handOverCommandNode,
    forgetConnection,
    openConnectionWindow,
    browserPreviews: options.browserPreviews === false ? undefined : browserPreviews,
    ...(options.routeBrowserPreviews
      ? {
          browserPreviewRouting: {
            forAttach: async () => browserPreviews,
            forTab: routedPreview,
            forNode: async () => browserPreviews,
            destroy: () => undefined,
          },
        }
      : {}),
    setRendererDebugLogging,
    attentionBadge,
    trustedRendererUrl,
  });

  const invokeFrom = (senderUrl: string, channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing handler: ${channel}`);
    return Promise.resolve().then(() =>
      handler({ sender: { id: 7 }, senderFrame: { url: senderUrl } }, ...args),
    );
  };
  const invoke = (channel: string, ...args: unknown[]) =>
    invokeFrom(trustedRendererUrl, channel, ...args);

  const invokeSyncFrom = (senderUrl: string, channel: string, ...args: unknown[]) => {
    const handler = syncHandlers.get(channel);
    if (!handler) throw new Error(`missing sync handler: ${channel}`);
    const event = {
      senderFrame: { url: senderUrl },
      returnValue: undefined as unknown,
    };
    handler(event, ...args);
    return event.returnValue;
  };
  const invokeSync = (channel: string, ...args: unknown[]) =>
    invokeSyncFrom(trustedRendererUrl, channel, ...args);

  return {
    invoke,
    invokeFrom,
    invokeSync,
    invokeSyncFrom,
    handlers,
    syncHandlers,
    backend,
    window,
    setZoomFactor,
    clipboardApi,
    clipboardImageItem,
    createClipboardItem,
    clipboardImage,
    resizedClipboardImage,
    writtenImage,
    nativeImage,
    appApi,
    shellApi,
    getMacOsPermissions,
    getMacOsPermissionHandoff,
    getWebClientStatus,
    setWebClientEnabled,
    resetWebClientServe,
    getGatewayTokenSettings,
    setGatewayToken,
    listConnections,
    probeConnection,
    connectToRemote,
    updateConnectionToken,
    renameConnection,
    useConnection,
    previewCommandHandover,
    handOverCommandNode,
    forgetConnection,
    openConnectionWindow,
    browserPreviews,
    routedPreview,
    setRendererDebugLogging,
    attentionBadge,
  };
}

describe("main IPC registration", () => {
  test("write-image forwards WebP and preserves omitted options for PNG-only callers", async () => {
    const harness = createHarness();
    const webp =
      "UklGRkAAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAAFZQOCAYAAAAMAEAnQEqAQABAAFAJiWkAANwAP79NmgA";
    await harness.invoke("orkestrator:clipboard:write-image", "data:image/png;base64,def", {
      webpDataUrl: `data:image/webp;base64,${webp}`,
    });
    const entry = harness.createClipboardItem.mock.calls[0]![0];
    const format = Object.keys(entry).find((type) =>
      type.startsWith("electron application/osclipboard"),
    )!;
    expect(format).toBeTruthy();
    expect(Buffer.from(await entry[format]!.arrayBuffer()).toString("base64")).toBe(webp);
    expect(harness.clipboardApi.write).toHaveBeenCalledTimes(1);
    for (const options of [undefined, {}]) {
      await harness.invoke(
        "orkestrator:clipboard:write-image",
        "data:image/png;base64,def",
        options,
      );
      expect(Object.keys(harness.createClipboardItem.mock.calls.at(-1)![0])).toEqual(["image/png"]);
    }
  });

  test("write-image rejects supplied invalid WebP values and malformed options without writing", async () => {
    const harness = createHarness();
    for (const value of [null, 123, {}, [], false, undefined]) {
      await expect(
        harness.invoke("orkestrator:clipboard:write-image", "data:image/png;base64,def", {
          webpDataUrl: value,
        }),
      ).rejects.toThrow("Expected a WebP data URL");
    }
    for (const options of [null, 123, "invalid", [], false]) {
      await expect(
        harness.invoke("orkestrator:clipboard:write-image", "data:image/png;base64,def", options),
      ).rejects.toThrow("Expected clipboard image options");
    }
    expect(harness.nativeImage.createFromDataURL).not.toHaveBeenCalled();
    expect(harness.clipboardApi.write).not.toHaveBeenCalled();
  });

  test("write-html writes one entry with both the HTML and plain-text flavors", async () => {
    const harness = createHarness();
    await harness.invoke("orkestrator:clipboard:write-html", "<table></table>", 'a,"b, c"');
    expect(harness.clipboardApi.write).toHaveBeenCalledTimes(1);
    const entry = harness.createClipboardItem.mock.calls[0]![0];
    expect(Object.keys(entry).sort()).toEqual(["text/html", "text/plain"]);
    expect(await entry["text/html"]!.text()).toBe("<table></table>");
    expect(await entry["text/plain"]!.text()).toBe('a,"b, c"');
  });

  test("write-html rejects non-string payloads and oversized ones without writing", async () => {
    const harness = createHarness();
    for (const [html, text] of [
      [null, "x"],
      ["<b>x</b>", 42],
      [undefined, undefined],
    ]) {
      await expect(harness.invoke("orkestrator:clipboard:write-html", html, text)).rejects.toThrow(
        "Expected clipboard HTML and text",
      );
    }
    await expect(
      harness.invoke(
        "orkestrator:clipboard:write-html",
        "x".repeat(MAX_CLIPBOARD_RICH_TEXT_CHARS),
        "y",
      ),
    ).rejects.toThrow("Clipboard text is too large to copy");
    expect(harness.clipboardApi.write).not.toHaveBeenCalled();
  });

  test("registers backend, clipboard, process, and window handlers", async () => {
    const harness = createHarness();

    await expect(
      harness.invoke("orkestrator:invoke", "get_projects", { projectId: "project-1" }),
    ).resolves.toEqual({
      ok: true,
      args: { projectId: "project-1" },
    });
    expect(harness.backend?.invoke).toHaveBeenCalledWith("get_projects", {
      projectId: "project-1",
    });

    await expect(harness.invoke("orkestrator:clipboard:read-text")).resolves.toBe("copied");
    await harness.invoke("orkestrator:clipboard:write-text", "paste");
    expect(harness.clipboardApi.writeText).toHaveBeenCalledWith("paste");

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toEqual({
      width: 16,
      height: 9,
      dataUrl: "data:image/png;base64,abc",
    });
    expect(harness.clipboardImageItem.getType).toHaveBeenCalledWith("image/png");
    expect(harness.nativeImage.createFromBuffer).toHaveBeenCalledWith(Buffer.from([1, 2, 3]));
    await harness.invoke("orkestrator:clipboard:write-image", "data:image/png;base64,def");
    expect(harness.nativeImage.createFromDataURL).toHaveBeenCalledWith("data:image/png;base64,def");
    expect(harness.clipboardApi.write).toHaveBeenCalledTimes(1);
    const writtenPayload = harness.createClipboardItem.mock.calls[0]![0]["image/png"]!;
    expect(writtenPayload.type).toBe("image/png");
    expect(new Uint8Array(await writtenPayload.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );
    expect(harness.clipboardApi.write.mock.calls[0]![0]).toEqual<unknown[]>([
      harness.createClipboardItem.mock.results[0]!.value,
    ]);

    await harness.invoke("orkestrator:shell:open-external", "https://example.com/docs");
    expect(harness.shellApi.openExternal).toHaveBeenCalledWith("https://example.com/docs");

    await expect(harness.invoke("orkestrator:permissions:macos-status")).resolves.toEqual({
      supported: true,
      missing: [],
    });
    expect(harness.getMacOsPermissions).toHaveBeenCalledTimes(1);
    // The hand-off answers what main already knows and never walks.
    await expect(harness.invoke("orkestrator:permissions:macos-handoff")).resolves.toEqual({
      supported: true,
      missing: [],
    });
    harness.getMacOsPermissionHandoff.mockImplementationOnce(() => null);
    await expect(harness.invoke("orkestrator:permissions:macos-handoff")).resolves.toBeNull();
    expect(harness.getMacOsPermissions).toHaveBeenCalledTimes(1);
    await harness.invoke("orkestrator:permissions:open-macos-settings", "full-disk-access");
    expect(harness.shellApi.openExternal).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    );
    await harness.invoke("orkestrator:permissions:open-macos-settings", "photos");
    expect(harness.shellApi.openExternal).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Photos",
    );
    await harness.invoke("orkestrator:permissions:open-macos-settings", "media-library");
    expect(harness.shellApi.openExternal).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Media",
    );

    await harness.invoke("orkestrator:process:exit", 7);
    expect(harness.appApi.exit).toHaveBeenCalledWith(7);
    await harness.invoke("orkestrator:process:restart");
    expect(harness.appApi.relaunch).toHaveBeenCalledTimes(1);
    expect(harness.appApi.quit).toHaveBeenCalledTimes(1);
    await expect(harness.invoke("orkestrator:window:start-dragging")).resolves.toBeUndefined();
    await expect(harness.invoke("orkestrator:window:set-zoom-factor", 1.5)).resolves.toBe(true);
    expect(harness.setZoomFactor).toHaveBeenCalledWith(1.5);

    await expect(harness.invoke("orkestrator:web-client:get-status")).resolves.toMatchObject({
      enabled: true,
      running: true,
    });
    await expect(
      harness.invoke("orkestrator:web-client:set-enabled", false),
    ).resolves.toMatchObject({
      enabled: false,
      running: false,
    });
    expect(harness.setWebClientEnabled).toHaveBeenCalledWith(false, expect.anything());
    await expect(harness.invoke("orkestrator:web-client:reset-serve")).resolves.toMatchObject({
      running: true,
    });
    expect(harness.resetWebClientServe).toHaveBeenCalledTimes(1);
    await expect(
      harness.invoke("orkestrator:web-client:get-token-settings"),
    ).resolves.toMatchObject({
      token: "test-token-123456",
      editable: true,
    });
    await expect(
      harness.invoke("orkestrator:web-client:set-token", "replacement-token-123456"),
    ).resolves.toMatchObject({
      token: "replacement-token-123456",
    });
    expect(harness.setGatewayToken).toHaveBeenCalledWith(
      "replacement-token-123456",
      expect.anything(),
    );
  });

  test("captures the requesting page for a bug report", async () => {
    const harness = createHarness();
    const handler = harness.handlers.get("orkestrator:bug-report:capture-window")!;
    const capture = (image: { isEmpty(): boolean; toPNG(): Uint8Array } | null) =>
      handler({
        senderFrame: { url: "file:///app/web/index.html" },
        sender: { id: 1, ...(image ? { capturePage: async () => image } : {}) },
      });
    await expect(
      capture({ isEmpty: () => false, toPNG: () => new Uint8Array([0x89, 0x50]) }),
    ).resolves.toBe(Buffer.from([0x89, 0x50]).toString("base64"));
    await expect(capture({ isEmpty: () => true, toPNG: () => new Uint8Array() })).rejects.toThrow(
      "empty",
    );
    await expect(capture(null)).rejects.toThrow("unavailable");
  });

  test("accepts HTTP loopback URLs for the external browser", async () => {
    const harness = createHarness();

    await harness.invoke("orkestrator:shell:open-external", "http://localhost:34121/");

    expect(harness.shellApi.openExternal).toHaveBeenCalledWith("http://localhost:34121/");
  });

  test("validates web client toggle values", async () => {
    const harness = createHarness();

    await expect(harness.invoke("orkestrator:web-client:set-enabled", "yes")).rejects.toThrow(
      "Expected enabled to be a boolean",
    );
    await expect(harness.invoke("orkestrator:web-client:set-token", 42)).rejects.toThrow(
      "Expected token to be a string",
    );
  });

  test("rejects non-web URLs before opening them externally", async () => {
    const harness = createHarness();

    for (const url of ["javascript:alert(1)", "file:///tmp/private", "not a URL", null, 42]) {
      await expect(harness.invoke("orkestrator:shell:open-external", url)).rejects.toThrow(
        "Expected an HTTP(S) browser URL",
      );
    }
    expect(harness.shellApi.openExternal).not.toHaveBeenCalled();
  });

  test("only opens known macOS privacy settings panes", async () => {
    const harness = createHarness();
    const panes = [
      ["full-disk-access", "Privacy_AllFiles"],
      ["files-and-folders", "Privacy_FilesAndFolders"],
      ["photos", "Privacy_Photos"],
      ["media-library", "Privacy_Media"],
    ] as const;

    for (const [pane, anchor] of panes) {
      await harness.invoke("orkestrator:permissions:open-macos-settings", pane);
      expect(harness.shellApi.openExternal).toHaveBeenCalledWith(
        `x-apple.systempreferences:com.apple.preference.security?${anchor}`,
      );
    }
    await expect(
      harness.invoke("orkestrator:permissions:open-macos-settings", "Privacy_Camera"),
    ).rejects.toThrow("Expected a macOS privacy settings pane");
  });

  test("returns the injected macOS permission status unchanged", async () => {
    const harness = createHarness();
    harness.getMacOsPermissions.mockImplementationOnce(async () => ({
      supported: false,
      missing: [],
    }));

    await expect(harness.invoke("orkestrator:permissions:macos-status")).resolves.toEqual({
      supported: false,
      missing: [],
    });
  });

  test("takes a renderer's debug logging preference only from a trusted renderer", async () => {
    const harness = createHarness();
    await expect(harness.invoke("orkestrator:window:set-renderer-debug", true)).resolves.toBe(true);
    expect(harness.setRendererDebugLogging.mock.calls.map((call) => call[1])).toEqual([true]);
    await expect(harness.invoke("orkestrator:window:set-renderer-debug", "1")).rejects.toThrow(
      "Expected renderer debug logging on or off",
    );
    await expect(
      harness.invokeFrom("https://evil.example/", "orkestrator:window:set-renderer-debug", true),
    ).rejects.toThrow("untrusted renderer");
    expect(harness.setRendererDebugLogging).toHaveBeenCalledTimes(1);
  });

  test("takes attention reports and notification claims only from a trusted renderer", async () => {
    const harness = createHarness();
    const report = { environments: ["env-key"], viewing: null };
    await harness.invoke("orkestrator:window:report-attention", report);
    expect(harness.attentionBadge.report.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      report,
    ]);
    await expect(
      harness.invoke("orkestrator:window:claim-notification", "attention-1", "env-key"),
    ).resolves.toBe(false);
    await harness.invoke("orkestrator:window:share-attention-decisions", []);
    for (const channel of ["report-attention", "claim-notification", "share-attention-decisions"])
      await expect(
        harness.invokeFrom("https://evil.example/", `orkestrator:window:${channel}`, report),
      ).rejects.toThrow("untrusted renderer");
    expect(harness.attentionBadge.report).toHaveBeenCalledTimes(1);
    expect(harness.attentionBadge.claim).toHaveBeenCalledTimes(1);
    expect(harness.attentionBadge.share).toHaveBeenCalledTimes(1);
  });

  test("validates zoom factors and reports a missing main window", async () => {
    const harness = createHarness();

    for (const factor of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1.5"]) {
      await expect(harness.invoke("orkestrator:window:set-zoom-factor", factor)).rejects.toThrow(
        "Expected zoom factor",
      );
    }

    const withoutWindow = createHarness({ window: null });
    await expect(withoutWindow.invoke("orkestrator:window:set-zoom-factor", 1.1)).resolves.toBe(
      false,
    );
  });

  test("validates and routes native browser preview operations", async () => {
    const harness = createHarness();
    const bounds = { x: 10, y: 20, width: 640, height: 480 };

    const service = {
      backendInstanceId: "bk_backend_1",
      environmentId: "env-1",
      serviceId: "svc_aaaaaaaa",
      path: "/",
    };
    await harness.invoke("orkestrator:browser-preview:attach", {
      tabId: "browser-1",
      service,
      bounds,
      visible: true,
    });
    await harness.invoke("orkestrator:browser-preview:set-bounds", "browser-1", bounds);
    await harness.invoke("orkestrator:browser-preview:set-visible", "browser-1", false);
    await harness.invoke("orkestrator:browser-preview:go-back", "browser-1");
    await harness.invoke("orkestrator:browser-preview:go-forward", "browser-1");
    await harness.invoke("orkestrator:browser-preview:reload", "browser-1");
    await harness.invoke("orkestrator:browser-preview:open-devtools", "browser-1");
    await harness.invoke("orkestrator:browser-preview:destroy", "browser-1");

    expect(harness.browserPreviews.attach).toHaveBeenCalledWith({
      tabId: "browser-1",
      service,
      bounds,
      visible: true,
    });
    expect(harness.browserPreviews.setBounds).toHaveBeenCalledWith("browser-1", bounds);
    expect(harness.browserPreviews.setVisible).toHaveBeenCalledWith("browser-1", false);
    expect(harness.browserPreviews.goBack).toHaveBeenCalledWith("browser-1");
    expect(harness.browserPreviews.goForward).toHaveBeenCalledWith("browser-1");
    expect(harness.browserPreviews.reload).toHaveBeenCalledWith("browser-1");
    expect(harness.browserPreviews.openDevTools).toHaveBeenCalledWith("browser-1");
    expect(harness.browserPreviews.destroy).toHaveBeenCalledWith("browser-1");
    await expect(
      harness.invoke("orkestrator:browser-preview:attach", { tabId: "", url: 42 }),
    ).rejects.toThrow();
    await expect(
      harness.invoke("orkestrator:browser-preview:set-bounds", "browser-1", { x: 0 }),
    ).rejects.toThrow("finite browser preview bounds");
  });

  test("validates browser preview IPC boundary values", async () => {
    const harness = createHarness();
    const bounds = { x: -1.4, y: 0, width: 0, height: Number.MAX_VALUE };
    const oneCharacterId = "x";
    const maximumId = "x".repeat(256);

    await expect(
      harness.invoke("orkestrator:browser-preview:set-bounds", oneCharacterId, bounds),
    ).resolves.toEqual(expect.objectContaining({ tabId: "browser-1" }));
    expect(harness.browserPreviews.setBounds).toHaveBeenLastCalledWith(oneCharacterId, bounds);
    await expect(harness.invoke("orkestrator:browser-preview:reload", maximumId)).resolves.toEqual(
      expect.objectContaining({ tabId: "browser-1" }),
    );
    expect(harness.browserPreviews.reload).toHaveBeenLastCalledWith(maximumId);

    for (const tabId of ["", "x".repeat(257), null, 42]) {
      await expect(harness.invoke("orkestrator:browser-preview:reload", tabId)).rejects.toThrow(
        "Expected a browser preview tab ID",
      );
    }
    for (const invalidBounds of [
      null,
      [],
      { x: 0 },
      { x: 0, y: 0, width: Infinity, height: 1 },
      {
        x: 0,
        y: Number.NaN,
        width: 1,
        height: 1,
      },
    ]) {
      await expect(
        harness.invoke("orkestrator:browser-preview:set-bounds", "browser-1", invalidBounds),
      ).rejects.toThrow();
    }
    for (const visible of [null, 0, "false"]) {
      await expect(
        harness.invoke("orkestrator:browser-preview:set-visible", "browser-1", visible),
      ).rejects.toThrow("Expected browser preview visibility");
    }
    await expect(harness.invoke("orkestrator:browser-preview:attach", null)).rejects.toThrow(
      "Expected browser preview attachment details",
    );
    await expect(
      harness.invoke("orkestrator:browser-preview:attach", {
        tabId: "browser-1",
        service: {
          backendInstanceId: "bk_backend_1",
          environmentId: "env-1",
          serviceId: "svc_aaaaaaaa",
          path: "/",
        },
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        visible: "true",
      }),
    ).rejects.toThrow("Expected a browser preview service and visibility");
    // Every preview is a service preview: an attach naming only a URL is refused.
    await expect(
      harness.invoke("orkestrator:browser-preview:attach", {
        tabId: "browser-1",
        url: "http://localhost:3000/",
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        visible: true,
      }),
    ).rejects.toThrow("Expected a browser preview service reference");
  });

  test("passes a service attach's navigation basis through and drops a malformed one", async () => {
    const harness = createHarness();
    const bounds = { x: 0, y: 0, width: 640, height: 480 };
    const service = {
      backendInstanceId: "bk_backend_1",
      environmentId: "env-1",
      serviceId: "svc_aaaaaaaa",
      path: "/next",
    };
    await harness.invoke("orkestrator:browser-preview:attach", {
      tabId: "browser-1",
      service,
      navigationBasis: 4,
      bounds,
      visible: true,
    });
    expect(harness.browserPreviews.attach).toHaveBeenLastCalledWith({
      tabId: "browser-1",
      service,
      navigationBasis: 4,
      bounds,
      visible: true,
    });
    for (const navigationBasis of [-1, 1.5, "4", null]) {
      await harness.invoke("orkestrator:browser-preview:attach", {
        tabId: "browser-1",
        service,
        navigationBasis,
        bounds,
        visible: true,
      });
      expect(harness.browserPreviews.attach).toHaveBeenLastCalledWith({
        tabId: "browser-1",
        service,
        bounds,
        visible: true,
      });
    }
  });

  test("routes trusted capture channels and removes the legacy annotation channels", async () => {
    const harness = createHarness();
    for (const legacy of ["annotation-start", "annotation-status", "annotation-cancel"]) {
      expect(harness.handlers.has(`orkestrator:browser-preview:${legacy}`)).toBe(false);
    }
    const ack = {
      captureId: CAPTURE_ID,
      annotationId: "annotation-1",
      backendCaptureId: "capture-b1",
    };
    const pins = {
      tabId: "browser-1",
      pins: [
        { annotationId: "annotation-1", number: 1, target: fixtureTargets.element, route: "/" },
      ],
      focusedAnnotationId: "annotation-1",
      scrollIntoView: true,
    };

    await harness.invoke("orkestrator:browser-preview:capture-start", {
      tabId: "browser-1",
      mode: "text",
      environmentId: "env-1",
      annotationId: "annotation-1",
      extra: "dropped",
    });
    await harness.invoke("orkestrator:browser-preview:capture-status", "browser-1");
    await harness.invoke("orkestrator:browser-preview:capture-cancel", "browser-1");
    await harness.invoke("orkestrator:browser-preview:capture-pending-list");
    await harness.invoke("orkestrator:browser-preview:capture-pending-read", CAPTURE_ID);
    await harness.invoke("orkestrator:browser-preview:capture-pending-replace-image", CAPTURE_ID, {
      imageDataUrl: null,
      manualRegions: 3,
    });
    await harness.invoke("orkestrator:browser-preview:capture-pending-ack", ack);
    await harness.invoke("orkestrator:browser-preview:capture-pending-discard", CAPTURE_ID);
    await harness.invoke("orkestrator:browser-preview:capture-pins-show", pins);
    await harness.invoke("orkestrator:browser-preview:capture-pins-clear", "browser-1");

    const previews = harness.browserPreviews;
    expect(previews.startCapture).toHaveBeenCalledWith({
      tabId: "browser-1",
      mode: "text",
      environmentId: "env-1",
      annotationId: "annotation-1",
    });
    expect(previews.getCaptureStatus).toHaveBeenCalledWith("browser-1");
    expect(previews.cancelCapture).toHaveBeenCalledWith("browser-1");
    expect(previews.listPendingCaptures).toHaveBeenCalledTimes(1);
    expect(previews.readPendingCaptureWire).toHaveBeenCalledWith(CAPTURE_ID);
    expect(previews.replacePendingCaptureImage).toHaveBeenCalledWith(CAPTURE_ID, {
      imageDataUrl: null,
      manualRegions: 3,
    });
    expect(previews.acknowledgePendingCapture).toHaveBeenCalledWith(ack);
    expect(previews.discardPendingCapture).toHaveBeenCalledWith(CAPTURE_ID);
    expect(previews.showPins).toHaveBeenCalledWith(pins);
    expect(previews.clearPins).toHaveBeenCalledWith("browser-1");
  });

  test("rejects malformed trusted capture arguments before reaching the manager", async () => {
    const harness = createHarness();
    const invalid: Array<[string, unknown[], string]> = [
      [
        "capture-start",
        [{ tabId: "browser-1", mode: "comment", environmentId: "env-1" }],
        "capture mode",
      ],
      ["capture-start", [{ tabId: "", mode: "element", environmentId: "env-1" }], "tab ID"],
      [
        "capture-start",
        [{ tabId: "browser-1", mode: "element", environmentId: "" }],
        "environment ID",
      ],
      [
        "capture-start",
        [{ tabId: "browser-1", mode: "element", environmentId: "env\n1" }],
        "environment ID",
      ],
      [
        "capture-start",
        [{ tabId: "browser-1", mode: "element", environmentId: "e", annotationId: "../x" }],
        "annotation ID",
      ],
      ["capture-start", [null], "capture details"],
      ["capture-status", ["x".repeat(257)], "tab ID"],
      ["capture-pending-read", ["../../../etc/passwd"], "pending capture ID"],
      ["capture-pending-read", [42], "pending capture ID"],
      ["capture-pending-discard", ["capture-1"], "pending capture ID"],
      [
        "capture-pending-replace-image",
        [CAPTURE_ID, { imageDataUrl: 42, manualRegions: 0 }],
        "PNG data URL",
      ],
      [
        "capture-pending-replace-image",
        [
          CAPTURE_ID,
          { imageDataUrl: `data:image/png;base64,${"A".repeat(12_000_000)}`, manualRegions: 0 },
        ],
        "PNG data URL",
      ],
      [
        "capture-pending-replace-image",
        [CAPTURE_ID, { imageDataUrl: null, manualRegions: 33 }],
        "redaction region",
      ],
      [
        "capture-pending-replace-image",
        [CAPTURE_ID, { imageDataUrl: null, manualRegions: 1.5 }],
        "redaction region",
      ],
      [
        "capture-pending-ack",
        [{ captureId: CAPTURE_ID, annotationId: "", backendCaptureId: "b" }],
        "annotation and capture IDs",
      ],
      [
        "capture-pending-ack",
        [{ captureId: "nope", annotationId: "a", backendCaptureId: "b" }],
        "pending capture ID",
      ],
      ["capture-pins-show", [{ tabId: "browser-1", pins: "all" }], "at most 50 pins"],
      [
        "capture-pins-show",
        [
          {
            tabId: "browser-1",
            pins: Array.from({ length: 51 }, (_, index) => ({
              annotationId: `a-${index}`,
              number: 1,
              target: fixtureTargets.page,
              route: "/",
            })),
          },
        ],
        "at most 50 pins",
      ],
      [
        "capture-pins-show",
        [
          {
            tabId: "browser-1",
            pins: [{ annotationId: "a", number: 0, target: fixtureTargets.page, route: "/" }],
          },
        ],
        "pin number",
      ],
      [
        "capture-pins-show",
        [
          {
            tabId: "browser-1",
            pins: [
              { annotationId: "a", number: 1, target: fixtureTargets.page, route: "relative" },
            ],
          },
        ],
        "pin route",
      ],
      [
        "capture-pins-show",
        [
          {
            tabId: "browser-1",
            pins: [
              { annotationId: "a", number: 1, target: { kind: "element", label: "x" }, route: "/" },
            ],
          },
        ],
        "pin target",
      ],
      [
        "capture-pins-show",
        [
          {
            tabId: "browser-1",
            pins: [
              { annotationId: "a", number: 1, target: fixtureTargets.page, route: "/" },
              { annotationId: "a", number: 2, target: fixtureTargets.page, route: "/" },
            ],
          },
        ],
        "unique pin annotation IDs",
      ],
    ];
    for (const [channel, args, message] of invalid) {
      await expect(
        harness.invoke(`orkestrator:browser-preview:${channel}`, ...args),
      ).rejects.toThrow(message);
    }
    for (const method of [
      "startCapture",
      "getCaptureStatus",
      "readPendingCaptureWire",
      "discardPendingCapture",
      "replacePendingCaptureImage",
      "acknowledgePendingCapture",
      "showPins",
    ] as const) {
      expect(harness.browserPreviews[method]).not.toHaveBeenCalled();
    }
    await expect(
      harness.invokeFrom(
        "https://evil.example/",
        "orkestrator:browser-preview:capture-pending-list",
      ),
    ).rejects.toThrow("untrusted renderer");
    expect(harness.browserPreviews.listPendingCaptures).not.toHaveBeenCalled();
    await expect(
      harness.invokeFrom(
        "https://evil.example/",
        "orkestrator:browser-preview:capture-pending-read",
        CAPTURE_ID,
      ),
    ).rejects.toThrow("untrusted renderer");
    expect(harness.browserPreviews.readPendingCaptureWire).not.toHaveBeenCalled();
  });

  test("reports unavailable native browser preview controllers", async () => {
    const harness = createHarness({ browserPreviews: false });

    await expect(harness.invoke("orkestrator:browser-preview:reload", "browser-1")).rejects.toThrow(
      "Native browser previews are unavailable",
    );
  });

  test("lists, creates, updates, selects, opens, and forgets server connections", async () => {
    const harness = createHarness();
    await expect(harness.invoke("orkestrator:connections:list")).resolves.toMatchObject({
      activeConnectionId: "local",
    });
    expect(harness.invokeSync("orkestrator:connections:list-sync")).toMatchObject({
      activeConnectionId: "local",
    });
    expect(harness.listConnections).toHaveBeenCalledTimes(2);
    await expect(harness.invoke("orkestrator:connections:probe", "remote-1")).resolves.toBe(true);
    expect(harness.probeConnection).toHaveBeenCalledWith("remote-1", expect.anything());
    await harness.invoke("orkestrator:connections:connect", {
      address: "https://desk.example",
      token: "gateway-token-123456",
    });
    expect(harness.connectToRemote).toHaveBeenCalledWith(
      {
        address: "https://desk.example",
        token: "gateway-token-123456",
      },
      expect.anything(),
    );
    await harness.invoke(
      "orkestrator:connections:update-token",
      "remote-1",
      "replacement-token-123456",
    );
    expect(harness.updateConnectionToken).toHaveBeenCalledWith(
      "remote-1",
      "replacement-token-123456",
      expect.anything(),
    );
    await harness.invoke("orkestrator:connections:rename", "remote-1", "Studio Mac");
    expect(harness.renameConnection).toHaveBeenCalledWith(
      "remote-1",
      "Studio Mac",
      expect.anything(),
    );
    await harness.invoke("orkestrator:connections:rename", "remote-1", null);
    expect(harness.renameConnection).toHaveBeenLastCalledWith("remote-1", null, expect.anything());
    await harness.invoke("orkestrator:connections:connect", {
      address: "https://desk.example",
      token: "gateway-token-123456",
      nickname: "Desk",
    });
    expect(harness.connectToRemote).toHaveBeenLastCalledWith(
      {
        address: "https://desk.example",
        token: "gateway-token-123456",
        nickname: "Desk",
      },
      expect.anything(),
    );
    await harness.invoke("orkestrator:connections:use", "remote-1");
    expect(harness.useConnection).toHaveBeenCalledWith("remote-1", expect.anything());
    await harness.invoke("orkestrator:connections:open-window", "remote-1");
    expect(harness.openConnectionWindow).toHaveBeenCalledWith("remote-1", expect.anything());
    await harness.invoke("orkestrator:connections:open-window", "remote-1", "coordinator-project");
    expect(harness.openConnectionWindow).toHaveBeenLastCalledWith(
      "remote-1",
      expect.anything(),
      "coordinator-project",
    );
    await expect(
      harness.invoke("orkestrator:connections:open-window", "remote-1", {}),
    ).rejects.toThrow("Expected a project ID");
    await harness.invoke("orkestrator:connections:forget", "remote-1");
    expect(harness.forgetConnection).toHaveBeenCalledWith("remote-1", expect.anything());
    await harness.invoke("orkestrator:connections:preview-command-handover", "remote-1");
    expect(harness.previewCommandHandover).toHaveBeenCalledWith("remote-1", expect.anything());
    await harness.invoke("orkestrator:connections:hand-over-command", {
      targetConnectionId: "remote-1",
      nodeIds: ["bk_gram"],
      connectionIds: ["remote-2"],
    });
    expect(harness.handOverCommandNode).toHaveBeenCalledWith(
      {
        targetConnectionId: "remote-1",
        nodeIds: ["bk_gram"],
        connectionIds: ["remote-2"],
        includeSelf: true,
      },
      expect.anything(),
    );
    await expect(
      harness.invoke("orkestrator:connections:hand-over-command", { targetConnectionId: 1 }),
    ).rejects.toThrow("target connection ID");
  });

  test("validates connection IPC input", async () => {
    const harness = createHarness();
    await expect(harness.invoke("orkestrator:connections:connect", null)).rejects.toThrow(
      "connection details",
    );
    await expect(
      harness.invoke("orkestrator:connections:connect", { address: 42, token: "token" }),
    ).rejects.toThrow("address and gateway token");
    await expect(harness.invoke("orkestrator:connections:use", 42)).rejects.toThrow(
      "connection ID",
    );
    await expect(
      harness.invoke("orkestrator:connections:update-token", "remote-1", null),
    ).rejects.toThrow("connection ID and gateway token");
    await expect(
      harness.invoke("orkestrator:connections:connect", {
        address: "https://desk.example",
        token: "gateway-token-123456",
        nickname: 42,
      }),
    ).rejects.toThrow("nickname to be a string");
    await expect(harness.invoke("orkestrator:connections:rename", null, "Desk")).rejects.toThrow(
      "connection ID",
    );
    await expect(harness.invoke("orkestrator:connections:rename", "remote-1", 42)).rejects.toThrow(
      "nickname string or null",
    );
    expect(harness.renameConnection).not.toHaveBeenCalled();
    await expect(harness.invoke("orkestrator:connections:probe", null)).rejects.toThrow(
      "connection ID",
    );
    await expect(harness.invoke("orkestrator:connections:forget", null)).rejects.toThrow(
      "connection ID",
    );
    await expect(harness.invoke("orkestrator:connections:open-window", null)).rejects.toThrow(
      "connection ID",
    );
  });

  test("forwards asynchronous web client status results and failures", async () => {
    const harness = createHarness();
    harness.getWebClientStatus.mockImplementationOnce(
      () =>
        Promise.resolve({
          enabled: false,
          running: false,
          url: null,
          error: null,
        }) as never,
    );
    await expect(harness.invoke("orkestrator:web-client:get-status")).resolves.toMatchObject({
      enabled: false,
    });

    harness.getWebClientStatus.mockImplementationOnce(
      () => Promise.reject(new Error("status unavailable")) as never,
    );
    await expect(harness.invoke("orkestrator:web-client:get-status")).rejects.toThrow(
      "status unavailable",
    );
  });

  test("throws for backend commands before the backend is initialized", async () => {
    const harness = createHarness({ backend: null });

    await expect(harness.invoke("orkestrator:invoke", "get_projects", {})).rejects.toThrow(
      "Backend is not initialized",
    );
  });

  test("validates backend command names and normalizes malformed arguments", async () => {
    const harness = createHarness();

    await expect(harness.invoke("orkestrator:invoke", 42, {})).rejects.toThrow(
      "Expected command to be a string",
    );
    await harness.invoke("orkestrator:invoke", "get_projects", ["invalid"]);
    expect(harness.backend?.invoke).toHaveBeenCalledWith("get_projects", {});
  });

  test("rejects privileged IPC from untrusted and detached renderer frames", async () => {
    const harness = createHarness();

    await expect(
      harness.invokeFrom(
        "https://malicious.example/collect",
        "orkestrator:invoke",
        "get_projects",
        {},
      ),
    ).rejects.toThrow("Blocked IPC request from an untrusted renderer");
    expect(harness.backend?.invoke).not.toHaveBeenCalled();

    const invokeHandler = harness.handlers.get("orkestrator:clipboard:read-text");
    await expect(
      Promise.resolve().then(() => invokeHandler?.({ senderFrame: null })),
    ).rejects.toThrow("Blocked IPC request from an untrusted renderer");
    expect(harness.clipboardApi.readText).not.toHaveBeenCalled();

    expect(
      harness.invokeSyncFrom(
        "https://malicious.example/collect",
        "orkestrator:connections:list-sync",
      ),
    ).toBeNull();
    expect(harness.listConnections).not.toHaveBeenCalled();
  });

  test("always answers the sync connection list, with null when main cannot list", async () => {
    const harness = createHarness();
    harness.listConnections.mockImplementationOnce(() => {
      throw new Error("Unexpected failure");
    });
    expect(harness.invokeSync("orkestrator:connections:list-sync")).toBeNull();
  });

  test("startup polling returns status through invoke and no identity through sendSync", async () => {
    const harness = createHarness();
    for (const startupState of ["starting", "failed"] as const) {
      const reply = { activeConnectionId: "local", connections: [], startupState };
      harness.listConnections.mockReturnValue(reply);
      expect(harness.invokeSync("orkestrator:connections:list-sync")).toBeNull();
      await expect(harness.invoke("orkestrator:connections:list")).resolves.toEqual(reply);
    }
  });

  test("returns null when the clipboard image is empty", async () => {
    const harness = createHarness();
    harness.clipboardImage.isEmpty.mockReturnValueOnce(true);

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toBeNull();
  });

  test("returns null for an unconverted TIFF payload without a PNG or JPEG representation", async () => {
    const harness = createHarness();
    const textItem: ClipboardItemLike = {
      types: ["text/plain", "image/tiff"],
      getType: mock(async () => new Blob(["text"])),
    };
    harness.clipboardApi.read.mockResolvedValueOnce([textItem]);

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toBeNull();
    expect(textItem.getType).not.toHaveBeenCalled();
    expect(harness.nativeImage.createFromBuffer).not.toHaveBeenCalled();
  });

  test("prefers PNG over JPEG and falls back to JPEG", async () => {
    const harness = createHarness();
    const jpegItem: ClipboardItemLike = {
      types: ["image/jpeg"],
      getType: mock(async () => new Blob([new Uint8Array([9])], { type: "image/jpeg" })),
    };
    harness.clipboardApi.read.mockResolvedValueOnce([jpegItem, harness.clipboardImageItem]);
    await harness.invoke("orkestrator:clipboard:read-image");
    expect(harness.clipboardImageItem.getType).toHaveBeenCalledWith("image/png");
    expect(jpegItem.getType).not.toHaveBeenCalled();

    harness.clipboardApi.read.mockResolvedValueOnce([jpegItem]);
    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toMatchObject({
      width: 16,
      height: 9,
    });
    expect(jpegItem.getType).toHaveBeenCalledWith("image/jpeg");
    expect(harness.nativeImage.createFromBuffer).toHaveBeenLastCalledWith(Buffer.from([9]));
  });

  test("refuses clipboard images over the byte bound before copying them", async () => {
    const harness = createHarness();
    const arrayBuffer = mock(async () => new ArrayBuffer(0));
    const oversizedItem: ClipboardItemLike = {
      types: ["image/png"],
      getType: mock(async () => ({ size: MAX_CLIPBOARD_IMAGE_BYTES + 1, arrayBuffer })),
    };
    harness.clipboardApi.read.mockResolvedValueOnce([oversizedItem]);

    await expect(harness.invoke("orkestrator:clipboard:read-image")).rejects.toThrow(
      "Clipboard image is too large to transfer",
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(harness.nativeImage.createFromBuffer).not.toHaveBeenCalled();
  });

  test("propagates clipboard read and write failures to the renderer", async () => {
    const harness = createHarness();
    harness.clipboardApi.readText.mockRejectedValueOnce(new Error("read failed"));
    harness.clipboardApi.writeText.mockRejectedValueOnce(new Error("write failed"));
    harness.clipboardApi.write.mockRejectedValueOnce(new Error("image write failed"));

    await expect(harness.invoke("orkestrator:clipboard:read-text")).rejects.toThrow("read failed");
    await expect(harness.invoke("orkestrator:clipboard:write-text", "x")).rejects.toThrow(
      "write failed",
    );
    await expect(
      harness.invoke("orkestrator:clipboard:write-image", "data:image/png;base64,def"),
    ).rejects.toThrow("image write failed");
  });

  test("resizes large clipboard images before sending them to the renderer", async () => {
    const harness = createHarness();
    harness.clipboardImage.getSize.mockReturnValueOnce({
      width: 6000,
      height: 3000,
    });

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toEqual({
      width: 2000,
      height: 1000,
      dataUrl: "data:image/png;base64,resized",
    });
    expect(harness.clipboardImage.resize).toHaveBeenCalledWith({
      width: 2000,
      quality: "best",
    });
    expect(harness.clipboardImage.toDataURL).not.toHaveBeenCalled();
    expect(harness.resizedClipboardImage.toDataURL).toHaveBeenCalledTimes(1);
  });

  test("resizes portrait clipboard images by height", async () => {
    const harness = createHarness();
    harness.clipboardImage.getSize.mockReturnValueOnce({
      width: 3000,
      height: 6000,
    });
    harness.resizedClipboardImage.getSize.mockReturnValueOnce({
      width: 1000,
      height: 2000,
    });

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toEqual({
      width: 1000,
      height: 2000,
      dataUrl: "data:image/png;base64,resized",
    });
    expect(harness.clipboardImage.resize).toHaveBeenCalledWith({
      height: 2000,
      quality: "best",
    });
    expect(harness.clipboardImage.toDataURL).not.toHaveBeenCalled();
    expect(harness.resizedClipboardImage.toDataURL).toHaveBeenCalledTimes(1);
  });

  test("does not resize clipboard images at the transfer dimension boundary", async () => {
    const harness = createHarness();
    harness.clipboardImage.getSize.mockReturnValue({
      width: 2000,
      height: 2000,
    });

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toEqual({
      width: 2000,
      height: 2000,
      dataUrl: "data:image/png;base64,abc",
    });
    expect(harness.clipboardImage.resize).not.toHaveBeenCalled();
    expect(harness.clipboardImage.toDataURL).toHaveBeenCalledTimes(1);
  });

  test("resizes clipboard images one pixel over the transfer dimension boundary", async () => {
    const harness = createHarness();
    harness.clipboardImage.getSize.mockReturnValueOnce({
      width: 2001,
      height: 2000,
    });
    harness.resizedClipboardImage.getSize.mockReturnValueOnce({
      width: 2000,
      height: 1999,
    });

    await expect(harness.invoke("orkestrator:clipboard:read-image")).resolves.toEqual({
      width: 2000,
      height: 1999,
      dataUrl: "data:image/png;base64,resized",
    });
    expect(harness.clipboardImage.resize).toHaveBeenCalledWith({
      width: 2000,
      quality: "best",
    });
    expect(harness.clipboardImage.toDataURL).not.toHaveBeenCalled();
    expect(harness.resizedClipboardImage.toDataURL).toHaveBeenCalledTimes(1);
  });

  test("uses safe defaults for malformed utility input", async () => {
    const harness = createHarness({ window: null });

    await harness.invoke("orkestrator:clipboard:write-text", 42);
    expect(harness.clipboardApi.writeText).toHaveBeenCalledWith("");
    harness.writtenImage.isEmpty.mockReturnValueOnce(true);
    await expect(harness.invoke("orkestrator:clipboard:write-image", null)).rejects.toThrow(
      "Expected an image data URL",
    );
    expect(harness.nativeImage.createFromDataURL).toHaveBeenCalledWith("");
    expect(harness.clipboardApi.write).not.toHaveBeenCalled();

    await harness.invoke("orkestrator:process:exit", "invalid");
    expect(harness.appApi.exit).toHaveBeenCalledWith(0);
  });
});

test.each(["destroyed", "did-navigate", "explicit"])(
  "draft IPC routes writes and releases cursors on %s",
  async (eventName) => {
    const backend = {
      invoke: mock(async (_command: string, _args: Record<string, unknown>) => ({ revision: 7 })),
    };
    const harness = createHarness({ backend });
    const listeners = new Map<string, () => void>();
    const sender = {
      id: 42,
      on: (name: string, cb: () => void) => listeners.set(name, cb),
      once: (name: string, cb: () => void) => listeners.set(name, cb),
    };
    const event = { senderFrame: { url: "file:///app/web/index.html" }, sender };
    const handler = harness.handlers.get("orkestrator:invoke")!;
    const args = {
      command: "save_file_draft",
      clientId: "editor",
      draftKey: "file",
      expectedRevision: 0,
    };
    await handler(event, "desktop_file_draft_write", args);
    await handler(event, "desktop_file_draft_write", args);
    expect(backend.invoke.mock.calls.map((call) => call[1].expectedRevision)).toEqual([0, 7]);
    if (eventName === "explicit")
      await handler(event, "desktop_file_draft_release", { clientId: "editor" });
    else listeners.get(eventName)!();
    await handler(event, "desktop_file_draft_write", args);
    expect(backend.invoke.mock.calls.map((call) => call[1].expectedRevision)).toEqual([0, 7, 0]);
    expect(backend.invoke.mock.calls.every((call) => call[0] === "save_file_draft")).toBe(true);
  },
);

test("trusted debug IPC resolves webContents, rebuilds menu, and prefers the focused renderer", async () => {
  let template: MenuItemConstructorOptions[] = [];
  const menuChanged = mock(() => {
    template = createApplicationMenuTemplate({
      platform: "linux",
      productName: "Orkestrator AI",
      windows: [],
      newWindow: () => {},
      closeTab: () => {},
      selectWindow: () => {},
      zoom: () => {},
      showKeyboardShortcuts: () => {},
      openSettings: () => {},
      openExternal: () => {},
      openDeveloperTools: tools.anyEnabled()
        ? () => {
            tools.open([focused, shell]);
          }
        : undefined,
    });
  });
  const tools = new RendererDebugTools(menuChanged);
  const makeRenderer = (id: number): DebugRenderer => ({
    id,
    isDestroyed: () => false,
    openDevTools: mock(() => {}),
    once: () => {},
  });
  const focused = makeRenderer(7);
  const shell = makeRenderer(3);
  const lookup = mock((id: number) => (id === 7 ? focused : undefined));
  const harness = createHarness({ debugTools: tools, lookupRenderer: lookup });
  await harness.invoke("orkestrator:window:set-renderer-debug", true);
  expect(lookup).toHaveBeenCalledWith(7);
  expect(menuChanged).toHaveBeenCalledTimes(1);
  tools.report(shell, true);
  const helpItems = template.find((item) => item.label === "Help")!
    .submenu as MenuItemConstructorOptions[];
  const openTools = helpItems.find((item) => item.label === "Open Developer Tools")!;
  expect(openTools).toBeDefined();
  (openTools.click as () => void)();
  expect(focused.openDevTools).toHaveBeenCalledTimes(1);
  expect(shell.openDevTools).not.toHaveBeenCalled();
  await harness.invoke("orkestrator:window:set-renderer-debug", false);
  (openTools.click as () => void)();
  expect(shell.openDevTools).toHaveBeenCalledTimes(1);
  tools.report(shell, false);
  expect(menuChanged).toHaveBeenCalledTimes(2);
  expect(tools.anyEnabled()).toBe(false);
  const disabledHelp = template.find((item) => item.label === "Help")!
    .submenu as MenuItemConstructorOptions[];
  expect(disabledHelp.some((item) => item.label === "Open Developer Tools")).toBe(false);
});

test("trace IPC routes the authorized tab, bounds text, and rejects untrusted senders", async () => {
  const h = createHarness({ routeBrowserPreviews: true });
  const tab = "browser-1";
  await h.invoke("orkestrator:browser-preview:trace-start", tab, "x".repeat(500));
  await h.invoke("orkestrator:browser-preview:trace-status", tab);
  await h.invoke("orkestrator:browser-preview:trace-mark", tab, "y".repeat(3000));
  await h.invoke("orkestrator:browser-preview:trace-stop", tab, true);
  expect(h.routedPreview).toHaveBeenCalledTimes(4);
  expect(h.browserPreviews.startTrace).toHaveBeenCalledWith(tab, "x".repeat(120));
  expect(h.browserPreviews.traceStatus).toHaveBeenCalledWith(tab);
  expect(h.browserPreviews.markTrace).toHaveBeenCalledWith(tab, "y".repeat(2000));
  expect(h.browserPreviews.stopTrace).toHaveBeenCalledWith(tab, true);
  for (const action of ["start", "status", "mark", "stop"])
    await expect(
      h.invokeFrom("https://untrusted.example", `orkestrator:browser-preview:trace-${action}`, tab),
    ).rejects.toThrow("untrusted renderer");
  expect(h.routedPreview).toHaveBeenCalledTimes(4);
});

test("only projected open timings reach the desktop logger", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const { invoke } = createHarness();
  const logs = captureLogs();
  try {
    const openId = crypto.randomUUID();
    await invoke("orkestrator:window:open-timing", {
      openId,
      route: "direct",
      tabs: [{ platform: "codex", source: "seed", prompt: "private-body" }],
      durationMs: 812,
      origin: "private-host",
    });
    await invoke("orkestrator:window:open-timing", { openId: "private-credential", tabs: [] });
    expect(logs.records().filter((r) => r.event === "open.complete")).toHaveLength(1);
    expect(logs.records().at(-1)?.fields).toMatchObject({
      openId,
      durationMs: 812,
      route: "direct",
    });
    expect(logs.lines.join("")).not.toContain("private-");
  } finally {
    logs.restore();
  }
});
