import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, mock, test } from "bun:test";
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions } from "electron";
import { PRODUCT_NAME } from "../../backend/src/core/constants";
import {
  createMainWindow,
  isTrustedRendererUrl,
  loadMainWindowRenderer,
  MAIN_WINDOW_BACKGROUND_COLOR,
} from "../electron/window";
import {
  applyDesktopTitleBarInset,
  DARWIN_TITLE_BAR_INSET,
  DEFAULT_TITLE_BAR_INSET,
  desktopTitleBarInset,
  desktopTitleBarStyle,
} from "../electron/title-bar-inset";

function createHarness() {
  const permissionPolicyAtLoad: boolean[] = [];
  const windows: FakeBrowserWindow[] = [];
  const webContentsListeners = new Map<string, (event: any) => void>();
  const listenersAtLoad: string[][] = [];
  const menu = {
    buildFromTemplate: mock((template: MenuItemConstructorOptions[]) => ({
      template,
      popup: mock(() => undefined),
    })),
  };
  const writeClipboardText = mock((_text: string) => undefined);

  class FakeBrowserWindow {
    isDestroyed(): boolean {
      return false;
    }

    readonly webContents = {
      mainFrame: {},
      session: {
        webRequest: { onBeforeRequest: mock(() => undefined) },
        setPermissionCheckHandler: mock((_handler: unknown) => undefined),
        setPermissionRequestHandler: mock((_handler: unknown) => undefined),
      },
      on: mock((event: string, listener: (event: any) => void) => {
        webContentsListeners.set(event, listener);
      }),
      setWindowOpenHandler: mock((_handler: () => { action: "deny" }) => undefined),
      setWebRTCIPHandlingPolicy: mock((_policy: string) => undefined),
      openDevTools: mock(() => undefined),
    };
    readonly loadFile = mock(async (_filePath: string) => {
      listenersAtLoad.push(Array.from(webContentsListeners.keys()));
      permissionPolicyAtLoad.push(
        this.webContents.session.webRequest.onBeforeRequest.mock.calls.length === 1 &&
          this.webContents.session.setPermissionRequestHandler.mock.calls.length === 1 &&
          this.webContents.session.setPermissionCheckHandler.mock.calls.length === 1,
      );
    });
    readonly loadURL = mock(async (_url: string) => {
      listenersAtLoad.push(Array.from(webContentsListeners.keys()));
    });

    constructor(readonly options: BrowserWindowConstructorOptions) {
      windows.push(this);
    }
  }

  return {
    FakeBrowserWindow,
    firstWindow(): FakeBrowserWindow {
      const window = windows[0];
      if (!window) throw new Error("createMainWindow did not construct a BrowserWindow");
      return window;
    },
    listenersAtLoad,
    permissionPolicyAtLoad,
    menu,
    writeClipboardText,
    webContentsListeners,
    windows,
  };
}

describe("createMainWindow", () => {
  test("matches only the configured renderer location", () => {
    const trustedFileUrl = "file:///app/web/index.html";

    expect(isTrustedRendererUrl(`${trustedFileUrl}#settings`, trustedFileUrl)).toBe(true);
    expect(isTrustedRendererUrl("file://remote-host/app/web/index.html", trustedFileUrl)).toBe(
      false,
    );
    expect(isTrustedRendererUrl("not a URL", trustedFileUrl)).toBe(false);
    // The subframe guard must let the design frame document load beside the renderer.
    expect(isTrustedRendererUrl("file:///app/web/design-frame.html", trustedFileUrl)).toBe(false);
    expect(isTrustedRendererUrl("http://127.0.0.1:5173/settings", "http://127.0.0.1:5173")).toBe(
      true,
    );
    expect(isTrustedRendererUrl("http://127.0.0.1:5174/settings", "http://127.0.0.1:5173")).toBe(
      false,
    );
  });

  test("creates the production BrowserWindow, installs context menu support, and loads the renderer file", async () => {
    const harness = createHarness();

    const window = await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
    });

    expect(window).toBe<unknown>(harness.windows[0]);
    expect(harness.windows).toHaveLength(1);
    expect(harness.firstWindow().options).toMatchObject({
      title: PRODUCT_NAME,
      width: 1400,
      height: 900,
      minWidth: 800,
      minHeight: 600,
      backgroundColor: MAIN_WINDOW_BACKGROUND_COLOR,
      webPreferences: {
        preload: path.join("/app/apps/desktop/dist/electron", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    expect(harness.permissionPolicyAtLoad).toEqual([true]);
    // Interactive artifacts run in this window's frames; CSP does not cover WebRTC.
    expect(harness.firstWindow().webContents.setWebRTCIPHandlingPolicy.mock.calls).toEqual([
      ["disable_non_proxied_udp"],
    ]);
    expect(harness.firstWindow().webContents.on.mock.calls[0]?.[0]).toBe("context-menu");
    expect(harness.firstWindow().loadFile).toHaveBeenCalledWith(
      path.join("/app", "dist", "index.html"),
    );
    expect(harness.firstWindow().loadURL).not.toHaveBeenCalled();
    expect(harness.firstWindow().webContents.openDevTools).not.toHaveBeenCalled();
    expect(harness.listenersAtLoad[0]).toEqual(
      expect.arrayContaining([
        "preload-error",
        "did-fail-load",
        "render-process-gone",
        "console-message",
      ]),
    );
  });

  test("paints the app's own background colour before the first document does", () => {
    // UI-performance item 1003 (LA-3): the colour the renderer paints, so the
    // window shows no white frame between creation and the document's paint.
    const css = readFileSync(path.join(import.meta.dir, "../../web/src/index.css"), "utf8");
    const background = /--color-background:\s*(#[0-9a-f]{6})\s*;/i.exec(css)?.[1];
    expect(background).toBeDefined();
    expect(MAIN_WINDOW_BACKGROUND_COLOR.toLowerCase()).toBe(background!.toLowerCase());
  });

  test("uses hiddenInset and a traffic-light gutter only on darwin", async () => {
    expect(desktopTitleBarStyle("darwin")).toBe("hiddenInset");
    expect(desktopTitleBarStyle("linux")).toBe("default");
    expect(desktopTitleBarInset("darwin")).toBe(DARWIN_TITLE_BAR_INSET);
    expect(desktopTitleBarInset("linux")).toBe(DEFAULT_TITLE_BAR_INSET);

    const styles = new Map<string, string>();
    applyDesktopTitleBarInset(
      { style: { setProperty: (name, value) => styles.set(name, value) } },
      "linux",
    );
    expect(styles.get("--desktop-title-bar-inset")).toBe(DEFAULT_TITLE_BAR_INSET);
    applyDesktopTitleBarInset(
      { style: { setProperty: (name, value) => styles.set(name, value) } },
      "darwin",
    );
    expect(styles.get("--desktop-title-bar-inset")).toBe(DARWIN_TITLE_BAR_INSET);

    const darwin = createHarness();
    await createMainWindow({
      BrowserWindowCtor: darwin.FakeBrowserWindow as never,
      menu: darwin.menu,
      writeClipboardText: darwin.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
      platform: "darwin",
    });
    expect(darwin.firstWindow().options.titleBarStyle).toBe("hiddenInset");

    const linux = createHarness();
    await createMainWindow({
      BrowserWindowCtor: linux.FakeBrowserWindow as never,
      menu: linux.menu,
      writeClipboardText: linux.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
      platform: "linux",
    });
    expect(linux.firstWindow().options.titleBarStyle).toBe("default");
  });

  test("loads the configured dev server and opens devtools in development", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
    });

    expect(harness.firstWindow().loadURL).toHaveBeenCalledWith("http://127.0.0.1:5173");
    expect(harness.firstWindow().webContents.openDevTools).toHaveBeenCalledWith({ mode: "detach" });
    expect(harness.firstWindow().loadFile).not.toHaveBeenCalled();
  });

  test("leaves DevTools closed when told to, since it is a window of its own", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
      openDevTools: false,
    });

    expect(harness.firstWindow().loadURL).toHaveBeenCalledWith("http://127.0.0.1:5173");
    expect(harness.firstWindow().webContents.openDevTools).not.toHaveBeenCalled();
  });

  test("uses the default dev server URL when none is configured", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
    });

    expect(harness.firstWindow().loadURL).toHaveBeenCalledWith("http://127.0.0.1:1420");
  });

  test("tags only the startup window's first load, then loads the plain renderer", async () => {
    const query = { "orkestrator-startup": "pending" };
    const dev = createHarness();
    const devWindow = await createMainWindow({
      BrowserWindowCtor: dev.FakeBrowserWindow as never,
      menu: dev.menu,
      writeClipboardText: dev.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
      query,
    });
    expect(dev.firstWindow().loadURL).toHaveBeenCalledWith(
      "http://127.0.0.1:5173/?orkestrator-startup=pending",
    );
    await loadMainWindowRenderer(devWindow, {
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
    });
    expect(dev.firstWindow().loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:5173");

    const packaged = createHarness();
    const packagedWindow = await createMainWindow({
      BrowserWindowCtor: packaged.FakeBrowserWindow as never,
      menu: packaged.menu,
      writeClipboardText: packaged.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
      rendererRoot: "/resources/web",
      query,
    });
    expect(packaged.firstWindow().loadFile).toHaveBeenCalledWith(
      path.join("/resources/web", "index.html"),
      { query },
    );
    await loadMainWindowRenderer(packagedWindow, {
      isDev: false,
      appPath: "/app",
      rendererRoot: "/resources/web",
    });
    expect(packaged.firstWindow().loadFile).toHaveBeenLastCalledWith(
      path.join("/resources/web", "index.html"),
    );
  });

  test("passes the Coordinator launch destination to either renderer source", async () => {
    const hash = "coordinatorProject=project-1";
    const window = { loadURL: mock(async () => {}), loadFile: mock(async () => {}) };
    await loadMainWindowRenderer(
      window,
      {
        isDev: true,
        appPath: "/app",
        devServerUrl: "http://127.0.0.1:5173",
      },
      undefined,
      hash,
    );
    await loadMainWindowRenderer(
      window,
      {
        isDev: false,
        appPath: "/app",
        rendererRoot: "/resources/web",
      },
      undefined,
      hash,
    );

    expect(window.loadURL).toHaveBeenCalledWith("http://127.0.0.1:5173/#" + hash);
    expect(window.loadFile).toHaveBeenCalledWith(path.join("/resources/web", "index.html"), {
      hash,
    });
  });

  test("registers a partitioned window before loading its renderer", async () => {
    const harness = createHarness();
    const beforeLoad = mock((window: (typeof harness.windows)[number]) => {
      expect(window.loadFile).not.toHaveBeenCalled();
      expect(window.loadURL).not.toHaveBeenCalled();
    });

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
      partition: "orkestrator-renderer-window-1",
      beforeLoad: beforeLoad as never,
    });

    expect(harness.firstWindow().options.webPreferences).toMatchObject({
      partition: "orkestrator-renderer-window-1",
    });
    expect(beforeLoad).toHaveBeenCalledWith(harness.windows[0]);
    expect(harness.firstWindow().loadFile).toHaveBeenCalledTimes(1);
  });

  test("blocks untrusted navigation and renderer-created windows", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
    });

    const onWillNavigate = harness.webContentsListeners.get("will-navigate");
    expect(onWillNavigate).toBeTruthy();

    const trustedNavigation = {
      url: pathToFileURL(path.join("/app", "dist", "index.html")).href,
      preventDefault: mock(() => undefined),
    };
    onWillNavigate?.(trustedNavigation);
    expect(trustedNavigation.preventDefault).not.toHaveBeenCalled();

    const untrustedNavigation = {
      url: "https://malicious.example/collect",
      preventDefault: mock(() => undefined),
    };
    onWillNavigate?.(untrustedNavigation);
    expect(untrustedNavigation.preventDefault).toHaveBeenCalledTimes(1);

    const openHandler = harness.firstWindow().webContents.setWindowOpenHandler.mock.calls[0]?.[0];
    expect(openHandler?.()).toEqual({ action: "deny" });
  });

  test("loads the renderer from an explicit rendererRoot and trusts only that location", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
      rendererRoot: "/custom/renderer",
    });

    const customIndexUrl = pathToFileURL(path.join("/custom/renderer", "index.html")).href;
    expect(harness.firstWindow().loadFile).toHaveBeenCalledWith(
      path.join("/custom/renderer", "index.html"),
    );

    const onWillNavigate = harness.webContentsListeners.get("will-navigate");
    const trustedNavigation = { url: customIndexUrl, preventDefault: mock(() => undefined) };
    onWillNavigate?.(trustedNavigation);
    expect(trustedNavigation.preventDefault).not.toHaveBeenCalled();

    const defaultLocationNavigation = {
      url: pathToFileURL(path.join("/app", "dist", "index.html")).href,
      preventDefault: mock(() => undefined),
    };
    onWillNavigate?.(defaultLocationNavigation);
    expect(defaultLocationNavigation.preventDefault).toHaveBeenCalledTimes(1);
  });

  test("keeps preview subframes away from the packaged renderer in production", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: false,
      appPath: "/app",
    });

    for (const eventName of ["will-frame-navigate", "will-redirect"]) {
      const listener = harness.webContentsListeners.get(eventName);
      expect(listener).toBeTruthy();

      const rendererFileNavigation = {
        url: pathToFileURL(path.join("/app", "dist", "index.html")).href,
        isMainFrame: false,
        preventDefault: mock(() => undefined),
      };
      listener?.(rendererFileNavigation);
      expect(rendererFileNavigation.preventDefault).toHaveBeenCalledTimes(1);

      const malformedNavigation = {
        url: "not a URL",
        isMainFrame: false,
        preventDefault: mock(() => undefined),
      };
      expect(() => listener?.(malformedNavigation)).not.toThrow();
      expect(malformedNavigation.preventDefault).not.toHaveBeenCalled();
    }
  });

  test("keeps preview subframes away from the privileged renderer origin", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
    });

    for (const eventName of ["will-frame-navigate", "will-redirect"]) {
      const listener = harness.webContentsListeners.get(eventName);
      expect(listener).toBeTruthy();

      const previewNavigation = {
        url: "http://localhost:3000/dashboard",
        isMainFrame: false,
        preventDefault: mock(() => undefined),
      };
      listener?.(previewNavigation);
      expect(previewNavigation.preventDefault).not.toHaveBeenCalled();

      const rendererNavigation = {
        url: "http://127.0.0.1:5173/settings",
        isMainFrame: false,
        preventDefault: mock(() => undefined),
      };
      listener?.(rendererNavigation);
      expect(rendererNavigation.preventDefault).toHaveBeenCalledTimes(1);

      const rendererMainFrameNavigation = {
        url: "http://127.0.0.1:5173/settings",
        isMainFrame: true,
        preventDefault: mock(() => undefined),
      };
      listener?.(rendererMainFrameNavigation);
      expect(rendererMainFrameNavigation.preventDefault).not.toHaveBeenCalled();
    }
  });

  test("allows only the configured development origin", async () => {
    const harness = createHarness();

    await createMainWindow({
      BrowserWindowCtor: harness.FakeBrowserWindow as never,
      menu: harness.menu,
      writeClipboardText: harness.writeClipboardText,
      dirname: "/app/apps/desktop/dist/electron",
      isDev: true,
      appPath: "/app",
      devServerUrl: "http://127.0.0.1:5173",
    });

    const onWillNavigate = harness.webContentsListeners.get("will-navigate");
    const sameOriginNavigation = {
      url: "http://127.0.0.1:5173/settings",
      preventDefault: mock(() => undefined),
    };
    onWillNavigate?.(sameOriginNavigation);
    expect(sameOriginNavigation.preventDefault).not.toHaveBeenCalled();

    const differentOriginNavigation = {
      url: "http://127.0.0.1:5174/",
      preventDefault: mock(() => undefined),
    };
    onWillNavigate?.(differentOriginNavigation);
    expect(differentOriginNavigation.preventDefault).toHaveBeenCalledTimes(1);
  });
});
