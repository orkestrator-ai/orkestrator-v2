import { expect, test } from "./electron-fixtures";
import { _electron as electron } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeElectronWithin } from "./design-electron-cleanup";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { electronSpecEnvironment } from "./electron-spec-environment";

declare global {
  interface Window {
    attention: {
      report(report: { environments: string[]; viewing: string | null }): Promise<void>;
      claim(attentionId: string, environment: string | null): Promise<boolean>;
    };
  }
}

// No backend or production profile: the app's own badge module, hidden windows
// in their own partitions, and the operating system's real badge.
test("the app icon counts each environment once over real windows and forgets a closed one", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ork-badge-"));
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    const html = path.join(scratch, "index.html");
    await writeFile(html, "<!doctype html><title>Badge</title>");
    const preload = path.join(scratch, "preload.cjs");
    await writeFile(
      preload,
      `const { contextBridge, ipcRenderer } = require("electron");
       contextBridge.exposeInMainWorld("attention", {
         report: (report) => ipcRenderer.invoke("report", report),
         claim: (id, environment) => ipcRenderer.invoke("claim", id, environment),
       });`,
    );
    const entry = path.join(scratch, "main.ts");
    await writeFile(
      entry,
      `
      import { app, BrowserWindow, ipcMain, webContents } from "electron";
      import { AttentionBadge } from ${JSON.stringify(path.join(root, "apps/desktop/electron/attention-badge.ts"))};
      app.setPath("userData", ${JSON.stringify(path.join(scratch, "profile"))});
      app.on("window-all-closed", () => undefined);
      const badge = new AttentionBadge({
        platform: process.platform,
        setBadgeCount: (count) => app.setBadgeCount(count),
        lookup: (id) => webContents.fromId(id),
      });
      ipcMain.handle("report", (event, report) => badge.report(event, report));
      ipcMain.handle("claim", (_event, id, environment) => badge.claim(id, environment));
      app.whenReady().then(async () => {
        for (const partition of ["one", "two"]) {
          const window = new BrowserWindow({ show: false, webPreferences: { partition, preload: ${JSON.stringify(preload)}, sandbox: true, contextIsolation: true, nodeIntegration: false } });
          await window.loadFile(${JSON.stringify(html)});
        }
      });
    `,
    );
    const bundle = spawnSync(
      "bun",
      [
        "build",
        entry,
        "--target=node",
        "--external=electron",
        `--outfile=${path.join(scratch, "main.js")}`,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(bundle.status, bundle.stderr).toBe(0);
    app = await electron.launch({
      executablePath: path.join(root, "apps/desktop/node_modules/.bin/electron"),
      args: [...ELECTRON_TEST_SWITCHES, path.join(scratch, "main.js")],
      env: electronSpecEnvironment(process.env),
    });
    await expect.poll(() => app!.windows().length).toBe(2);
    const [first, second] = app.windows();
    await Promise.all([first!.waitForLoadState(), second!.waitForLoadState()]);
    // Linux shows a count only under some launchers and Windows never does:
    // there the reports must simply succeed.
    const badge = async (count: number) => {
      if (process.platform === "darwin")
        await expect.poll(() => app!.evaluate(({ app }) => app.getBadgeCount())).toBe(count);
    };
    await first!.evaluate(() =>
      window.attention.report({ environments: ["a", "b"], viewing: "a" }),
    );
    await badge(2);
    await second!.evaluate(() =>
      window.attention.report({ environments: ["b", "c"], viewing: null }),
    );
    await badge(3);
    // The first window is showing "a"; "b" is notified by whichever asks first.
    expect(await second!.evaluate(() => window.attention.claim("one", "a"))).toBe(false);
    expect(await second!.evaluate(() => window.attention.claim("two", "b"))).toBe(true);
    expect(await first!.evaluate(() => window.attention.claim("two", "b"))).toBe(false);
    await first!.close();
    await badge(2);
    await second!.evaluate(() => window.attention.report({ environments: [], viewing: null }));
    await badge(0);
  } finally {
    if (app) await closeElectronWithin(app);
    await rm(scratch, { recursive: true, force: true });
  }
});
