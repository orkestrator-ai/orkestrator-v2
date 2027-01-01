/**
 * GitHub sign-in from a desktop client whose backend is on another host: the
 * code and the address reach the client, the page opens there, and the host
 * opens nothing. `gh` is a fake on the host's side that prints what the real
 * one prints and, as the real one does in a terminal, runs the browser command
 * it is given; the host's page openers are fakes that record being called.
 */
import { spawnSync, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright";
import { _electron as electron } from "playwright";
import { BackendProcess } from "../../apps/desktop/electron/backend-process";
import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
import { prepareFixtureRepository } from "../../apps/desktop/scripts/dev/fixture";
import { initializeProfile } from "../../apps/desktop/scripts/dev/profile-io";
import { stopProcessGroup } from "../process-cleanup";
import { closeElectronWithin } from "./design-electron-cleanup";
import { expect, test } from "./electron-fixtures";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { electronSpecEnvironment, startElectronSpecBackend } from "./electron-spec-environment";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import { watchElectronStartup } from "./electron-startup-recovery";
import { startVite } from "./electron-vite";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const packageRoot = path.join(repositoryRoot, "apps", "desktop");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");
const CODE = "AAAA-0000";
const ADDRESS = "https://github.com/login/device";

type ClientGlobal = typeof globalThis & {
  __openedPages: string[];
  orkestrator?: {
    connections: { connect(input: { address: string; token: string }): Promise<unknown> };
    invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  };
};

test.beforeAll(() => {
  const build = spawnSync("bun", ["scripts/electron-bundle.ts"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
});

test("a GitHub sign-in started on a client opens its page there and nothing on the host", async () => {
  test.setTimeout(240_000);
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-electron-github-"));
  // The production data directory's path contains a space on macOS.
  const hostRoot = path.join(temporaryRoot, "Application Support", "host");
  const hostBin = path.join(hostRoot, "bin");
  const hostLog = path.join(hostRoot, "calls.log");
  await mkdir(hostBin, { recursive: true });
  await writeFile(hostLog, "");
  const script = async (name: string, body: string) => {
    await writeFile(path.join(hostBin, name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(hostBin, name), 0o755);
  };
  for (const name of ["open", "xdg-open"])
    await script(name, `echo "opened a page" >> "${hostLog}"`);
  // Split on spaces, as `gh` does, so a browser command with one in it is not
  // found. Without a usable command the host's own opener runs: by its path, so
  // a fake answers it whatever PATH says.
  await script(
    "gh",
    `echo "gh $1 $2" >> "${hostLog}"
open_page() {
  set -- \${GH_BROWSER:-$BROWSER}
  browser=$(command -v "\${1:-none}") || browser="${hostBin}/open"
  case "$browser" in */.login-shim/*) echo "used the no-op browser" >> "${hostLog}" ;; esac
  "$browser" "${ADDRESS}"
}
case "$1 $2" in
  "--version ") echo "gh version 2.108.0" ;;
  "auth login")
    echo "! First copy your one-time code: ${CODE}" >&2
    echo "Open this URL to continue in your web browser: ${ADDRESS}" >&2
    open_page
    exec sleep 120 ;;
  *) exit 1 ;;
esac`,
  );
  // The backend reads PATH from the login shell; the fakes stay first in it.
  await writeFile(path.join(hostRoot, ".bash_profile"), `export PATH="${hostBin}:$PATH"\n`);
  const hostCalls = () => readFile(hostLog, "utf8");

  let vite: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  const host = new BackendProcess();
  try {
    await startElectronSpecBackend(
      host,
      {
        isDev: true,
        appRoot: repositoryRoot,
        resourceRoot: repositoryRoot,
        dataDir: path.join(hostRoot, "data"),
        gatewayHost: "127.0.0.1",
        gatewayPort: 0,
        allowNonTailscaleBind: true,
        // An agent-test host refuses GitHub sign-in.
        runtimeFlavor: "development",
        worktreeDir: path.join(hostRoot, "worktrees"),
        toolchainBinDir: hostBin,
        onEvent: () => undefined,
      },
      {
        HOME: hostRoot,
        SHELL: "/bin/bash",
        GH_CONFIG_DIR: path.join(hostRoot, "gh-config"),
        // Not this machine's: only the sign-in may choose a browser.
        BROWSER: "",
        GH_BROWSER: "",
        PATH: [hostBin, process.env.PATH].join(path.delimiter),
      },
    );
    const { authFile, browserUrl, url } = host.getInfo()!;
    const { token } = JSON.parse(await readFile(authFile, "utf8")) as { token: string };

    const renderer = await startVite("electron-github-client");
    vite = renderer.vite;
    const profile = resolveRuntimeProfile({
      repositoryRoot,
      requestedId: "electron-github-client",
      flavor: "agent-test",
      rendererPort: Number(new URL(renderer.url).port),
      roots: {
        developmentRoot: path.join(temporaryRoot, "client"),
        productionDataDir: path.join(temporaryRoot, "production"),
        homeDir: temporaryRoot,
      },
    });
    const profilePath = await initializeProfile(profile);
    await prepareFixtureRepository(
      profile,
      path.join(repositoryRoot, "test-fixtures", "agent-project"),
    );
    app = await electron.launch({
      executablePath: electronExecutable,
      args: [...ELECTRON_TEST_SWITCHES, path.join(packageRoot, "dist", "electron", "main.js")],
      cwd: repositoryRoot,
      env: electronSpecEnvironment(process.env, {
        ELECTRON_DEV: "1",
        VITE_DEV_SERVER_URL: renderer.url,
        ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
        ORKESTRATOR_CONTROL_MCP_PORT: "0",
      }),
    });
    // Records the client's own page openings instead of opening a browser.
    await app.evaluate(({ shell }) => {
      const main = globalThis as ClientGlobal;
      main.__openedPages = [];
      shell.openExternal = async (url: string) => void main.__openedPages.push(url);
    });
    const clientOpened = () => app!.evaluate(() => (globalThis as ClientGlobal).__openedPages);
    const startup = watchElectronStartup(app);
    dismissStartupDialogs(app);
    const window: Page = await app.firstWindow();
    window.setDefaultTimeout(20_000);
    await startup.waitForTitle(window, profile.electronTitle, { timeoutMs: 60_000 });
    startup.dispose();

    await window.evaluate(
      async ({ address, token }) => {
        await (globalThis as ClientGlobal).orkestrator!.connections.connect({ address, token });
      },
      { address: new URL(browserUrl ?? url).origin, token },
    );
    await window.reload();
    // The host's fake answers, never a `gh` that could start a real sign-in.
    await expect.poll(hostCalls).toContain("gh auth token");

    await window.getByRole("button", { name: "Not now", exact: true }).click();
    await window.getByRole("button", { name: "Global settings", exact: true }).click();
    await window.getByText("Version control", { exact: true }).first().click();
    await window.getByRole("button", { name: "Sign in to GitHub" }).click();
    await expect(window.getByText(CODE)).toBeVisible();
    await expect(window.getByText(ADDRESS, { exact: true })).toBeVisible();
    await expect(window.getByRole("button", { name: "Copy code" })).toBeVisible();
    await expect(window.getByRole("button", { name: "Copy link" })).toBeVisible();
    expect(await clientOpened()).toEqual([]);

    await window.getByRole("button", { name: "Open sign-in page" }).click();
    await expect.poll(clientOpened).toEqual([ADDRESS]);
    expect(await hostCalls()).toContain("gh auth login");
    await expect.poll(hostCalls).toContain("used the no-op browser");
    expect(await hostCalls()).not.toContain("opened a page");
  } finally {
    await closeElectronWithin(app).catch(() => undefined);
    await host.stop().catch(() => undefined);
    if (vite) await stopProcessGroup(vite).catch(() => undefined);
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
