import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PRODUCT_NAME } from "./app-constants.js";
import { installDefaultContextMenu } from "./context-menu.js";
import { resolveRendererIndexPath } from "./paths.js";
import { desktopTitleBarStyle } from "./title-bar-inset.js";
import { installRendererDiagnostics } from "./renderer-diagnostics.js";
import { installRendererPermissionPolicy } from "./renderer-permissions.js";
import { installRendererRecovery } from "./renderer-recovery.js";
import { loadStartupDocument } from "./startup-window.js";
import { isTrustedRendererUrl } from "./trusted-renderer-url.js";

export { isTrustedRendererUrl };

/**
 * The app's background (`--color-background` in `apps/web/src/index.css`), so
 * the window paints it before the first document does rather than Electron's
 * default white. The splash windows set theirs the same way
 * (`toolchain-bootstrap-window.ts`).
 */
export const MAIN_WINDOW_BACKGROUND_COLOR = "#0e1014";

type BrowserWindowConstructor = new (options: BrowserWindowConstructorOptions) => BrowserWindow;
type ContextMenuMenu = Parameters<typeof installDefaultContextMenu>[1];

export type CreateMainWindowOptions = {
  BrowserWindowCtor: BrowserWindowConstructor;
  menu: ContextMenuMenu;
  writeClipboardText: (text: string) => void;
  dirname: string;
  isDev: boolean;
  appPath: string;
  rendererRoot?: string;
  devServerUrl?: string;
  title?: string;
  partition?: string;
  beforeLoad?: (window: BrowserWindow) => void | Promise<void>;
  platform?: NodeJS.Platform;
  /**
   * Development only. Off for an agent-test profile (`opensDevToolsForRuntime`):
   * detached DevTools is a window of its own, which opens on the desktop, and
   * its commands can crash a page a test is loading.
   */
  openDevTools?: boolean;
  /**
   * Query parameters for this first load only. The startup window loads
   * before its connection is ready with a tag main recognises
   * (`startup-connection-gate.ts`), then {@link loadMainWindowRenderer}
   * loads the renderer again without it.
   */
  query?: Record<string, string>;
  /** An explicit workspace destination for the renderer to consume on startup. */
  hash?: string;
};

/** Where a main window's renderer is loaded from. */
export type MainWindowRendererSource = Pick<
  CreateMainWindowOptions,
  "isDev" | "appPath" | "rendererRoot" | "devServerUrl"
>;

function rendererSource(options: MainWindowRendererSource): {
  rendererIndexPath: string;
  trustedRendererUrl: string;
} {
  const rendererIndexPath = options.rendererRoot
    ? path.join(options.rendererRoot, "index.html")
    : resolveRendererIndexPath(options.appPath);
  const trustedRendererUrl = options.isDev
    ? (options.devServerUrl ?? "http://127.0.0.1:1420")
    : pathToFileURL(rendererIndexPath).href;
  return { rendererIndexPath, trustedRendererUrl };
}

/**
 * Load the renderer into a main window: its first load, or a fresh document
 * once the startup window's connection is ready. Settles when the document
 * has loaded.
 */
export async function loadMainWindowRenderer(
  window: Pick<BrowserWindow, "loadURL" | "loadFile">,
  options: MainWindowRendererSource,
  query?: Record<string, string>,
  hash?: string,
): Promise<void> {
  const { rendererIndexPath, trustedRendererUrl } = rendererSource(options);
  const entries = Object.entries(query ?? {});
  if (options.isDev) {
    if (entries.length === 0 && !hash) {
      await window.loadURL(trustedRendererUrl);
      return;
    }
    const url = new URL(trustedRendererUrl);
    for (const [name, value] of entries) url.searchParams.set(name, value);
    if (hash) url.hash = hash;
    await window.loadURL(url.href);
  } else if (entries.length === 0 && !hash) {
    await window.loadFile(rendererIndexPath);
  } else {
    await window.loadFile(rendererIndexPath, {
      ...(query ? { query } : {}),
      ...(hash ? { hash } : {}),
    });
  }
}

/**
 * Interactive artifacts run in frames of the renderer. Each page's own response
 * carries the network block that covers WebRTC (`Connection-Allowlist`, see the
 * backend's `content-network-block.ts`). This is a second layer that does not
 * depend on it: the app itself uses no WebRTC, so UDP that bypasses a proxy is
 * off for the whole window (a relay over TCP is not), as it is for the artifact host view
 * (`artifact-host-session.ts`). Browser tabs are separate views and keep theirs.
 */
export function restrictRendererWebRtc(webContents: {
  setWebRTCIPHandlingPolicy(policy: "disable_non_proxied_udp"): void;
}): void {
  webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
}

type GuardedWebContents = {
  on(
    event: "will-navigate" | "will-frame-navigate" | "will-redirect",
    listener: (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void,
  ): unknown;
};

export function trustedRendererUrlFor(options: {
  isDev: boolean;
  devServerUrl?: string;
  rendererIndexPath: string;
}): string {
  return options.isDev
    ? (options.devServerUrl ?? "http://127.0.0.1:1420")
    : pathToFileURL(options.rendererIndexPath).href;
}

/**
 * The renderer only ever navigates within itself, and no subframe may load
 * the renderer. Shared by main windows and backend-scoped panel views.
 */
export function installRendererNavigationGuards(
  webContents: GuardedWebContents,
  trustedRendererUrl: string,
): void {
  webContents.on("will-navigate", (event) => {
    if (!isTrustedRendererUrl(event.url, trustedRendererUrl)) {
      event.preventDefault();
    }
  });
  const preventPreviewNavigationToRenderer = (event: {
    url: string;
    isMainFrame: boolean;
    preventDefault(): void;
  }) => {
    // Direct browser previews preserve their loopback origin so development
    // apps behave like they do in a standalone browser. Never let a subframe
    // navigate onto the renderer itself, where it would become same-origin
    // with the parent and gain access to the app's privileged bridge.
    if (!event.isMainFrame && isTrustedRendererUrl(event.url, trustedRendererUrl)) {
      event.preventDefault();
    }
  };
  webContents.on("will-frame-navigate", preventPreviewNavigationToRenderer);
  webContents.on("will-redirect", preventPreviewNavigationToRenderer);
}

export async function createMainWindow(options: CreateMainWindowOptions): Promise<BrowserWindow> {
  const { trustedRendererUrl } = rendererSource(options);
  const mainWindow = new options.BrowserWindowCtor({
    title: options.title ?? PRODUCT_NAME,
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    titleBarStyle: desktopTitleBarStyle(options.platform ?? process.platform),
    backgroundColor: MAIN_WINDOW_BACKGROUND_COLOR,
    webPreferences: {
      preload: path.join(options.dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandboxed Chromium evaluates preloads as CommonJS and lets them require
      // only "electron", which is what `bundleElectron` emits for them.
      sandbox: true,
      ...(options.partition ? { partition: options.partition } : {}),
    },
  });

  installDefaultContextMenu(mainWindow, options.menu, options.writeClipboardText);
  installRendererDiagnostics(mainWindow.webContents);
  installRendererRecovery(mainWindow.webContents);
  installRendererNavigationGuards(mainWindow.webContents, trustedRendererUrl);
  installRendererPermissionPolicy(mainWindow.webContents.session, trustedRendererUrl);
  restrictRendererWebRtc(mainWindow.webContents);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  await options.beforeLoad?.(mainWindow);

  if (options.query) {
    await loadStartupDocument(mainWindow, (window) =>
      loadMainWindowRenderer(window, options, options.query),
    );
  } else {
    await loadMainWindowRenderer(mainWindow, options, undefined, options.hash);
  }
  if (!mainWindow.isDestroyed() && options.isDev && options.openDevTools !== false) {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  return mainWindow;
}
