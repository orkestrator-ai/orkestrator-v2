import { expect, test } from "./electron-fixtures";
import { recordProcessOutput, recordTestNote } from "./electron-diagnostics";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {} from "../fixtures/application-menu-electron";
import { withCleanup } from "../process-cleanup";
import { closeElectronWithin } from "./design-electron-cleanup";
import {
  HEADLESS_ELECTRON_SWITCHES,
  headlessElectronRequested,
  withoutDisplay,
} from "./electron-launch-switches";
import {
  nativeMenuAlt,
  nativeMenuFocus,
  nativeMenuKeys,
  nativeMenuScreenshot,
  nativeMenuWindows,
} from "./native-menu-input";
import { electronSpecEnvironment } from "./electron-spec-environment";

/**
 * Runs on macOS too, where the first test skips: there Help comes from the
 * `help` role, holding only Release Notes until a renderer turns debug
 * logging on.
 * The whole-app path through Settings is log-controls-packaged-electron.spec.ts.
 */
test("Help offers Open Developer Tools only while a renderer has debug logging on", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "orkestrator-menu-"));
  let app: ElectronApplication | undefined;
  await withCleanup(async () => {
    const fixture = path.join(directory, "main.cjs");
    execFileSync(
      "bun",
      [
        "build",
        "e2e/fixtures/application-menu-electron.ts",
        "--target=node",
        "--format=cjs",
        "--external=electron",
        `--outfile=${fixture}`,
      ],
      { timeout: 30_000 },
    );
    const headless = headlessElectronRequested();
    const inherited = headless ? withoutDisplay(process.env) : process.env;
    app = await electron.launch({
      // A watchdog on launch, not a startup budget: a loaded host can take longer than 30 s.
      timeout: 60_000,
      executablePath: createRequire(import.meta.url)("electron") as string,
      args: [
        "--no-sandbox",
        ...(headless ? HEADLESS_ELECTRON_SWITCHES : []),
        "--lang=en-US",
        `--user-data-dir=${path.join(directory, "profile")}`,
        fixture,
      ],
      env: electronSpecEnvironment(inherited, { ELECTRON_RUN_AS_NODE: undefined }),
    });
    // Keep the exit code and signal even if DevTools teardown loses the
    // Playwright handle (flake 9929).
    recordProcessOutput("electron", app.process());
    const page = await app.firstWindow({ timeout: 60_000 });
    // The title arrives with the fixture page load; the deadline only guards a hang.
    await expect(page).toHaveTitle("Orkestrator menu qualification", { timeout: 60_000 });
    const launched = app;
    const helpLabels = () =>
      launched.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()!
          .items.find((item) => item.label === "Help" || item.role === "help")!
          .submenu!.items.map((item) => item.label),
      );
    const report = (enabled: boolean) =>
      launched.evaluate((_, on) => globalThis.reportRendererDebug(on), enabled);
    const devToolsOpen = () =>
      launched.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.webContents.isDevToolsOpened()),
      );

    expect(await helpLabels()).not.toContain("Open Developer Tools");

    await report(true);
    expect(await helpLabels()).toContain("Open Developer Tools");
    // The detached DevTools window reports itself through the webContents
    // `devtools-opened` and `devtools-closed` events, so wait for those rather
    // than for a poll deadline that a cold, loaded runner can miss (flake 9935).
    // The listener is registered before the click, so it cannot be missed.
    await launched.evaluate(
      ({ Menu, BrowserWindow }) =>
        new Promise<void>((resolve) => {
          const window = BrowserWindow.getAllWindows()[0]!;
          window.webContents.once("devtools-opened", () => resolve());
          Menu.getApplicationMenu()!
            .items.find((item) => item.label === "Help" || item.role === "help")!
            .submenu!.items.find((item) => item.label === "Open Developer Tools")!
            .click({} as Electron.KeyboardEvent, window, window.webContents);
        }),
    );
    await expect.poll(devToolsOpen).toBe(true);
    await launched.evaluate(
      ({ BrowserWindow }) =>
        new Promise<void>((resolve) => {
          const window = BrowserWindow.getAllWindows()[0]!;
          window.webContents.once("devtools-closed", () => resolve());
          window.webContents.closeDevTools();
        }),
    );
    await expect.poll(devToolsOpen).toBe(false);

    await report(false);
    expect(await helpLabels()).not.toContain("Open Developer Tools");
    await test.info().attach("native-menu-developer-tools", {
      body: JSON.stringify({ platform: process.platform, headless }),
      contentType: "application/json",
    });
  }, [
    async () => {
      recordTestNote("Starting Electron cleanup");
      await closeElectronWithin(app);
    },
    () => rm(directory, { recursive: true, force: true }),
  ]);
});

test("built application menu resolves native roles and dispatches callbacks", async () => {
  test.skip(process.platform === "darwin", "Windows/Linux menu qualification");
  const directory = await mkdtemp(path.join(os.tmpdir(), "orkestrator-menu-"));
  let app: ElectronApplication | undefined;
  // A teardown failure must not hide the failure that preceded it.
  await withCleanup(async () => {
    const fixture = path.join(directory, "main.cjs");
    execFileSync(
      "bun",
      [
        "build",
        "e2e/fixtures/application-menu-electron.ts",
        "--target=node",
        "--format=cjs",
        "--external=electron",
        `--outfile=${fixture}`,
      ],
      { timeout: 30_000 },
    );
    const x11 =
      process.platform === "linux"
        ? { WAYLAND_DISPLAY: undefined, GDK_BACKEND: "x11", XDG_SESSION_TYPE: "x11" }
        : {};
    app = await electron.launch({
      // A watchdog on launch, not a startup budget: a loaded host can take longer than 30 s.
      timeout: 60_000,
      executablePath: createRequire(import.meta.url)("electron") as string,
      args: [
        "--no-sandbox",
        ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
        "--lang=en-US",
        `--user-data-dir=${path.join(directory, "profile")}`,
        fixture,
      ],
      env: electronSpecEnvironment(process.env, { ELECTRON_RUN_AS_NODE: undefined, ...x11 }),
    });
    const page = await app.firstWindow({ timeout: 60_000 });
    await expect(page).toHaveTitle("Orkestrator menu qualification", { timeout: 60_000 });
    const snapshot = await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu()!;
      return menu.items.map((item) => ({
        label: item.label,
        items: item.submenu!.items.map((child) => ({
          label: child.label,
          role: child.role,
          accelerator: child.accelerator ?? null,
          registerAccelerator: child.registerAccelerator,
        })),
      }));
    });
    expect(snapshot.map((item) => item.label)).toEqual(["File", "Edit", "View", "Window", "Help"]);
    const items = snapshot.flatMap((item) => item.items);
    expect(items.find((item) => item.role === "quit")).toMatchObject({
      label: process.platform === "win32" ? "Exit" : "Quit",
      accelerator: process.platform === "win32" ? null : "CommandOrControl+Q",
    });
    expect(items.find((item) => item.role === "redo")).toMatchObject({
      label: "Redo",
      accelerator: process.platform === "win32" ? "Control+Y" : "Shift+CommandOrControl+Z",
    });
    expect(items.find((item) => item.role === "minimize")).toMatchObject({
      label: "Minimize",
      accelerator: "CommandOrControl+M",
    });
    expect(items.find((item) => item.role === "about")?.label).toMatch(/^About/);
    expect(items.find((item) => item.label === "Close Tab")?.accelerator).toBeNull();
    expect(
      items.some((item) => ["hide", "hideothers", "unhide", "zoom"].includes(item.role ?? "")),
    ).toBe(false);
    expect(items.find((item) => item.label === "Keyboard Shortcuts…")).toMatchObject({
      accelerator: "CmdOrCtrl+Shift+/",
      registerAccelerator: false,
    });
    expect(items.find((item) => item.label === "Settings…")).toMatchObject({
      accelerator: "CmdOrCtrl+,",
      registerAccelerator: false,
    });

    await app.evaluate(({ Menu, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const items = Menu.getApplicationMenu()!.items.flatMap((item) => item.submenu!.items);
      for (const label of [
        "New Window",
        "Close Tab",
        "Settings…",
        "Zoom In",
        "Zoom Out",
        "Actual Size",
        "Check for Updates…",
        "Menu fixture",
      ]) {
        items
          .find((item) => item.label === label)!
          .click({} as Electron.KeyboardEvent, window, window.webContents);
      }
      const shortcuts = items.find((item) => item.label === "Keyboard Shortcuts…")!;
      shortcuts.click(
        { triggeredByAccelerator: false } as Electron.KeyboardEvent,
        window,
        window.webContents,
      );
      shortcuts.click(
        {
          triggeredByAccelerator: true,
          ctrlKey: true,
          shiftKey: true,
        } as Electron.KeyboardEvent,
        window,
        window.webContents,
      );
    });
    expect(await app.evaluate(() => globalThis.applicationMenuEvents)).toEqual([
      "new-window",
      "close-tab",
      "settings",
      "zoom:in",
      "zoom:out",
      "zoom:reset",
      "updates",
      expect.stringMatching(/^window:\d+$/),
      "shortcuts:open",
      "shortcuts:toggle",
    ]);
    await test.info().attach("native-menu-defaults", {
      body: JSON.stringify(snapshot, null, 2),
      contentType: "application/json",
    });

    // Native input is opt-in: CI uses a disposable desktop and Linux uses Xvfb.
    // Missing native dependencies fail an opted-in run instead of silently skipping.
    if (process.env.ORKESTRATOR_NATIVE_MENU_INPUT !== "1") {
      test.info().annotations.push({
        type: "native-input",
        description: "Not requested; set ORKESTRATOR_NATIVE_MENU_INPUT=1 on an isolated desktop",
      });
      return;
    }
    const pid = await app.evaluate(() => process.pid);
    const electronVersion = await app.evaluate(() => process.versions.electron);
    const main = nativeMenuWindows(pid).find(
      (window) => window.title === "Orkestrator menu qualification",
    );
    expect(main).toBeDefined();
    const events = () => app!.evaluate(() => globalThis.applicationMenuEvents);
    await app.evaluate(() => {
      globalThis.applicationMenuEvents = [];
    });

    const pageFocused = () =>
      app!.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.isFocused(),
      );
    const chooseKeyboardShortcuts = async () => {
      // A lone Alt focuses the menu bar (on File) only after the page has
      // reported the key unhandled; keys sent before then still reach the page.
      await expect.poll(pageFocused).toBe(true);
      nativeMenuAlt(main!);
      await expect.poll(pageFocused).toBe(false);
      // Two Right keys select View, Down opens it, End chooses Shortcuts.
      nativeMenuKeys(
        main!,
        ["Right", "Right", "Down", "End", "Return"],
        "{RIGHT}{RIGHT}{DOWN}{END}{ENTER}",
      );
    };
    await chooseKeyboardShortcuts();
    await expect.poll(events).toEqual(["shortcuts:open"]);
    await chooseKeyboardShortcuts();
    await expect.poll(events).toEqual(["shortcuts:open", "shortcuts:open"]);
    nativeMenuKeys(main!, ["ctrl+n"], "^n");
    await expect.poll(events).toEqual(["shortcuts:open", "shortcuts:open", "new-window"]);
    // Display-only shortcut must not independently dispatch from Electron's menu.
    nativeMenuKeys(main!, ["ctrl+shift+slash", "ctrl+n"], "^+/^n");
    await expect
      .poll(events)
      .toEqual(["shortcuts:open", "shortcuts:open", "new-window", "new-window"]);

    // Invoke the built About role, leaving the real platform implementation
    // and its default metadata intact. Observe and dismiss its native window.
    const beforeAbout = new Set(nativeMenuWindows(pid).map((window) => window.id));
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const about = Menu.getApplicationMenu()!
        .items.find((item) => item.label === "Help")!
        .submenu!.items.find((item) => item.role === "about")!;
      about.click({} as Electron.KeyboardEvent, window, window.webContents);
    });
    const aboutWindows = () =>
      nativeMenuWindows(pid).filter(
        (window) => !beforeAbout.has(window.id) && window.title.length > 0,
      );
    await expect.poll(() => aboutWindows().length).toBe(1);
    const about = aboutWindows()[0]!;
    if (process.platform === "linux") expect(about.title).toMatch(/About/i);
    await test.info().attach("native-about-window", {
      body: JSON.stringify({
        platform: process.platform,
        about,
        electron: electronVersion,
      }),
      contentType: "application/json",
    });
    await test.info().attach("native-about", {
      body: nativeMenuScreenshot(about),
      contentType: "image/png",
    });
    nativeMenuKeys(about, ["Escape"], "{ESC}");
    await expect
      .poll(() => nativeMenuWindows(pid).some((window) => window.id === about.id))
      .toBe(false);
    // Xvfb has no window manager to return native focus after the panel, so
    // the test does; the page must then take keys without being refocused.
    if (process.platform === "linux") nativeMenuFocus(main!);
    await expect.poll(pageFocused).toBe(true);
    // The native view can report focus before Chromium restores the document's
    // active element. Observe that restoration without focusing the input.
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    await expect(page.getByRole("textbox")).toBeFocused();
    nativeMenuKeys(main!, ["a"], "a");
    await expect(page.getByRole("textbox")).toHaveValue("a");
    await test.info().attach("native-input-results", {
      body: JSON.stringify({
        platform: process.platform,
        electron: electronVersion,
        repeat: test.info().repeatEachIndex,
        events: await events(),
        aboutDismissed: true,
        pageFocused: await pageFocused(),
        resumedTyping: await page.getByRole("textbox").inputValue(),
      }),
      contentType: "application/json",
    });
  }, [
    async () => void (await closeElectronWithin(app)),
    () => rm(directory, { recursive: true, force: true }),
  ]);
});
