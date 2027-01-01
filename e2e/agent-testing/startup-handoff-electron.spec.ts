import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";
import { backendUpgradeLine } from "@orkestrator/protocol/backend-startup";
import { listenEphemeral, type EphemeralListener } from "@orkestrator/protocol/testing/ports";
import { initializeProfile } from "../../apps/desktop/scripts/dev/profile-io";
import {
  AGENT_TEST_HIDDEN_WINDOWS_ENV,
  resolveRuntimeProfile,
} from "../../apps/desktop/electron/runtime-profile";
import { shellWord, waitForFileScript } from "../../tests/helpers/fake-script-wait";
import { stopProcessGroup, withCleanup } from "../process-cleanup";
import { closeElectronWithin } from "./design-electron-cleanup";
import { recordElectronDiagnostics } from "./electron-diagnostics";
import { expect, test } from "./electron-fixtures";
import { ELECTRON_TEST_SWITCHES } from "./electron-launch-switches";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import { startVite } from "./electron-vite";
import { privateViteCacheDir } from "./private-vite-cache";

const repository = path.resolve(import.meta.dirname, "../..");
const desktop = path.join(repository, "apps/desktop");
const web = path.join(repository, "apps/web");

/**
 * How long the production renderer build may take before it counts as hung. It
 * takes about 20 s on a quiet host and passed 60 s beside other worktrees'
 * builds. The test gets this time on top of its own.
 */
const RENDERER_BUILD_DEADLINE_MS = 240_000;

/**
 * How often the held backend start looks for its release before it gives up
 * without starting a backend. Each look sleeps 10 ms, so this is at least six
 * and a half minutes, and longer on a busy host: more than the whole test may
 * take (two minutes and the build above). It ends the start of a killed run.
 */
const HELD_BACKEND_LOOKS = 39_000;

/** The part of the preload's connections API this spec reads. */
type Connections = {
  list(): Promise<{ startupState?: "starting" | "failed" }>;
};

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
let upgrade = "";
while (!(await Bun.file(root + "/ready").exists())) {
  // The lines a backend writes while it upgrades its database.
  const next = await Bun.file(root + "/upgrade").text().catch(() => "");
  if (next !== upgrade) console.log((upgrade = next));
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

async function withStartupFixture(
  root: string,
  renderer: Server,
  run: (rendererPort: number) => Promise<void>,
  cleanups: Array<() => Promise<void>> = [],
): Promise<void> {
  let listener: EphemeralListener<Server> | undefined;
  await withCleanup(async () => {
    await fakeBackend(root);
    listener = await listenEphemeral(renderer);
    await run(listener.port);
  }, [
    ...cleanups,
    async () => {
      if (!listener) return;
      renderer.closeAllConnections();
      await listener.close();
    },
    () => rm(root, { force: true, recursive: true }),
  ]);
}

test.beforeAll(() => {
  execFileSync("bun", ["scripts/electron-bundle.ts"], { cwd: desktop, stdio: "pipe" });
});

test("Vite retries on a fresh port when the first listener sends no headers", async () => {
  test.setTimeout(30_000);
  const pending = Promise.withResolvers<void>();
  let answered = false;
  const blocker = createServer((_request, response) => {
    if (!answered) {
      answered = true;
      response.end("Unrelated loopback server");
      return;
    }
    pending.resolve();
  });
  const occupied = await listenEphemeral(blocker);
  let vite: ChildProcess | undefined;
  await withCleanup(async () => {
    const started = await startVite("electron-startup-handoff", {
      collision: { port: occupied.port, requestPending: pending.promise },
    });
    vite = started.vite;
    expect(new URL(started.url).port).not.toBe(String(occupied.port));
  }, [
    async () => {
      if (vite) await stopProcessGroup(vite);
    },
    async () => {
      blocker.closeAllConnections();
      await occupied.close();
    },
  ]);
});

test("a renderer bind failure removes the startup fixture and surfaces the error", async () => {
  const occupied = await listenEphemeral(createServer());
  try {
    const root = await mkdtemp(path.join(os.tmpdir(), "startup-handoff-"));
    await expect(
      withStartupFixture(root, occupied.server, async () => {
        throw new Error("The renderer bound successfully");
      }),
    ).rejects.toMatchObject({ code: "ERR_SERVER_ALREADY_LISTEN" });
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await occupied.close();
  }
});

for (const mode of ["start failure", "exit after ready"] as const) {
  test(`the startup document reports a backend ${mode} before Electron quits`, async () => {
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
    let vite: ChildProcess | undefined;
    let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
    const root = await mkdtemp(path.join(os.tmpdir(), "startup-handoff-"));
    const run = async (rendererPort: number) => {
      const rendererUrl = `http://127.0.0.1:${rendererPort}`;
      const profile = resolveRuntimeProfile({
        repositoryRoot: repository,
        requestedId: "electron-startup-handoff",
        flavor: "agent-test",
        rendererPort,
        gatewayPort: 0,
        roots: {
          developmentRoot: path.join(root, "dev"),
          productionDataDir: path.join(root, "production"),
          homeDir: root,
        },
      });
      const profilePath = await initializeProfile(profile);
      const started = await startVite(profile.id, {
        env: { ORKESTRATOR_VITE_CACHE_DIR: privateViteCacheDir(root) },
      });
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
      // The static frame is the starting screen (UI-performance item 2002).
      await expect(page.locator("[data-startup-frame]").getByRole("status")).toHaveText(
        "Starting…",
      );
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
      if (mode === "start failure") {
        // Renamed into place, so the backend never reads half a line.
        const report = async (progress: Parameters<typeof backendUpgradeLine>[0]) => {
          await writeFile(path.join(root, "upgrade.tmp"), backendUpgradeLine(progress).trimEnd());
          await rename(path.join(root, "upgrade.tmp"), path.join(root, "upgrade"));
        };
        const status = page.locator("[data-startup-frame]").getByRole("status");
        await report({ completed: 1, total: 3 });
        await expect(status).toContainText("Upgrading your data");
        await expect(status).toContainText("Leave the app open");
        await expect(status).toContainText("1 of 3 steps complete");
        await report({ completed: 2, total: 3 });
        await expect(status).toContainText("2 of 3 steps complete");
        if (previewDir) {
          await page.screenshot({
            path: path.join(previewDir, "startup-review-upgrading-desktop.png"),
          });
        }
        await report(null);
        await expect(status).toHaveText("Starting…");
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
        await page.screenshot({
          path: path.join(previewDir, "startup-review-failed-desktop.png"),
        });
      }
      if (mode === "exit after ready") {
        await expect(stat(path.join(root, "unexpected-read"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    };
    await withStartupFixture(root, renderer, run, [
      async () => {
        releaseLoad?.();
        if (app) await closeElectronWithin(app);
      },
      async () => {
        if (vite) await stopProcessGroup(vite);
      },
    ]);
  });
}

test("the grouped production renderer evaluates App only after the connection answers", async () => {
  test.setTimeout(test.info().timeout + RENDERER_BUILD_DEADLINE_MS);
  const root = await mkdtemp(path.join(os.tmpdir(), "startup-production-"));
  const dist = path.join(root, "dist");
  const release = path.join(root, "release");
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  let listener: EphemeralListener<Server> | undefined;
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
  };
  const renderer = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    const file = path.resolve(dist, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(dist + path.sep)) {
      response.writeHead(404).end();
      return;
    }
    void readFile(file).then(
      (body) =>
        response
          .writeHead(200, {
            "content-type": mime[path.extname(file)] ?? "application/octet-stream",
          })
          .end(body),
      () => response.writeHead(404).end(),
    );
  });
  await withCleanup(async () => {
    // The output directory is this test's own, so another Vite command in the
    // workspace is no conflict (`--bypass-lock`, as in the package scripts).
    execFileSync(
      "bun",
      ["x", "vite", "build", "--bypass-lock", "--outDir", dist, "--logLevel", "error"],
      {
        cwd: web,
        env: electronSpecEnvironment(process.env, { ORKESTRATOR_STARTUP_CHUNK_GROUPS: "on" }),
        stdio: "pipe",
        timeout: RENDERER_BUILD_DEADLINE_MS,
      },
    );
    // Hold the real isolated backend before its ready line. After release,
    // exec retains the PID Electron originally spawned and supervises.
    const bun = execFileSync("bun", ["--print", "process.execPath"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(root, "bun"),
      `#!/bin/sh
case "$1" in
  */apps/backend/src/main.ts)
${waitForFileScript(shellWord(release), HELD_BACKEND_LOOKS)} ;;
esac
exec ${shellWord(bun)} "$@"
`,
      { mode: 0o700 },
    );
    listener = await listenEphemeral(renderer);
    const rendererUrl = `http://127.0.0.1:${listener.port}`;
    const profilePath = await initializeProfile(
      resolveRuntimeProfile({
        repositoryRoot: repository,
        requestedId: "electron-startup-production",
        flavor: "agent-test",
        rendererPort: listener.port,
        gatewayPort: 0,
        roots: {
          developmentRoot: path.join(root, "dev"),
          productionDataDir: path.join(root, "production"),
          homeDir: root,
        },
      }),
    );
    const running = await electron.launch({
      executablePath: path.join(desktop, "node_modules/.bin/electron"),
      args: [...ELECTRON_TEST_SWITCHES, path.join(desktop, "dist/electron/main.js")],
      cwd: repository,
      env: electronSpecEnvironment(process.env, {
        HOME: root,
        ELECTRON_DEV: "1",
        VITE_DEV_SERVER_URL: rendererUrl,
        ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
        ORKESTRATOR_CONTROL_MCP_PORT: "0",
        PATH: root + path.delimiter + process.env.PATH,
        ...(process.platform === "darwin" ? { [AGENT_TEST_HIDDEN_WINDOWS_ENV]: "1" } : {}),
      }),
    });
    app = running;
    recordElectronDiagnostics(running);
    dismissStartupDialogs(running);
    const page = await running.firstWindow();
    await expect(page).toHaveURL(/orkestrator-startup=pending/);
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await page.reload();
    await expect(page.locator("[data-startup-frame]").getByRole("status")).toHaveText("Starting…");
    const state = await page.evaluate(async () => {
      return (
        await (
          globalThis as unknown as { orkestrator: { connections: Connections } }
        ).orkestrator.connections.list()
      ).startupState;
    });
    expect(state).toBe("starting");
    const usedScripts = (await page.coverage.stopJSCoverage())
      .filter((entry) => entry.url.startsWith(`${rendererUrl}/assets/`))
      .filter((entry) => entry.functions.some((fn) => fn.ranges.some((range) => range.count > 0)))
      .map((entry) => new URL(entry.url).pathname);
    expect(
      usedScripts.some((file) => /\/assets\/(?:index|startup-shared)-[^/]+\.js$/.test(file)),
    ).toBe(true);
    expect(
      usedScripts.filter((file) =>
        /\/assets\/(?:renderer-entry|startup-app)-[^/]+\.js$/.test(file),
      ),
    ).toEqual([]);
    await expect(page.locator("main")).toHaveCount(0);

    await writeFile(release, "");
    await expect(page.locator("main")).toBeAttached();
    await expect(page.locator("[data-startup-frame]")).toHaveCount(0);
  }, [
    async () => {
      if (app) await closeElectronWithin(app);
    },
    async () => {
      if (!listener) return;
      renderer.closeAllConnections();
      await listener.close();
    },
    () => rm(root, { force: true, recursive: true }),
  ]);
});
