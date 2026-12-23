import { expect, test } from "./electron-fixtures";
import { _electron as electron } from "playwright";
import type { ElectronApplication } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeElectronWithin } from "./design-electron-cleanup";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { electronSpecEnvironment } from "./electron-spec-environment";

const root = path.resolve(import.meta.dirname, "../..");
const desktop = (file: string) => JSON.stringify(path.join(root, "apps/desktop/electron", file));

function bundle(entry: string, outfile: string, ...options: string[]) {
  const built = spawnSync("bun", ["build", entry, ...options, `--outfile=${outfile}`], {
    cwd: root,
    encoding: "utf8",
  });
  expect(built.status, built.stderr).toBe(0);
}

// No backend or production profile, and the computer is never put to sleep:
// what is checked is Electron's own record of the request and its release.
test("one keep-awake switch for every window, released on quit and on again at the next start", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ork-keep-awake-"));
  let app: ElectronApplication | undefined;
  try {
    const page = path.join(scratch, "page.js");
    bundle(
      path.join(root, "e2e/fixture/keepAwakePage.tsx"),
      page,
      "--target=browser",
      '--define=process.env.NODE_ENV="production"',
      '--define=import.meta.env={"DEV":false,"PROD":true}',
    );
    const html = path.join(scratch, "index.html");
    await writeFile(
      html,
      // Inline, because a file page cannot load a module script.
      `<!doctype html><title>Keep awake</title><body><div id="root"></div><script type="module">${(
        await readFile(page, "utf8")
      ).replaceAll("</script", "<\\/script")}</script>`,
    );
    const preloadEntry = path.join(scratch, "preload.ts");
    await writeFile(
      preloadEntry,
      `import { contextBridge, ipcRenderer } from "electron";
       import { createOrkestratorElectronApi } from ${desktop("preload-api.ts")};
       contextBridge.exposeInMainWorld("orkestrator", createOrkestratorElectronApi(ipcRenderer));`,
    );
    const preload = path.join(scratch, "preload.cjs");
    bundle(preloadEntry, preload, "--target=browser", "--format=cjs", "--external=electron");
    const released = path.join(scratch, "released.json");
    const entry = path.join(scratch, "main.ts");
    await writeFile(
      entry,
      `
      import { app, BrowserWindow, ipcMain, powerSaveBlocker } from "electron";
      import { writeFileSync } from "node:fs";
      import { createDesktopKeepAwake } from ${desktop("keep-awake.ts")};
      import { registerKeepAwakeHandlers } from ${desktop("keep-awake-ipc.ts")};
      app.setPath("userData", ${JSON.stringify(path.join(scratch, "profile"))});
      app.on("window-all-closed", () => undefined);
      const asked = [];
      globalThis.keepAwakeRequests = () =>
        asked.map(({ id, type }) => ({ type, held: powerSaveBlocker.isStarted(id) }));
      const keepAwake = createDesktopKeepAwake({
        app,
        powerSaveBlocker: {
          start(type) { const id = powerSaveBlocker.start(type); asked.push({ id, type }); return id; },
          stop: (id) => powerSaveBlocker.stop(id),
          isStarted: (id) => powerSaveBlocker.isStarted(id),
        },
        windows: () => BrowserWindow.getAllWindows(),
        // The Linux service check has its own tests; a test display's session runs no such service.
        platform: "darwin",
      });
      // Registered after the switch's own, so it sees what quitting left held.
      app.on("will-quit", () => writeFileSync(${JSON.stringify(released)}, JSON.stringify(globalThis.keepAwakeRequests())));
      registerKeepAwakeHandlers((channel, handler) => ipcMain.handle(channel, handler), keepAwake);
      app.whenReady().then(async () => {
        void keepAwake.restore();
        for (const partition of ["one", "two"]) {
          const window = new BrowserWindow({ show: false, webPreferences: { partition, preload: ${JSON.stringify(preload)}, sandbox: true, contextIsolation: true, nodeIntegration: false } });
          await window.loadFile(${JSON.stringify(html)});
        }
      });
    `,
    );
    bundle(entry, path.join(scratch, "main.js"), "--target=node", "--external=electron");
    const launch = async () => {
      app = await electron.launch({
        executablePath: path.join(root, "apps/desktop/node_modules/.bin/electron"),
        args: [...ELECTRON_TEST_SWITCHES, path.join(scratch, "main.js")],
        env: electronSpecEnvironment(process.env),
      });
      await expect.poll(() => app!.windows().length).toBe(2);
      return app
        .windows()
        .map((window) => window.getByRole("button", { name: "Keep this computer awake" }));
    };
    const requests = () =>
      app!.evaluate(() =>
        (
          globalThis as unknown as { keepAwakeRequests(): { type: string; held: boolean }[] }
        ).keepAwakeRequests(),
      );
    const shown = async (buttons: Awaited<ReturnType<typeof launch>>, on: boolean) => {
      for (const button of buttons)
        await expect(button).toHaveAttribute("aria-pressed", String(on));
    };
    const type = "prevent-app-suspension";

    // Keys, not clicks: a click waits for painted frames, and a compositor need
    // not give any to these hidden windows.
    const first = await launch();
    await shown(first, false);
    expect(await requests()).toEqual([]);
    await first[0]!.press("Space");
    await shown(first, true);
    expect(await requests()).toEqual([{ type, held: true }]);
    await first[1]!.press("Space");
    await shown(first, false);
    expect(await requests()).toEqual([{ type, held: false }]);
    await first[1]!.press("Space");
    await shown(first, true);
    await closeElectronWithin(app!);
    app = undefined;
    expect(JSON.parse(await readFile(released, "utf8"))).toEqual([
      { type, held: false },
      { type, held: false },
    ]);

    const second = await launch();
    await shown(second, true);
    expect(await requests()).toEqual([{ type, held: true }]);
  } finally {
    if (app) await closeElectronWithin(app);
    await rm(scratch, { recursive: true, force: true });
  }
});
