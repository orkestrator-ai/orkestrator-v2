import { expect, test } from "./electron-fixtures";
import { _electron as electron } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {} from "./attention-badge-page";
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

// No backend or production profile. Everything between an alert and the badge
// is the app's own: the renderer's alerts store and reports, the preload API,
// its channels, the badge module, hidden windows in their own partitions, and
// the operating system's real badge.
test("windows with their own storage share one badge, one set of decisions and one notification", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ork-badge-"));
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    const page = path.join(scratch, "page.js");
    bundle(
      path.join(root, "e2e/fixture/attentionBadgePage.ts"),
      page,
      "--target=browser",
      '--define=process.env.NODE_ENV="production"',
      '--define=import.meta.env={"DEV":false,"PROD":true}',
    );
    const html = path.join(scratch, "index.html");
    await writeFile(
      html,
      // Inline, because a file page cannot load a module script.
      `<!doctype html><title>Badge</title><body><script type="module">${(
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
    const entry = path.join(scratch, "main.ts");
    await writeFile(
      entry,
      `
      import { app, BrowserWindow, ipcMain, webContents } from "electron";
      import { AttentionBadge } from ${desktop("attention-badge.ts")};
      import { registerAttentionHandlers } from ${desktop("attention-ipc.ts")};
      app.setPath("userData", ${JSON.stringify(path.join(scratch, "profile"))});
      app.on("window-all-closed", () => undefined);
      const badge = new AttentionBadge({
        platform: process.platform,
        setBadgeCount: (count) => app.setBadgeCount(count),
        lookup: (id) => webContents.fromId(id),
      });
      registerAttentionHandlers((channel, handler) => ipcMain.handle(channel, handler), badge);
      app.whenReady().then(async () => {
        for (const partition of ["one", "two"]) {
          const window = new BrowserWindow({ show: false, webPreferences: { partition, preload: ${JSON.stringify(preload)}, sandbox: true, contextIsolation: true, nodeIntegration: false } });
          await window.loadFile(${JSON.stringify(html)});
        }
      });
    `,
    );
    bundle(entry, path.join(scratch, "main.js"), "--target=node", "--external=electron");
    app = await electron.launch({
      executablePath: path.join(root, "apps/desktop/node_modules/.bin/electron"),
      args: [...ELECTRON_TEST_SWITCHES, path.join(scratch, "main.js")],
      env: electronSpecEnvironment(process.env),
    });
    await expect.poll(() => app!.windows().length).toBe(2);
    const [first, second] = app.windows();
    for (const opened of [first!, second!])
      await opened.waitForFunction(() => window.badgePage !== undefined, null, { timeout: 15_000 });
    // Linux shows a count only under some launchers and Windows never does:
    // there each window's own count is what is checked.
    const badge = async (count: number) => {
      if (process.platform === "darwin")
        await expect.poll(() => app!.evaluate(({ app }) => app.getBadgeCount())).toBe(count);
    };
    const needsYou = async (inFirst: number, inSecond: number) => {
      await expect.poll(() => first!.evaluate(() => window.badgePage.needsYou())).toBe(inFirst);
      await expect.poll(() => second!.evaluate(() => window.badgePage.needsYou())).toBe(inSecond);
    };

    // The windows are on different machines, and each lists what it can see.
    await first!.evaluate(() => {
      window.badgePage.start("bk_one");
      window.badgePage.list([
        { machine: "bk_one", environmentId: "a", kind: "error", occurrence: "t1" },
        { machine: "bk_one", environmentId: "b", kind: "error", occurrence: "t1" },
        { machine: "bk_two", environmentId: "c", kind: "question", occurrence: "q1" },
      ]);
    });
    await badge(3);
    await second!.evaluate(() => {
      window.badgePage.start("bk_two");
      window.badgePage.list([
        { machine: "bk_one", environmentId: "a", kind: "error", occurrence: "t1" },
        { machine: "bk_one", environmentId: "b", kind: "error", occurrence: "t1" },
        { machine: "bk_two", environmentId: "c", kind: "question", occurrence: "q1" },
        { machine: "bk_two", environmentId: "d", kind: "question", occurrence: "q2" },
      ]);
    });
    await badge(4);
    await needsYou(3, 4);

    // Reading or dismissing a failure in one window settles it in both.
    await first!.evaluate(() => window.badgePage.open("a"));
    await needsYou(2, 3);
    await badge(3);
    await second!.evaluate(() => window.badgePage.dismiss("b"));
    await needsYou(1, 2);
    await badge(2);
    // Opening a question answers it nowhere.
    await second!.evaluate(() => {
      window.badgePage.open("c");
      window.badgePage.dismiss("c");
    });
    await needsYou(1, 2);
    await badge(2);

    // A focused window showing the environment keeps every window quiet, and
    // only while it is on the page that shows it.
    await second!.evaluate(() => {
      window.badgePage.focus(true);
      window.badgePage.showRemoteHome("bk_one", "home");
    });
    const claim = (from: typeof first, id: string, environmentId: string) =>
      from!.evaluate(
        ([event, environment]) => {
          return window.badgePage.claim(event!, "bk_one", environment!);
        },
        [id, environmentId],
      );
    expect(await claim(first, "event-1", "home")).toBe(false);
    await second!.evaluate(() => window.badgePage.showRemoteHome("bk_one", "coordinator"));
    expect(await claim(first, "event-2", "home")).toBe(true);
    // One event is one notification, whichever window asks first.
    expect(await claim(second, "event-2", "home")).toBe(false);

    // A closed window's environments leave the badge; the other keeps its own.
    await second!.close();
    await badge(1);
    await first!.evaluate(() => window.badgePage.list([]));
    await badge(0);
  } finally {
    if (app) await closeElectronWithin(app);
    await rm(scratch, { recursive: true, force: true });
  }
});
