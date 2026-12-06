import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";
import { initializeProfile, reserveLoopbackPorts } from "../../apps/desktop/scripts/dev/profile-io";
import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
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

test.beforeAll(() => {
  execFileSync("bun", ["scripts/electron-bundle.ts"], { cwd: desktop, stdio: "pipe" });
});

for (const mode of ["start failure", "exit after ready"] as const) {
  test(`the startup document reports a backend ${mode} before Electron quits`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "startup-handoff-"));
    const [vitePort, rendererPort, gatewayPort] = (await reserveLoopbackPorts(3)) as [
      number,
      number,
      number,
    ];
    const viteUrl = `http://127.0.0.1:${vitePort}`;
    const rendererUrl = `http://127.0.0.1:${rendererPort}`;
    const profile = resolveRuntimeProfile({
      repositoryRoot: repository,
      requestedId: "electron-startup-handoff",
      flavor: "agent-test",
      rendererPort,
      gatewayPort,
      roots: {
        developmentRoot: path.join(root, "dev"),
        productionDataDir: path.join(root, "production"),
        homeDir: root,
      },
    });
    const profilePath = await initializeProfile(profile);
    await fakeBackend(root);

    const vite = spawn("bun", ["run", "dev"], {
      cwd: web,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(vitePort),
        VITE_ORKESTRATOR_PROFILE: profile.id,
      },
    });
    ownProcessGroup(vite);
    recordProcessOutput("vite", vite);
    let releaseLoad: (() => void) | undefined;
    const renderer = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", rendererUrl);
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
    let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        renderer.once("error", reject);
        renderer.listen(rendererPort, "127.0.0.1", resolve);
      });
      await expect.poll(async () => (await fetch(viteUrl).catch(() => undefined))?.ok).toBe(true);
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
          return (await window.orkestrator?.connections.list())?.startupState;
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
      await new Promise<void>((resolve) => renderer.close(() => resolve()));
      await stopProcessGroup(vite);
      await rm(root, { force: true, recursive: true });
    }
  });
}
