import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";
import { listenEphemeral, retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";
import { initializeProfile } from "../../apps/desktop/scripts/dev/profile-io";
import {
  AGENT_TEST_HIDDEN_WINDOWS_ENV,
  resolveRuntimeProfile,
} from "../../apps/desktop/electron/runtime-profile";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { closeElectronWithin } from "./design-electron-cleanup";
import { recordElectronDiagnostics, recordProcessOutput } from "./electron-diagnostics";
import { expect, test } from "./electron-fixtures";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { dismissStartupDialogs } from "./electron-startup-dialogs";

const repository = path.resolve(import.meta.dirname, "../..");
const desktop = path.join(repository, "apps/desktop");
const web = path.join(repository, "apps/web");

/** The part of the preload's connections API this spec reads. */
type Connections = {
  list(): Promise<{ startupState?: "starting" | "failed" }>;
};

function shellWord(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

async function fakeBackend(root: string): Promise<void> {
  const program = path.join(root, "backend.ts");
  const launcher = path.join(root, "bun");
  const bun = execFileSync("bun", ["--print", "process.execPath"], { encoding: "utf8" }).trim();
  await writeFile(
    launcher,
    `#!/bin/sh
case "$1" in
  */apps/backend/src/main.ts) exec ${shellWord(bun)} ${shellWord(program)} ;;
  *) exec ${shellWord(bun)} "$@" ;;
esac
`,
    { mode: 0o700 },
  );
  // Electron still starts and supervises the child, reads the ready line and
  // auth file, and opens the event stream. The stream request tells the test
  // that main already created its backend client before the child exits.
  await writeFile(
    program,
    `const root = ${JSON.stringify(root)};
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const name = new URL(request.url).pathname.endsWith("/events") ? "listening" : "unexpected-read";
    await Bun.write(root + "/" + name, "");
    return new Response(null, { status: 503 });
  },
});
process.on("SIGTERM", () => process.exit(0));
const authFile = root + "/fixture-auth.json";
const wait = async (name) => {
  while (!(await Bun.file(root + "/" + name).exists())) await Bun.sleep(25);
};
while (!(await Bun.file(root + "/ready").exists())) {
  if (await Bun.file(root + "/exit").exists()) process.exit(11);
  await Bun.sleep(25);
}
await Bun.write(authFile, JSON.stringify({ token: crypto.randomUUID() }));
console.log(JSON.stringify({
  type: "orkestrator-backend-ready", bindAddress: "127.0.0.1",
  url: server.url.origin, port: server.port, authFile,
}));
await wait("exit");
process.exit(12);
`,
  );
}

/**
 * Starts the web package's Vite dev server for the startup document. Vite must
 * be given its port (`VITE_DEV_PORT`, with `strictPort`), so the gap between
 * choosing the port and Vite binding it cannot be closed: the port is chosen
 * afresh on every attempt and a port another process takes in that gap costs
 * a retry instead of the test. The instance header proves the server answering
 * on the port is this attempt's Vite, not an unrelated one.
 */
async function startVite(profileId: string): Promise<{ vite: ChildProcess; url: string }> {
  return retryOnAddressInUse(async () => {
    // Released before Vite binds it; a loss is retried with a fresh port.
    const probe = createNetServer();
    const port = await new Promise<number>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve((probe.address() as AddressInfo).port));
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const instance = randomUUID();
    const url = `http://127.0.0.1:${port}`;
    const vite = spawn("bun", ["run", "dev"], {
      cwd: web,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(port),
        VITE_ORKESTRATOR_PROFILE: profileId,
        ORKESTRATOR_RENDERER_INSTANCE: instance,
      },
    });
    ownProcessGroup(vite);
    recordProcessOutput("vite", vite);
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8_192);
    };
    vite.stdout?.on("data", keep);
    vite.stderr?.on("data", keep);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && vite.exitCode === null && vite.signalCode === null) {
      const response = await fetch(url).catch(() => undefined);
      if (response?.ok && response.headers.get("x-orkestrator-renderer-instance") === instance) {
        return { vite, url };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await stopProcessGroup(vite);
    // Vite reports a taken port as "Port N is already in use"; name it the way
    // `retryOnAddressInUse` recognises.
    const inUse = /Port \d+ is already in use/i.test(output);
    throw Object.assign(
      new Error(
        `Vite was not ready on port ${port}${inUse ? " (EADDRINUSE)" : ""}; ` +
          `output ends: ${output.slice(-400)}`,
      ),
      inUse ? { code: "EADDRINUSE" } : {},
    );
  });
}

test.beforeAll(() => {
  execFileSync("bun", ["scripts/electron-bundle.ts"], { cwd: desktop, stdio: "pipe" });
});

for (const mode of ["start failure", "exit after ready"] as const) {
  test(`the startup document reports a backend ${mode} before Electron quits`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "startup-handoff-"));
    await fakeBackend(root);
    // Each server binds its own port and stays bound: the renderer proxy here
    // listens on port 0 before its port is written into the profile, the
    // backend binds its own gateway port (`gatewayPort` 0), and Vite, which
    // must be told its port, starts under `retryOnAddressInUse`.
    let viteUrl = "";
    let releaseLoad: (() => void) | undefined;
    const renderer = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/startup-hold") {
          releaseLoad = () => {
            releaseLoad = undefined;
            response.writeHead(204);
            response.end();
          };
          return;
        }
        const upstream = await fetch(viteUrl + url.pathname + url.search);
        response.statusCode = upstream.status;
        response.setHeader("content-type", upstream.headers.get("content-type") ?? "text/plain");
        if (mode === "exit after ready" && url.searchParams.has("orkestrator-startup")) {
          // The startup script can run while the image prevents loadURL from
          // settling. Main must reconcile the backend exit when it does settle.
          response.end(
            (await upstream.text()).replace(
              "</body>",
              '<img src="/startup-hold" alt="" hidden></body>',
            ),
          );
        } else {
          response.end(Buffer.from(await upstream.arrayBuffer()));
        }
      })().catch(() => response.destroy());
    });
    const rendererServer = await listenEphemeral(renderer);
    const rendererUrl = `http://127.0.0.1:${rendererServer.port}`;
    let vite: ChildProcess | undefined;
    let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
    try {
      const profile = resolveRuntimeProfile({
        repositoryRoot: repository,
        requestedId: "electron-startup-handoff",
        flavor: "agent-test",
        rendererPort: rendererServer.port,
        gatewayPort: 0,
        roots: {
          developmentRoot: path.join(root, "dev"),
          productionDataDir: path.join(root, "production"),
          homeDir: root,
        },
      });
      const profilePath = await initializeProfile(profile);
      const started = await startVite(profile.id);
      vite = started.vite;
      viteUrl = started.url;
      const running = await electron.launch({
        executablePath: path.join(desktop, "node_modules/.bin/electron"),
        args: [...ELECTRON_TEST_SWITCHES, path.join(desktop, "dist/electron/main.js")],
        cwd: repository,
        env: electronSpecEnvironment(process.env, {
          HOME: root,
          ELECTRON_DEV: "1",
          VITE_DEV_SERVER_URL: rendererUrl,
          ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
          PATH: root + path.delimiter + process.env.PATH,
          ORKESTRATOR_LOG_LEVEL: "debug",
          // macOS: no Dock icon and every window hidden (agent-test profiles only).
          ...(process.platform === "darwin" ? { [AGENT_TEST_HIDDEN_WINDOWS_ENV]: "1" } : {}),
        }),
      });
      app = running;
      recordElectronDiagnostics(running);
      dismissStartupDialogs(running);
      const page = await running.firstWindow();
      let stderr = "";
      running.process().stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-32_768);
      });
      await expect(page.getByRole("heading", { name: "Starting Orkestrator…" })).toBeVisible();
      // Pause the first quit in this disposable app to inspect the real
      // failure screen after the supervised reporter has logged.
      await running.evaluate(({ app, BrowserWindow }) => {
        const state = globalThis as typeof globalThis & { startupFailureAtQuit?: boolean };
        const window = BrowserWindow.getAllWindows().find((window) =>
          new URL(window.webContents.getURL()).searchParams.has("orkestrator-startup"),
        );
        if (!window) throw new Error("Startup window is missing");
        let failureShown = false;
        window.webContents.on("console-message", ({ message, frame }) => {
          if (
            frame === window.webContents.mainFrame &&
            message === "[DesktopStartup] backend-unavailable"
          ) {
            failureShown = true;
          }
        });
        app.prependOnceListener("before-quit", (event) => {
          state.startupFailureAtQuit = failureShown;
          event.preventDefault();
        });
      });
      for (let poll = 0; poll < 3; poll += 1) {
        const state = await page.evaluate(async () => {
          return (
            await (
              globalThis as unknown as { orkestrator?: { connections: Connections } }
            ).orkestrator?.connections.list()
          )?.startupState;
        });
        expect(state).toBe("starting");
      }

      const previewDir = process.env.ORKESTRATOR_STARTUP_PREVIEW_DIR;
      if (previewDir && mode === "start failure") {
        await page.screenshot({
          path: path.join(previewDir, "startup-review-starting-desktop.png"),
        });
      }
      if (mode === "exit after ready") {
        await expect.poll(() => Boolean(releaseLoad)).toBe(true);
        await writeFile(path.join(root, "ready"), "");
        await expect
          .poll(() =>
            stat(path.join(root, "listening")).then(
              () => true,
              () => false,
            ),
          )
          .toBe(true);
      }
      await writeFile(path.join(root, "exit"), "");
      if (mode === "exit after ready") {
        await expect.poll(() => stderr).toContain("error.exitCode=12");
        releaseLoad?.();
      }

      await expect(page.getByRole("alert")).toContainText("Orkestrator couldn’t connect");
      await expect(page).toHaveURL(/orkestrator-startup=pending/);
      await expect.poll(() => stderr).toContain("startup.failed");
      expect(stderr).not.toContain("Error occurred in handler for 'orkestrator:connections:list'");
      await expect
        .poll(() =>
          running.evaluate(() => {
            return (globalThis as typeof globalThis & { startupFailureAtQuit?: boolean })
              .startupFailureAtQuit;
          }),
        )
        .toBe(true);
      if (previewDir && mode === "start failure") {
        await page.screenshot({ path: path.join(previewDir, "startup-review-failed-desktop.png") });
      }
      if (mode === "exit after ready") {
        await expect(stat(path.join(root, "unexpected-read"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    } finally {
      releaseLoad?.();
      if (app) await closeElectronWithin(app);
      renderer.closeAllConnections();
      await rendererServer.close();
      if (vite) await stopProcessGroup(vite);
      await rm(root, { force: true, recursive: true });
    }
  });
}
