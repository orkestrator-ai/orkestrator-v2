/**
 * Shared set-up for the opt-in terminal specs that run against a disposable
 * `dev:test` fixture profile: `terminal-echo-latency-live.spec.ts` (key to
 * echo) and `terminal-renderer-live.spec.ts` (the WebGL renderer experiment,
 * ui-performance 3004). Profile checks, sign-in, environments and terminal
 * sessions, the startup dialogs, and WebGL context accounting.
 *
 * Nothing here records terminal output, prompts or tokens.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import type { BrowserContext } from "@playwright/test";
import { expect, type Page } from "./browser-test";
import {
  loadRuntimeProfileSync,
  resolveRuntimeProfile,
  statusManifestPath,
} from "../../apps/desktop/electron/runtime-profile";

export type Status = {
  status: string;
  profile: string;
  flavor: string;
  dataDir: string;
  statusPath: string;
  browserUrl: string;
  testProject: string;
  live: Record<string, boolean>;
};
export type Project = { id: string; name: string; localPath: string | null };
export type Environment = { id: string; name: string; status?: string };
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

export function profileRuntime(profile: string) {
  return resolveRuntimeProfile({ repositoryRoot, requestedId: profile, flavor: "agent-test" });
}

/** The profile's status, after checking it is a ready, credential-free fixture profile. */
export function readyProfileStatus(profile: string): Status {
  const command = spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error("The benchmark needs a running fixture profile");
  const status = JSON.parse(command.stdout) as Status;
  expect(status.profile, "dev:status answered for a different profile").toBe(profile);
  expect(status.status, `profile "${profile}" is not running`).toBe("ready");
  const expected = profileRuntime(profile);
  expect(status.flavor).toBe("agent-test");
  expect(status.statusPath).toBe(statusManifestPath(expected));
  expect(status.dataDir).toBe(expected.dataDir);
  expect(status.testProject).toBe(path.join(expected.fixtureDir, "test-project"));
  const gateway = new URL(status.browserUrl);
  expect(gateway.protocol).toBe("http:");
  expect(gateway.hostname).toBe("127.0.0.1");
  for (const service of ["launcher", "vite", "electron", "backend"]) {
    expect(status.live[service], `${service} is running`).toBe(true);
  }
  const config = loadRuntimeProfileSync(path.join(expected.profileRoot, "profile.json"));
  expect(config.id).toBe(status.profile);
  expect(config.dataDir).toBe(status.dataDir);
  expect(config.hostSeedDisabled, "start with --no-host-seed").toBe(true);
  expect(config.credentialSources, "start with --no-agent-credentials").toEqual([]);
  return status;
}

export function mintProfileLoginUrl(profile: string): string {
  // The one-shot login URL is parsed in memory and never copied into output.
  const command = spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error(command.stderr || "dev:login failed");
  const login = JSON.parse(command.stdout) as { loginUrl?: unknown };
  if (typeof login.loginUrl !== "string") throw new Error("dev:login returned no login URL");
  return login.loginUrl;
}

export function bunPath(): string {
  const found = spawnSync("mise", ["which", "bun"], { cwd: repositoryRoot, encoding: "utf8" });
  return found.status === 0 && found.stdout.trim() ? found.stdout.trim() : "bun";
}

export function invokeThrough(page: Page, gatewayUrl: string): Invoke {
  return async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(new URL("/__orkestrator/invoke", gatewayUrl).href, {
      data: { command, args },
    });
    expect(response.ok(), `${command}: HTTP ${response.status()}`).toBe(true);
    return ((await response.json()) as { result: T }).result;
  };
}

/** A started local environment in the fixture project, recorded for clean-up. */
export async function createLocalEnvironment(
  invoke: Invoke,
  fixture: Project,
  name: string,
  createdEnvironments: Environment[],
) {
  const created = await invoke<Environment>("create_environment", {
    projectId: fixture.id,
    name,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  createdEnvironments.push(created);
  await invoke("start_environment", { environmentId: created.id });
  await expect
    .poll(
      async () =>
        (await invoke<Environment>("get_environment", { environmentId: created.id })).status,
      { timeout: 180_000 },
    )
    .toBe("running");
  return invoke<Environment>("get_environment", { environmentId: created.id });
}

/** The backend-owned session behind a terminal key (a tab id, or a key no tab has). */
export async function terminalSession(invoke: Invoke, environmentId: string, key: string) {
  const created = await invoke<{ sessionId: string } | string>("create_local_terminal_session", {
    environmentId,
    cols: 120,
    rows: 30,
    trackEnvironmentActivity: false,
    terminalKey: key,
  });
  const sessionId = typeof created === "string" ? created : created.sessionId;
  await invoke("start_local_terminal_session", { sessionId }).catch(() => undefined);
  return sessionId;
}

export async function terminalWrite(invoke: Invoke, sessionId: string, data: string) {
  const result = await invoke<{ delivered: boolean }>("local_terminal_write", { sessionId, data });
  expect(result.delivered, `PTY write delivered to ${sessionId}`).toBe(true);
}

const STARTUP_BUTTONS = [
  "Continue without Docker",
  "Continue without GitHub CLI",
  "Continue without Claude",
];

/**
 * Answers the startup checks' dialogs (no Docker, GitHub CLI or Claude login
 * here) and expands the fixture project. `namePrefix` is the start of the
 * spec's environment names, whose rows show the sidebar has settled.
 */
export async function dismissStartupDialogs(page: Page, fixtureName: string, namePrefix: string) {
  const expand = page.getByRole("button", { name: `Expand project ${fixtureName}` });
  const dialog = page.getByRole("alertdialog");
  let quietSince = Date.now();
  for (const deadline = Date.now() + 90_000; Date.now() < deadline;) {
    for (const label of STARTUP_BUTTONS) {
      const button = page.getByRole("button", { name: label, exact: true });
      if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => undefined);
    }
    if (await dialog.first().isVisible()) quietSince = Date.now();
    else if (
      !(await expand
        .or(page.getByText(namePrefix, { exact: false }).first())
        .first()
        .isVisible())
    )
      quietSince = Date.now();
    else if (Date.now() - quietSince >= 3_000) break;
    await page.waitForTimeout(200);
  }
  if (await dialog.first().isVisible()) {
    const title = await dialog
      .first()
      .getByRole("heading")
      .first()
      .textContent()
      .catch(() => null);
    throw new Error(`an unexpected dialog stayed open: ${title ?? "(untitled)"}`);
  }
  if (await expand.isVisible()) await expand.click();
}

export async function selectEnvironment(page: Page, environment: Environment) {
  for (const label of STARTUP_BUTTONS) {
    const button = page.getByRole("button", { name: label, exact: true });
    if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => undefined);
  }
  await page.mouse.move(1100, 20);
  await page.getByText(environment.name, { exact: true }).first().click({ timeout: 15_000 });
}

// ---------------------------------------------------------------------------
// WebGL contexts (the renderer experiment)

type WebglWindow = { __echoWebglContexts?: Map<HTMLCanvasElement, WebGLRenderingContext> };

/** Records every WebGL context the context's pages create. */
export async function countWebglContexts(context: BrowserContext) {
  await context.addInitScript(() => {
    const contexts = new Map<HTMLCanvasElement, WebGLRenderingContext>();
    const getContext = HTMLCanvasElement.prototype.getContext as (
      this: HTMLCanvasElement,
      type: string,
      options?: unknown,
    ) => unknown;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      options?: unknown,
    ) {
      const result = getContext.call(this, type, options);
      if (result && (type === "webgl2" || type === "webgl")) {
        contexts.set(this, result as WebGLRenderingContext);
      }
      return result;
    } as typeof HTMLCanvasElement.prototype.getContext;
    Object.assign(window, { __echoWebglContexts: contexts });
  });
}

/**
 * Contexts on connected canvases that are not lost, and the terminal tabs
 * whose element holds one.
 */
export async function webglState(page: Page) {
  return page.evaluate(() => {
    const contexts = (window as WebglWindow).__echoWebglContexts ?? new Map();
    let contextsInUse = 0;
    const tabs: string[] = [];
    for (const [canvas, gl] of contexts) {
      if (!canvas.isConnected || gl.isContextLost()) continue;
      contextsInUse += 1;
      const tab = canvas.closest("[data-terminal-tab-id]")?.getAttribute("data-terminal-tab-id");
      if (tab) tabs.push(tab);
    }
    return { contextsCreated: contexts.size, contextsInUse, tabs };
  });
}

/** The GL implementation Chromium gave the page (GPU or SwiftShader). */
export async function glRenderer(page: Page) {
  return page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return null;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return name;
  });
}

/** Chromium's flags for a GPU WebGL context: headless macOS uses SwiftShader without them. */
export const GPU_WEBGL_LAUNCH_ARGS = process.platform === "darwin" ? ["--use-angle=metal"] : [];
