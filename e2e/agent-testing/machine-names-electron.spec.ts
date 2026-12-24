import { spawnSync, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Locator, Page } from "playwright";
import { _electron as electron } from "playwright";

import type { OrkestratorElectronApi } from "../../apps/desktop/electron/preload-api";
import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
import { initializeProfile } from "../../apps/desktop/scripts/dev/profile-io";
import { stopProcessGroup, waitForExit, waitForStopped, withCleanup } from "../process-cleanup";
import { closeElectronWithin } from "./design-electron-cleanup";
import { recordElectronDiagnostics } from "./electron-diagnostics";
import { expect, test } from "./electron-fixtures";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { startLeaf } from "./electron-leaf-backend";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import { watchElectronStartup } from "./electron-startup-recovery";
import { startVite } from "./electron-vite";
import { privateViteCacheDir } from "./private-vite-cache";

/**
 * A machine has one name, its own, in the real desktop app: window titles, the
 * Window menu and Settings > Machines. The app starts from connections an
 * earlier version saved with a per-device nickname (`localAlias` in
 * `device-connections.json`), which is what an upgrading user has. The renames
 * go through the machine settings popup, whose layout is measured in a real
 * window at a laptop size and at the smallest size the app allows.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const packageRoot = path.join(repositoryRoot, "apps", "desktop");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? "electron-smoke";
/** Inside the Electron suite's own output, the directory CI uploads (`electron-qualification.yml`). */
const evidenceDir = path.join(
  repositoryRoot,
  "output",
  "agent-testing",
  runId,
  "electron",
  "machine-names",
);

const OLD_NICKNAME = "Old desk nickname";
const OLD_UNREPORTED_NICKNAME = "Old rack nickname";
/** Reserved by RFC 6761, so it never resolves and the machine never reports a name. */
const UNREPORTED_HOST = "rack.invalid";

const LAPTOP = { width: 1440, height: 900 };
/** The main window's own minimum (`apps/desktop/electron/window.ts`). */
const NARROW = { width: 800, height: 600 };

type Globals = typeof globalThis & { orkestrator: OrkestratorElectronApi };
type SavedBackendRecord = {
  id: string;
  fallbackName: string;
  localAlias?: string;
  routes: Array<{ id: string; origin?: string }>;
  routeOrder: string[];
  [key: string]: unknown;
};
type SavedCatalogue = { activeConnectionId: string; backends: SavedBackendRecord[] };

const readTitles = (app: ElectronApplication): Promise<string[]> =>
  app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .map((window) => window.getTitle())
      .sort(),
  );

const readWindowMenu = (app: ElectronApplication): Promise<string[]> =>
  app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()?.items.find((item) => item.label === "Window");
    return (menu?.submenu?.items ?? [])
      .filter((item) => item.type === "radio")
      .map((item) => item.label)
      .sort();
  });

async function openMachines(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Global settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Machines", exact: true })
    .click();
  await expect(page.getByTestId("machine-list")).toBeVisible();
}

async function openMachineSettings(page: Page, name: string): Promise<Locator> {
  await page.getByRole("button", { name: `Settings for ${name}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function renameInSettings(page: Page, from: string, to: string): Promise<void> {
  const dialog = await openMachineSettings(page, from);
  const profile = dialog.getByTestId("machine-profile");
  await profile.getByLabel("Name", { exact: true }).fill(to);
  await profile.getByRole("button", { name: "Rename", exact: true }).click();
  // The popup's own heading follows the name without being reopened.
  const renamed = page.getByRole("dialog", { name: to, exact: true });
  await expect(renamed).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(renamed).toBeHidden();
  // The confirmation covers a corner of the popup until it goes.
  await expect(page.getByText("Saved on the machine", { exact: true })).toHaveCount(0);
}

/** Rejects when the backend outlives SIGKILL, so its data directory is never removed silently. */
async function stopLeaf(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (!(await waitForExit([child.pid], 5_000))) child.kill("SIGKILL");
  await waitForStopped([child.pid], 5_000);
}

/** Sizes the native window's content, as a user resizing it would. */
async function resizeWindow(
  app: ElectronApplication,
  page: Page,
  size: { width: number; height: number },
): Promise<void> {
  const window = await app.browserWindow(page);
  await window.evaluate((target, { width, height }) => target.setSize(width, height), size);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(size.width);
}

/** The columns side by side or stacked, with nothing cut off sideways or below the scroll end. */
async function expectPopupLayout(page: Page, dialog: Locator, columns: 1 | 2): Promise<void> {
  const settled = async () => JSON.stringify(await dialog.boundingBox());
  await expect
    .poll(async () => {
      const before = await settled();
      await page.waitForTimeout(100);
      return before === (await settled());
    })
    .toBe(true);
  const [first, second] = await Promise.all(
    [0, 1].map(
      async (index) =>
        (await dialog.getByTestId("machine-settings-column").nth(index).boundingBox())!,
    ),
  );
  if (columns === 2) {
    expect(second!.y).toBeCloseTo(first!.y, 0);
    expect(second!.x).toBeGreaterThanOrEqual(first!.x + first!.width - 1);
  } else {
    expect(second!.x).toBeCloseTo(first!.x, 0);
    expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
  }
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  // Every control and every line of text lies inside the popup's width.
  const cutOff = await dialog.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll("button, input, dt, dd, p, h2, h3, label")]
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
      })
      .map((node) => node.textContent?.trim().slice(0, 60) || node.tagName);
  });
  expect(cutOff).toEqual([]);
  const body = dialog.getByTestId("machine-settings");
  expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await body.evaluate((node) => node.scrollTo(0, node.scrollHeight));
  const last = body.getByRole("button").last();
  await expect(last).toBeInViewport({ ratio: 1 });
  await body.evaluate((node) => node.scrollTo(0, 0));
}

test.beforeAll(() => {
  const build = spawnSync("bun", ["scripts/electron-bundle.ts"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
});

test("an upgraded app shows and renames each machine by its own name, in every window", async () => {
  test.setTimeout(300_000);
  await mkdir(evidenceDir, { recursive: true });
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-machine-names-"));
  const profileId = "electron-machine-names";
  let vite: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  let leafChild: ChildProcess | null = null;

  // Each handle is recorded as soon as it exists, so a failed setup step stops
  // what the earlier ones started, and a failed cleanup fails the test.
  await withCleanup(async () => {
    const { vite: startedVite, url: rendererUrl } = await startVite(profileId, {
      env: { ORKESTRATOR_VITE_CACHE_DIR: privateViteCacheDir(temporaryRoot) },
    });
    vite = startedVite;
    // The backend binds its own gateway port (`gatewayPort` 0).
    const profile = resolveRuntimeProfile({
      repositoryRoot,
      requestedId: profileId,
      flavor: "agent-test",
      rendererPort: Number(new URL(rendererUrl).port),
      roots: {
        developmentRoot: path.join(temporaryRoot, "dev"),
        productionDataDir: path.join(temporaryRoot, "production"),
        homeDir: temporaryRoot,
      },
    });
    const profilePath = await initializeProfile(profile);
    const title = (name: string) => `${profile.electronTitle} — ${name}`;

    const isRenderer = (page: Page) => page.url().startsWith(rendererUrl);
    const launch = async () => {
      const launched = await electron.launch({
        // A watchdog on launch, not a startup budget: a loaded host can take longer than 30 s.
        timeout: 60_000,
        executablePath: electronExecutable,
        args: [...ELECTRON_TEST_SWITCHES, path.join(packageRoot, "dist", "electron", "main.js")],
        cwd: repositoryRoot,
        env: electronSpecEnvironment(process.env, {
          ELECTRON_DEV: "1",
          VITE_DEV_SERVER_URL: rendererUrl,
          ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
          // Off the desktop on macOS; titles, menus and page sizes are unaffected.
          ...(process.platform === "darwin" ? { ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS: "1" } : {}),
        }),
      });
      app = launched;
      recordElectronDiagnostics(launched);
      const startup = watchElectronStartup(launched);
      dismissStartupDialogs(launched);
      await expect.poll(() => launched.windows().some(isRenderer), { timeout: 60_000 }).toBe(true);
      const page = launched.windows().find(isRenderer)!;
      page.setDefaultTimeout(30_000);
      await startup.waitForTitle(page, profile.electronTitle, { timeoutMs: 90_000 });
      startup.dispose();
      return { launched, page };
    };
    /** Opens a window on a saved machine and returns its page. */
    const openWindow = async (launched: ElectronApplication, from: Page, connectionId: string) => {
      const known = new Set(launched.windows());
      await from.evaluate(
        (id) => (globalThis as Globals).orkestrator.connections.openWindow(id),
        connectionId,
      );
      const opened = () => launched.windows().find((page) => !known.has(page) && isRenderer(page));
      await expect.poll(() => Boolean(opened()), { timeout: 60_000 }).toBe(true);
      const page = opened()!;
      page.setDefaultTimeout(30_000);
      await expect(page.getByRole("button", { name: "Global settings", exact: true })).toBeVisible({
        timeout: 60_000,
      });
      return page;
    };

    const leaf = await startLeaf(temporaryRoot, {
      name: "Studio",
      onSpawn: (child) => (leafChild = child),
    });

    // Save the machine through the app, so its token is encrypted as a user's is.
    const before = await launch();
    const studioId = await before.page.evaluate(
      async ({ address, token }) =>
        (await (globalThis as Globals).orkestrator.connections.connect({ address, token }))
          .activeConnectionId,
      { address: leaf.origin, token: leaf.token },
    );
    await closeElectronWithin(before.launched);
    app = null;

    // Rewrite the saved list as the earlier version left it: a nickname on the
    // machine, and a second nicknamed machine that never reported its name.
    const catalogueFile = path.join(profile.dataDir, "connections", "device-connections.json");
    const catalogue = JSON.parse(await readFile(catalogueFile, "utf8")) as SavedCatalogue;
    const studio = catalogue.backends.find((backend) => backend.id === studioId)!;
    expect(catalogue.activeConnectionId).toBe(studioId);
    studio.localAlias = OLD_NICKNAME;
    const { verifiedInstallationId: _id, profileCache: _cache, ...provisional } = studio;
    catalogue.backends.push({
      ...provisional,
      id: "remote-unreported",
      fallbackName: UNREPORTED_HOST,
      localAlias: OLD_UNREPORTED_NICKNAME,
      routes: [{ ...studio.routes[0]!, id: "https-rack", origin: `https://${UNREPORTED_HOST}` }],
      routeOrder: ["https-rack"],
    });
    await writeFile(catalogueFile, `${JSON.stringify(catalogue, null, 2)}\n`);

    // The upgraded app starts on the machine it was last connected to.
    const { launched, page: studioWindow } = await launch();
    const saved = await studioWindow.evaluate(() =>
      (globalThis as Globals).orkestrator.connections.list(),
    );
    if (saved.credentialStorage === "session-only") {
      // Without a keyring (CI's Linux runner) no token outlives the app, so it
      // starts on Local and asks for the token. The name is known already.
      const kept = saved.connections.find((connection) => connection.id === studioId);
      expect(kept).toMatchObject({ name: "Studio", requiresToken: true });
      await studioWindow.evaluate(
        async ({ id, token }) => {
          const { connections } = (globalThis as Globals).orkestrator;
          await connections.updateToken(id, token);
          await connections.use(id);
        },
        { id: studioId, token: leaf.token },
      );
      await studioWindow.reload();
    }
    await expect.poll(() => readTitles(launched), { timeout: 60_000 }).toEqual([title("Studio")]);
    await expect.poll(() => readWindowMenu(launched)).toEqual([title("Studio")]);
    await resizeWindow(launched, studioWindow, LAPTOP);
    await openMachines(studioWindow);
    const list = studioWindow.getByTestId("machine-list");
    await expect(
      studioWindow.getByRole("button", { name: "Settings for Studio", exact: true }),
    ).toBeVisible();
    // Never reported a name: its hostname, not a blank and not the old nickname.
    await expect(
      studioWindow.getByRole("button", { name: `Settings for ${UNREPORTED_HOST}`, exact: true }),
    ).toBeVisible();
    await expect(list).not.toContainText(OLD_NICKNAME);
    await expect(list).not.toContainText(OLD_UNREPORTED_NICKNAME);
    await studioWindow.screenshot({ path: path.join(evidenceDir, "machine-list.png") });

    // Renamed from one of its own windows: every window on it follows.
    await openWindow(launched, studioWindow, studioId);
    await expect
      .poll(() => readWindowMenu(launched))
      .toEqual([`${title("Studio")} (1)`, `${title("Studio")} (2)`]);
    await renameInSettings(studioWindow, "Studio", "Atelier");
    await expect.poll(() => readTitles(launched)).toEqual([title("Atelier"), title("Atelier")]);
    await expect
      .poll(() => readWindowMenu(launched))
      .toEqual([`${title("Atelier")} (1)`, `${title("Atelier")} (2)`]);
    await expect(
      studioWindow.getByRole("button", { name: "Settings for Atelier", exact: true }),
    ).toBeVisible();

    // Renamed from another machine's window, where it is a registered node.
    const localWindow = await openWindow(launched, studioWindow, "local");
    const localName = await localWindow.evaluate(
      async ({ origin, token }) => {
        const api = (globalThis as Globals).orkestrator;
        await api.invoke("add_node", {
          routes: [{ id: "loopback", kind: "https", enabled: true, origin }],
          token,
        });
        return (await api.invoke<{ displayName: string }>("get_backend_profile")).displayName;
      },
      { origin: leaf.origin, token: leaf.token },
    );
    await resizeWindow(launched, localWindow, LAPTOP);
    await openMachines(localWindow);
    await renameInSettings(localWindow, "Atelier", "Workshop");
    const renamed = [title(localName), title("Workshop"), title("Workshop")].sort();
    await expect.poll(() => readTitles(launched)).toEqual(renamed);
    await expect
      .poll(() => readWindowMenu(launched))
      .toEqual([title(localName), `${title("Workshop")} (1)`, `${title("Workshop")} (2)`].sort());

    // The popup in the real window: two columns on a laptop, one when narrow.
    const popup = await openMachineSettings(localWindow, "Workshop");
    const status = popup.getByTestId("machine-status");
    await expect(status.getByText("Round trip").locator("xpath=following-sibling::dd")).toHaveText(
      /^\d+ ms$/,
    );
    await expectPopupLayout(localWindow, popup, 2);
    await localWindow.screenshot({ path: path.join(evidenceDir, "popup-laptop.png") });
    await resizeWindow(launched, localWindow, NARROW);
    await expectPopupLayout(localWindow, popup, 1);
    await localWindow.screenshot({ path: path.join(evidenceDir, "popup-narrow.png") });
  }, [
    async () => void (await closeElectronWithin(app)),
    async () => {
      if (vite) await stopProcessGroup(vite);
    },
    async () => {
      if (leafChild) await stopLeaf(leafChild);
    },
    () => rm(temporaryRoot, { recursive: true, force: true }),
  ]);
});
