import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron } from "playwright";
import { backendUpgradeLine } from "@orkestrator/protocol/backend-startup";
import {
  listenEphemeral,
  retryOnAddressInUse,
  type EphemeralListener,
} from "@orkestrator/protocol/testing/ports";
import { initializeProfile } from "../../apps/desktop/scripts/dev/profile-io";
import {
  AGENT_TEST_HIDDEN_WINDOWS_ENV,
  resolveRuntimeProfile,
} from "../../apps/desktop/electron/runtime-profile";
import { ownProcessGroup, stopProcessGroup, withCleanup } from "../process-cleanup";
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

/**
 * Starts the web package's Vite dev server for the startup document. Vite must
 * be given its port (`VITE_DEV_PORT`, with `strictPort`), so the gap between
 * choosing the port and Vite binding it cannot be closed: the port is chosen
 * afresh on every attempt and a port another process takes in that gap costs
 * a retry. The instance header identifies the Vite server for this attempt.
 */
async function startVite(
  profileId: string,
  collision?: { port: number; requestPending: Promise<void> },
): Promise<{ vite: ChildProcess; url: string }> {
  return retryOnAddressInUse(async (attempt) => {
    const firstCollision = attempt === 1 ? collision : undefined;
    // Released before Vite binds it; a loss is retried with a fresh port.
    let port = firstCollision?.port;
    if (port === undefined) {
      const probe = createNetServer();
      port = await new Promise<number>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => resolve((probe.address() as AddressInfo).port));
      });
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
    const instance = randomUUID();
    const url = `http://127.0.0.1:${port}`;
    // In the regression case, let the blocker receive the probe before Vite
    // attempts to bind. The pipe gates the real command without a sleep.
    const viteOptions: SpawnOptions = {
      cwd: web,
      detached: true,
      stdio: [firstCollision ? "pipe" : "ignore", "pipe", "pipe"],
      env: electronSpecEnvironment(process.env, {
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(port),
        VITE_ORKESTRATOR_PROFILE: profileId,
        ORKESTRATOR_RENDERER_INSTANCE: instance,
      }),
    };
    const vite = firstCollision
      ? spawn("sh", ["-c", "read -r start && exec bun run dev"], viteOptions)
      : spawn("bun", ["run", "dev"], viteOptions);
    ownProcessGroup(vite);
    if (firstCollision && vite.stdin) {
      const stdin = vite.stdin;
      // Teardown can close the pipe before the blocker sees the request.
      stdin.on("error", () => abortReadiness());
      void firstCollision.requestPending.then(() => stdin.end("\n"));
    }
    recordProcessOutput("vite", vite);
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8_192);
    };
    vite.stdout?.on("data", keep);
    vite.stderr?.on("data", keep);
    const closed = new Promise<void>((resolve) => vite.once("close", resolve));
    const readiness = new AbortController();
    const abortReadiness = () => readiness.abort();
    let spawnError: Error | undefined;
    vite.once("error", (error) => {
      spawnError = error;
      abortReadiness();
    });
    vite.once("exit", abortReadiness);
    const timer = setTimeout(abortReadiness, 60_000);
    const { signal } = readiness;
    try {
      while (!signal.aborted) {
        const response = await fetch(url, { signal }).catch(() => undefined);
        void response?.body?.cancel().catch(() => undefined);
        if (
          !signal.aborted &&
          response?.ok &&
          response.headers.get("x-orkestrator-renderer-instance") === instance
        ) {
          return { vite, url };
        }
        await delay(100, undefined, { signal }).catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
      vite.off("exit", abortReadiness);
    }
    await stopProcessGroup(vite);
    // The child can exit before the last stderr chunk reaches the parent.
    await closed;
    if (spawnError) throw spawnError;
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
      port: occupied.port,
      requestPending: pending.promise,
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
    execFileSync("bun", ["x", "vite", "build", "--outDir", dist, "--logLevel", "error"], {
      cwd: web,
      env: electronSpecEnvironment(process.env, { ORKESTRATOR_STARTUP_CHUNK_GROUPS: "on" }),
      stdio: "pipe",
      timeout: 60_000,
    });
    // Hold the real isolated backend before its ready line. After release,
    // exec retains the PID Electron originally spawned and supervises.
    const bun = execFileSync("bun", ["--print", "process.execPath"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(root, "bun"),
      `#!/bin/sh
case "$1" in
  */apps/backend/src/main.ts)
    while [ ! -f ${shellWord(release)} ]; do sleep 0.05; done ;;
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
