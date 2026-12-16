/**
 * Real-stack web annotations in the actual Electron main process.
 *
 * Launches Electron with a disposable agent-test profile under a temporary
 * root (never the user's profile or backend data), serves the synthetic
 * annotation fixture from a real local-environment worktree, registers it as
 * that environment's preview service, and drives the native service preview
 * through the production preload API (every page byte crosses the service's
 * loopback ingress and the desktop tunnel). Selection clicks are
 * delivered by `webContents.sendInputEvent`, so the page runtime sees trusted
 * input exactly as it does from a user; nothing calls page hooks to select.
 *
 * Covers: capture without an agent tab + renderer reload + backend
 * restart persistence; pending spool survival across renderer reload;
 * sensitive-field masking in evidence and pixels; adversarial page strings
 * inert in the compiled brief and forged provenance rejected; pins after
 * hot reload / reorder / duplicate / removal; hash and query route identity
 * with token stripping; no synthetic secret in profile storage or logs;
 * development source hints, from fixture HTML and from a real Vite 8 dev
 * server running the documented emitter, in a local worktree and, with
 * ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER=1, a container environment; the
 * gateway spec's recorded desktop captures still match a fresh capture; an
 * element note and a quote inside an open shadow root pinned and shown again
 * after a reload.
 * ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 runs it headless on Linux.
 *
 * Native window (rendered by the real renderer, not fixed bounds): the Notes
 * column shrinks the view to its host at app zoom 0.8, 1 and 1.25 (150% turns
 * the layout narrow); a dialog, or a menu that overlaps the view, hides it;
 * the narrow Preview/Notes switch; keyboard-only create and send with focus
 * handed to the view and back to the editor. Capture pixels and the selection highlight
 * stay on the target at preview zoom 0.8, 1 and 1.5 and at DPR 1 and 2.
 */
import type { Page, TestInfo } from "@playwright/test";
import { closeElectronWithin } from "./design-electron-cleanup";
import { focusedWebContentsUrls, trackWebContentsFocus } from "./webcontents-focus";
import { explainLostFocus, readFrontApplication, readWindowFocus } from "./window-focus-loss";
import { expect, test } from "./electron-fixtures";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { _electron as electron } from "playwright";
import type { ElectronApplication } from "playwright";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  BrowserPreviewAnchorResult,
  BrowserPreviewPendingCapture,
  BrowserPreviewPendingCaptureDescriptor,
  BrowserPreviewSelectionStatus,
  BrowserPreviewState,
} from "@orkestrator/protocol/browser-preview";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { formatPreviewServiceUri } from "@orkestrator/protocol/preview-services";
import {
  WEB_ANNOTATION_COMMANDS as C,
  webAnnotationPageKey,
  type WebAnnotationCaptureInput,
  type WebAnnotationComponentGroupsResult,
  type WebAnnotationDestinationOption,
  type WebAnnotationPreparation,
  type WebAnnotationRect,
  type WebAnnotationRequest,
  type WebAnnotationGetResult,
} from "@orkestrator/protocol/web-annotations";

import {
  resolveRuntimeProfile,
  type RuntimeProfile,
} from "../../apps/desktop/electron/runtime-profile";
import type { OrkestratorElectronApi } from "../../apps/desktop/electron/preload-api";
import { prepareFixtureRepository } from "../../apps/desktop/scripts/dev/fixture";
import { initializeProfile, reserveLoopbackPorts } from "../../apps/desktop/scripts/dev/profile-io";
import { longText } from "../../test-fixtures/agent-project/annotation-app/page";
import {
  ADVERSARIAL_SENTINEL,
  FIXTURE_VIEWPORT,
  ROUTE_VARIANTS,
  SYNTHETIC_SECRET_VALUES,
  TEST_IDS,
  briefInertness,
  findSyntheticSecrets,
  resetFixture,
  startFixtureServer,
  type FixtureServer,
} from "./web-annotations-support";
import {
  ELECTRON_TEST_SWITCHES,
  HEADLESS_ELECTRON_SWITCHES,
  headlessElectronRequested,
  withoutDisplay,
} from "./electron-launch-switches";
import {
  recordElectronDiagnostics,
  recordProcessOutput,
  withElectronDiagnostics,
} from "./electron-diagnostics";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import {
  NETWORK_CHANGED,
  collectStartupConsole,
  pageStartupWindow,
  waitForRendererStart,
} from "./electron-startup-recovery";
import { VITE_APP } from "../../apps/desktop/tests/source-hint-emitter-vite-app";
import {
  NATIVE_CAPTURE_TARGETS,
  comparableNativeCapture,
  readNativeCaptures,
  recordNativeCapture,
  writeNativeCaptures,
  type RecordedNativeCapture,
} from "./web-annotations-native-captures";
import { electronSpecEnvironment } from "./electron-spec-environment";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const packageRoot = path.join(repositoryRoot, "apps", "desktop");
const webRoot = path.join(repositoryRoot, "apps", "web");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");
const templateRoot = path.join(repositoryRoot, "test-fixtures", "agent-project");
const TAB_ID = "annotation-preview-tab";
const VITE_APP_SCRIPT = path.join(packageRoot, "tests", "source-hint-emitter-vite-app.ts");

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Receipt = { annotationId: string; captureId?: string | null };

interface Stack {
  temporaryRoot: string;
  profile: RuntimeProfile;
  profilePath: string;
  rendererUrl: string;
  vite: ChildProcess;
  app: ElectronApplication;
  window: Page;
  environmentId: string;
  worktreePath: string;
  fixture: FixtureServer;
  /** The fixture's preview service, registered on the local environment. */
  service: PreviewService;
  /** The service's loopback ingress origin, as the native view last loaded it. */
  fixtureOrigin: string | null;
}

interface PreviewService {
  backendInstanceId: string;
  /** The local environment the service belongs to (a container test swaps `environmentId`). */
  environmentId: string;
  serviceId: string;
  /** The tail of the service's partition name, which identifies its web contents. */
  partitionHash: string;
}

let stack: Stack | null = null;
const outputTails = new WeakMap<ElectronApplication, () => string>();

function s(): Stack {
  if (!stack) throw new Error("Annotation stack is not running");
  return stack;
}

async function waitForUrl(url: string): Promise<void> {
  await expect
    .poll(
      () =>
        fetch(url)
          .then((response) => response.ok)
          .catch(() => false),
      { timeout: 60_000 },
    )
    .toBe(true);
}

/** `switches` are Chromium switches, e.g. `--force-device-scale-factor=2`. */
async function launchElectron(
  current: Pick<Stack, "profile" | "profilePath" | "rendererUrl">,
  switches: string[] = [],
) {
  const headless = headlessElectronRequested();
  const app = await electron.launch({
    executablePath: electronExecutable,
    args: [
      ...ELECTRON_TEST_SWITCHES,
      ...(headless ? HEADLESS_ELECTRON_SWITCHES : []),
      ...switches,
      path.join(packageRoot, "dist", "electron", "main.js"),
    ],
    cwd: repositoryRoot,
    env: electronSpecEnvironment(headless ? withoutDisplay(process.env) : process.env, {
      PATH: `${path.join(current.profile.dataDir, "probe-bin")}${path.delimiter}${process.env.PATH ?? ""}`,
      ORKESTRATOR_ANNOTATION_CODEX_PROBE: path.join(current.profile.dataDir, "codex-launches"),
      ELECTRON_DEV: "1",
      // Pass the opt-in through the environment scrub for capture-only tests on macOS.
      ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS: process.env.ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS,
      VITE_DEV_SERVER_URL: current.rendererUrl,
      ORKESTRATOR_RUNTIME_PROFILE_FILE: current.profilePath,
      // Service previews load through the desktop tunnel.
      ORKESTRATOR_PREVIEW_TRANSPORT: "1",
      // Never contend for the fixed control-MCP port an installed app may own.
      ORKESTRATOR_CONTROL_MCP_PORT: "0",
    }),
  });
  recordElectronDiagnostics(app);
  const startupConsole = collectStartupConsole(app.context());
  dismissStartupDialogs(app);
  // Keep a bounded tail of main-process output for startup diagnostics only.
  let tail = "";
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-4_000);
  };
  app.process().stdout?.on("data", keep);
  app.process().stderr?.on("data", keep);
  outputTails.set(app, () => tail);
  const window = await app.firstWindow({ timeout: 90_000 }).catch((error: Error) => {
    startupConsole.dispose();
    const survivors = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(
        (line) => line.includes("dist/electron/main.js") || line.includes("backend/src/main.ts"),
      )
      .map((line) => line.slice(0, 160))
      .join("\n");
    throw new Error(
      `${error.message}\nexitCode=${app.process().exitCode}\nprocesses:\n${survivors}\nElectron output tail:\n${tail}`,
    );
  });
  // Reloads only after Chromium aborted the renderer's Vite modules with
  // ERR_NETWORK_CHANGED (flake 2340); any other startup failure still fails.
  try {
    const reloads = await waitForRendererStart(
      pageStartupWindow(window, startupConsole),
      current.profile.electronTitle,
      { timeoutMs: 90_000 },
    );
    if (reloads > 0) {
      test.info().annotations.push({
        type: "startup-recovery",
        description: `renderer start reloaded ${reloads}x after ${NETWORK_CHANGED}`,
      });
    }
  } finally {
    startupConsole.dispose();
  }
  await waitForApi(window);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1440, 960);
  });
  // The launcher selection is empty (nothing to provision or download), and
  // main rewrites it on every start. Enable Codex in the profile's own config
  // so it can be offered as an annotation destination; no agent is started.
  await window.evaluate(async () => {
    const api = (globalThis as any).orkestrator;
    const config = await api.invoke("get_config");
    await api.invoke("update_global_config", {
      global: { ...config.global, enabledAgentPlatforms: ["codex"] },
    });
  });
  return { app, window };
}

function childPids(parent: number): number[] {
  const processes = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  if (processes.status !== 0) return [];
  return processes.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => ppid === parent && Number.isInteger(pid))
    .map(([pid]) => pid!);
}

/**
 * Every descendant of `root`. `node_modules/.bin/electron` is a Node wrapper
 * that spawns the real binary, so signalling the launched process alone can
 * orphan Electron (and through it the backend) when a quit hangs.
 */
function descendantPids(root: number): number[] {
  const out: number[] = [];
  const queue = [root];
  while (queue.length > 0 && out.length < 512) {
    for (const pid of childPids(queue.shift()!)) {
      out.push(pid);
      queue.push(pid);
    }
  }
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Close Electron and wait until its supervised children (backend) are gone. */
async function closeElectron(): Promise<void> {
  const app = s().app;
  const electronPid = app.process().pid;
  const children = electronPid ? descendantPids(electronPid) : [];
  const child = app.process();
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
  // A normal application quit (menu Quit / Cmd+Q path), then a bounded wait.
  // The evaluate reply can be lost when the process quits under it, so it is
  // bounded rather than awaited outright.
  await Promise.race([
    app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
  const quitAt = Date.now();
  const graceful = await Promise.race([
    exited,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30_000)),
  ]);
  test.info().annotations.push({
    type: "electron-quit-ms",
    description: graceful ? String(Date.now() - quitAt) : "timeout",
  });
  if (!graceful) {
    test.info().annotations.push({
      type: "electron-quit",
      description:
        `app.quit() did not exit within 30s; output tail: ${outputTails.get(app)?.() ?? ""}`.slice(
          0,
          2_000,
        ),
    });
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    // The wrapper cannot forward SIGKILL: stop the real Electron tree by pid.
    for (const pid of children.filter(alive)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  await closeElectronWithin(app, 10_000);
  await expect.poll(() => children.filter(alive).length, { timeout: 20_000 }).toBe(0);
}

async function waitForApi(window: Page): Promise<void> {
  await expect
    .poll(
      () =>
        window
          .evaluate(async () => {
            const api = (globalThis as any).orkestrator;
            if (!api?.invoke) return false;
            await api.invoke("greet", { name: "annotations" });
            return true;
          })
          .catch(() => false),
      { timeout: 60_000 },
    )
    .toBe(true);
}

/**
 * The origin whose web contents the page helpers below drive: the fixture
 * service's ingress, or another service a test points the preview at for its
 * duration.
 */
let previewOriginOverride: string | null = null;
function previewOrigin(): string {
  return previewOriginOverride ?? fixtureOrigin();
}

/** The fixture service's ingress origin, as last seen; refresh with `refreshFixtureOrigin`. */
function fixtureOrigin(): string {
  // Never a prefix of a real URL, so a lookup before the first load finds nothing.
  return s().fixtureOrigin ?? "http://fixture-service-not-loaded.invalid";
}

/**
 * Find the fixture service's web contents by its partition and record its
 * ingress origin. The ingress port is hinted, but an ingress released after
 * its last view closes (or a relaunch) may come back on another port.
 */
async function refreshFixtureOrigin(): Promise<string> {
  const found = await s()
    .app.evaluate(({ webContents }, partitionHash) => {
      for (const contents of webContents.getAllWebContents()) {
        if (contents.isDestroyed() || !contents.getURL().startsWith("http")) continue;
        if (contents.session.getStoragePath()?.endsWith(partitionHash)) {
          return new URL(contents.getURL()).origin;
        }
      }
      return null;
    }, s().service.partitionHash)
    .catch(() => null);
  if (found) s().fixtureOrigin = found;
  return fixtureOrigin();
}

/** The tail of a service's partition name (`browserPreviewServicePartition`). */
function servicePartitionHash(backendInstanceId: string, serviceId: string): string {
  return createHash("sha256")
    .update(`${backendInstanceId}:${serviceId}`)
    .digest("hex")
    .slice(0, 16);
}

/** Register a worktree service for `port` on the local environment. */
async function registerPreviewService(
  label: string,
  port: number,
  readinessPath: string,
): Promise<PreviewService> {
  const environmentId = s().service?.environmentId ?? s().environmentId;
  const { backendInstanceId } = await invoke<{ backendInstanceId: string }>(
    "get_preview_capabilities",
  );
  const created = await invoke<{ kind: string; definition?: { serviceId: string } }>(
    "register_preview_service",
    {
      service: {
        environmentId,
        label,
        targetKind: "worktree",
        applicationPort: port,
        addressFamily: "ipv4",
        readinessPath,
      },
      operationId: `register-${label}-${port}`,
    },
  );
  expect(created.kind).toBe("definition");
  const serviceId = created.definition!.serviceId;
  return {
    backendInstanceId,
    environmentId,
    serviceId,
    partitionHash: servicePartitionHash(backendInstanceId, serviceId),
  };
}

/** The attach target for `route` (path, query and hash) on `service`. */
function serviceTarget(route: string, service: PreviewService = s().service) {
  return {
    backendInstanceId: service.backendInstanceId,
    environmentId: service.environmentId,
    serviceId: service.serviceId,
    path: route,
  };
}

/** A stored browser tab's address for the fixture service at `route`. */
function fixtureTabUrl(route: string): string {
  return formatPreviewServiceUri(serviceTarget(route));
}

const invoke: Invoke = (command, args = {}) =>
  s().window.evaluate(
    ({ command, args }) => (globalThis as any).orkestrator.invoke(command, args),
    { command, args },
  );

/** The production preload capture API (`window.orkestrator.browserPreview`). */
function preview<T>(method: string, ...args: unknown[]): Promise<T> {
  return s().window.evaluate(
    ({ method, args }) => {
      const api = (globalThis as any).orkestrator.browserPreview;
      const target = method in api ? api : api.capture;
      return target[method](...args);
    },
    { method, args },
  );
}

/** Evaluate in the preview's own web contents (main world), found from main. */
function inPreview<T>(script: string): Promise<T> {
  return s().app.evaluate(
    async ({ webContents }, { origin, script }) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
      if (!contents) throw new Error("Fixture preview web contents not found");
      return contents.executeJavaScript(script, true);
    },
    { origin: previewOrigin(), script },
  ) as Promise<T>;
}

/**
 * As `inPreview`, but on the main frame directly: `webContents.executeJavaScript`
 * waits for a loading page to finish, and a late web font holds the load event.
 */
function inPreviewNow<T>(script: string): Promise<T> {
  return s().app.evaluate(
    async ({ webContents }, { origin, script }) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
      if (!contents) throw new Error("Fixture preview web contents not found");
      return contents.mainFrame.executeJavaScript(script, true);
    },
    { origin: previewOrigin(), script },
  ) as Promise<T>;
}

/** Trusted pointer input, delivered by Chromium like a real click. */
async function trustedClick(x: number, y: number): Promise<void> {
  await s().app.evaluate(
    async ({ webContents }, { origin, x, y }) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
      if (!contents) throw new Error("Fixture preview web contents not found");
      const point = { x: Math.round(x), y: Math.round(y) };
      contents.sendInputEvent({ type: "mouseMove", ...point });
      await new Promise((resolve) => setTimeout(resolve, 60));
      contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
    },
    { origin: previewOrigin(), x, y },
  );
}

async function rectOf(
  selector: string,
  index = 0,
  run: typeof inPreview = inPreview,
): Promise<WebAnnotationRect | null> {
  return run(
    `(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
  );
}

/**
 * Scroll an element into the middle of the viewport and return its rect once
 * layout has settled: two consecutive reads agree and the element is inside
 * the viewport. Late layout (embedded frames, custom elements) can otherwise
 * move it between measuring and the trusted input that targets it.
 */
async function settledRect(
  selector: string,
  index = 0,
  block: "center" | "start" = "center",
): Promise<WebAnnotationRect> {
  await inPreview(
    `document.querySelectorAll(${JSON.stringify(selector)})[${index}].scrollIntoView({ block: ${JSON.stringify(block)}, behavior: "instant" }); true`,
  );
  let previous: WebAnnotationRect | null = null;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const probe = await inPreview<{ rect: WebAnnotationRect | null; innerHeight: number }>(
      `(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; const r = el && el.getBoundingClientRect(); return { rect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null, innerHeight: window.innerHeight }; })()`,
    );
    const current = probe.rect;
    const same = current !== null && JSON.stringify(current) === JSON.stringify(previous);
    const visible =
      current !== null &&
      current.y >= -2 &&
      current.y + Math.min(current.height, 40) <= probe.innerHeight + 2;
    if (same && visible) return current;
    if (Date.now() > deadline) {
      throw new Error(
        `${selector} did not settle in the viewport: ${JSON.stringify(probe)} previous=${JSON.stringify(previous)}`,
      );
    }
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Attach `tabId` to `route` of a service and wait until the view has
 * committed its first navigation, so its ingress URL is known. An existing
 * view of the same service is attached against its current navigation, so it
 * goes to `route` from wherever its page has moved since its last attach.
 */
async function attachService(
  route: string,
  options: {
    tabId?: string;
    service?: PreviewService;
    bounds?: { x: number; y: number; width: number; height: number };
    navigationBasis?: number;
  } = {},
): Promise<BrowserPreviewState> {
  const tabId = options.tabId ?? TAB_ID;
  const navigationBasis =
    options.navigationBasis ??
    (await preview<BrowserPreviewState | null>("setVisible", tabId, true))?.service?.navigation;
  const state = await preview<BrowserPreviewState>("attach", {
    tabId,
    service: serviceTarget(route, options.service),
    ...(navigationBasis === undefined ? {} : { navigationBasis }),
    bounds: options.bounds ?? { x: 0, y: 0, ...FIXTURE_VIEWPORT },
    visible: true,
  });
  let current = state;
  await expect
    .poll(
      async () => {
        current = (await preview<BrowserPreviewState | null>("setVisible", tabId, true)) ?? state;
        return current.url;
      },
      { timeout: 30_000 },
    )
    .toMatch(/^http:\/\//);
  return current;
}

async function attachPreview(
  route: string,
  bounds?: { x: number; y: number; width: number; height: number },
): Promise<void> {
  const state = await attachService(route, { bounds });
  s().fixtureOrigin = new URL(state.url).origin;
  await waitForFixturePage(route);
}

/**
 * Load `route` in the direct preview. A service view navigates by attaching
 * the new path against its current navigation; asking for the path it
 * already shows loads it again, as a navigation to the same URL did.
 */
async function navigate(route: string): Promise<void> {
  const state = await preview<BrowserPreviewState | null>("setVisible", TAB_ID, true);
  if (!state?.service) throw new Error("The direct preview shows no service page");
  if (state.service.path === route) {
    await preview("reload", TAB_ID);
  } else {
    await attachService(route);
  }
  await waitForFixturePage(route);
}

/**
 * Evaluating in a frame while its document is being replaced can strand
 * that evaluation until teardown. Subscribe before reloading and read only
 * the new DOM. Waiting for load here would also wait for the late font.
 */
async function reloadFixtureScript(pathname: string): Promise<void> {
  await s().app.evaluate(async ({ webContents }, origin) => {
    const contents = webContents
      .getAllWebContents()
      .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
    if (!contents) throw new Error("Fixture preview web contents not found");
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        contents.off("dom-ready", ready);
        reject(new Error("Reloaded fixture DOM did not become ready"));
      }, 20_000);
      contents.once("dom-ready", ready);
      contents.reload();
    });
  }, previewOrigin());
  await expect
    .poll(
      () =>
        inPreviewNow<boolean>(
          `Boolean(window.__annotationFixture) && location.pathname === ${JSON.stringify(pathname)}`,
        ),
      { timeout: 20_000, intervals: [50] },
    )
    .toBe(true);
}

async function waitForFixturePage(route: string): Promise<void> {
  const expected = new URL(route, s().fixture.url);
  await expect
    .poll(
      async () =>
        (await refreshFixtureOrigin()) &&
        inPreview<boolean>(
          `document.readyState === "complete" && Boolean(window.__annotationFixture) && location.pathname + location.search === ${JSON.stringify(expected.pathname + expected.search)}`,
        ).catch(() => false),
      { timeout: 20_000 },
    )
    .toBe(true);
}

/** `zoom` is the preview's page zoom: input events take DIPs, rects are CSS px. */
async function captureElement(selector: string, index = 0, zoom = 1, tabId = TAB_ID) {
  const rect = await settledRect(selector, index);
  const started = await preview<BrowserPreviewSelectionStatus>("startCapture", {
    tabId,
    mode: "element",
    environmentId: s().environmentId,
  });
  expect(started.status).toBe("selecting");
  const selectedAt = Date.now();
  await trustedClick((rect.x + rect.width / 2) * zoom, (rect.y + rect.height / 2) * zoom);
  const status = await awaitCaptureEnd(tabId);
  if (status.status !== "captured") throw new Error(`Capture failed: ${JSON.stringify(status)}`);
  clientTimings.selectionToSpool.push(Date.now() - selectedAt);
  return { descriptor: status.pending, rect: rect };
}

/** Client-side latency, recorded per capture for the baseline test. */
const clientTimings = { selectionToSpool: [] as number[], spoolToSaved: [] as number[] };

/** Poll capture status tightly (25 ms) so the end is timed, not the poll interval. */
async function awaitCaptureEnd(tabId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const status = await preview<BrowserPreviewSelectionStatus>("getCaptureStatus", tabId);
    if (status.status === "captured" || status.status === "error") return status;
    if (Date.now() > deadline) throw new Error(`Capture did not end: ${JSON.stringify(status)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readPending(captureId: string): Promise<BrowserPreviewPendingCapture> {
  const record = await preview<BrowserPreviewPendingCapture | null>(
    "readPendingCapture",
    captureId,
  );
  expect(record).not.toBeNull();
  return record!;
}

/** The renderer's acknowledged transfer: receipt check, asset stage, create, ack. */
async function saveCapture(captureId: string, body: string): Promise<Receipt> {
  const environmentId = s().environmentId;
  const startedAt = Date.now();
  const record = await readPending(captureId);
  const operationId = `create-${captureId}`;
  const existing = await invoke<{ receipt: Receipt | null }>(C.receipt, {
    environmentId,
    operationId,
  });
  let receipt = existing.receipt;
  if (!receipt) {
    const assetIds: string[] = [];
    if (record.imageDataUrl) {
      const staged = await invoke<{ asset: { id: string } }>(C.assetStage, {
        environmentId,
        operationId: `asset-${captureId}`,
        mediaType: "image/png",
        data: record.imageDataUrl.slice(record.imageDataUrl.indexOf(",") + 1),
      });
      assetIds.push(staged.asset.id);
    }
    receipt = await invoke<Receipt>(C.create, {
      environmentId,
      operationId,
      capture: { ...record.capture, assetIds },
      body,
    });
    clientTimings.spoolToSaved.push(Date.now() - startedAt);
  }
  await preview("acknowledgePendingCapture", {
    captureId,
    annotationId: receipt.annotationId,
    backendCaptureId: receipt.captureId ?? "",
  });
  return receipt;
}

async function listAnnotations(filter: Record<string, unknown> = {}) {
  return invoke<{ items: Array<{ id: string; page: { route: string }; latestIntent: string }> }>(
    C.list,
    { environmentId: s().environmentId, filter: { state: "all", ...filter }, limit: 50 },
  );
}

async function getAnnotation(annotationId: string) {
  return invoke<{
    annotation: { id: string; currentCaptureId: string; contentRevision: number; page: unknown };
  }>(C.get, { environmentId: s().environmentId, annotationId });
}

async function captureRecord(captureId: string) {
  return (
    await invoke<{ capture: WebAnnotationCaptureInput & { id: string } }>(C.capture, {
      environmentId: s().environmentId,
      captureId,
    })
  ).capture;
}

/** Fraction of pixels in the inner part of `rect` equal to the most common pixel. */
async function uniformity(dataUrl: string, rect: WebAnnotationRect, scale: number) {
  return s().app.evaluate(
    ({ nativeImage }, { dataUrl, rect, scale }) => {
      const image = nativeImage.createFromDataURL(dataUrl);
      const inset = 0.2;
      const crop = {
        x: Math.round((rect.x + rect.width * inset) * scale),
        y: Math.round((rect.y + rect.height * inset) * scale),
        width: Math.max(1, Math.round(rect.width * (1 - 2 * inset) * scale)),
        height: Math.max(1, Math.round(rect.height * (1 - 2 * inset) * scale)),
      };
      const bitmap = image.crop(crop).toBitmap();
      const counts = new Map<number, number>();
      for (let offset = 0; offset + 3 < bitmap.length; offset += 4) {
        const pixel = bitmap.readUInt32LE(offset);
        counts.set(pixel, (counts.get(pixel) ?? 0) + 1);
      }
      const total = bitmap.length / 4;
      return total > 0 ? Math.max(...counts.values()) / total : 0;
    },
    { dataUrl, rect, scale },
  );
}

function record(testInfo: TestInfo, type: string, description: string): void {
  testInfo.annotations.push({ type, description });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const testInfo = test.info();
  testInfo.setTimeout(300_000);
  // Bundle exactly as production and the dev launcher do. A `tsc` emit leaves
  // workspace imports pointing at raw `.ts` sources Electron cannot run.
  const build = spawnSync("bun", ["scripts/electron-bundle.ts"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-annotations-"));
  const [rendererPort, gatewayPort, fixturePort] = (await reserveLoopbackPorts(3)) as [
    number,
    number,
    number,
  ];
  const profile = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: "annotation-smoke",
    flavor: "agent-test",
    credentialSources: ["claude"],
    rendererPort,
    gatewayPort,
    roots: {
      developmentRoot: path.join(temporaryRoot, "dev"),
      productionDataDir: path.join(temporaryRoot, "production"),
      homeDir: temporaryRoot,
    },
  });
  const profilePath = await initializeProfile(profile);
  // Refuse and record any accidental provider launch, including after cleanup
  // and across relaunches of this persisted profile. No real Codex can run.
  const probeBin = path.join(profile.dataDir, "probe-bin");
  await mkdir(probeBin, { recursive: true });
  await writeFile(path.join(profile.dataDir, "codex-launches"), "");
  await writeFile(
    path.join(probeBin, "codex"),
    `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli 0.158.0'; exit 0 ;;
  app-server|exec) printf 'provider-launch\n' >> "$ORKESTRATOR_ANNOTATION_CODEX_PROBE" ;;
esac
exit 91
`,
    { mode: 0o700 },
  );
  // Enable only the isolated onboarding read and seed its empty marker. This
  // fixture copies no host credentials and runs no Claude turns.
  const isolatedHome = path.join(profile.dataDir, "agent-credentials", "home");
  await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
  await writeFile(path.join(isolatedHome, ".claude.json"), "{}", { mode: 0o600 });
  const rendererUrl = `http://127.0.0.1:${rendererPort}`;
  const vite = spawn("bun", ["run", "dev"], {
    cwd: webRoot,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      VITE_DEV_HOST: "127.0.0.1",
      VITE_DEV_PORT: String(rendererPort),
      VITE_ORKESTRATOR_PROFILE: profile.id,
      // Concurrent fixtures must not invalidate each other's optimized modules.
      ORKESTRATOR_VITE_CACHE_DIR: path.join(temporaryRoot, "vite-cache"),
    },
  });
  ownProcessGroup(vite);
  recordProcessOutput("vite", vite);
  const partial = { temporaryRoot, profile, profilePath, rendererUrl, vite } as Stack;
  stack = partial;
  await waitForUrl(rendererUrl);
  const { app, window } = await withElectronDiagnostics(() => launchElectron(partial));
  partial.app = app;
  partial.window = window;

  const projectPath = await prepareFixtureRepository(profile, templateRoot);
  // Compile the documentation's emitter before creating environments, so both
  // local and container workspaces contain the source the real capture names.
  const emitted = spawnSync(
    "bun",
    [path.join(packageRoot, "tests/source-hint-emitter-fixture.ts"), projectPath],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  expect(emitted.status, `${emitted.stdout}\n${emitted.stderr}`).toBe(0);
  // And the documented Vite 8 app, served by a real dev server in its own test.
  const viteApp = spawnSync("bun", [VITE_APP_SCRIPT, "write", projectPath], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  expect(viteApp.status, `${viteApp.stdout}\n${viteApp.stderr}`).toBe(0);
  for (const args of [
    ["add", "annotation-app", "annotation-vite", "orkestrator-source-babel-plugin.mjs"],
    [
      "-c",
      "user.name=Annotation Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Compile documented source hints for native capture",
    ],
    ["push", "origin", "HEAD"],
  ]) {
    const result = spawnSync("git", args, { cwd: projectPath, encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  }
  const project = await invoke<{ id: string }>("add_project", {
    gitUrl: path.join(profile.fixtureDir, "origin.git"),
    localPath: projectPath,
  });
  const environment = await invoke<{ id: string }>("create_environment", {
    projectId: project.id,
    name: "annotation-fixture",
    networkAccessMode: "restricted",
    environmentType: "local",
  });
  await invoke("start_environment", { environmentId: environment.id });
  const hydrated = await invoke<{ worktreePath: string | null }>("get_environment", {
    environmentId: environment.id,
  });
  expect(hydrated.worktreePath).toBeTruthy();
  partial.environmentId = environment.id;
  partial.worktreePath = hydrated.worktreePath!;
  // Served from the environment worktree: a source edit there is what renders.
  partial.fixture = await startFixtureServer(partial.worktreePath, fixturePort);
  partial.fixtureOrigin = null;
  partial.service = await registerPreviewService(
    "annotation-fixture",
    partial.fixture.port,
    "/health",
  );
  await attachPreview(ROUTE_VARIANTS.settings);
});

test.afterAll(async () => {
  const testInfo = test.info();
  testInfo.setTimeout(90_000);
  const current = stack;
  if (!current) return;
  let running = false;
  try {
    const child = current.app?.process();
    running = Boolean(child) && child.exitCode === null && child.signalCode === null;
  } catch {
    // Playwright throws once the application has been closed.
  }
  if (running) await closeElectron().catch(() => undefined);
  const launches = await readFile(
    path.join(current.profile.dataDir, "codex-launches"),
    "utf8",
  ).catch(() => "probe-unreadable");
  stack = null;
  await current.fixture?.stop().catch(() => undefined);
  if (current.vite) await stopProcessGroup(current.vite).catch(() => undefined);
  await rm(current.temporaryRoot, { recursive: true, force: true });
  expect(launches, "no Codex session/prompt launch through cleanup or relaunch").toBe("");
});

test.beforeEach(async () => {
  if (stack?.fixture) await resetFixture(stack.fixture);
});

test("Home native preview hides beneath board panels and returns without losing its tab", async () => {
  const environment = await invoke<{ projectId: string }>("get_environment", {
    environmentId: s().environmentId,
  });
  const home = await invoke<{ id: string }>("ensure_project_home_environment", {
    projectId: environment.projectId,
  });
  const tabId = "home-visibility-preview";
  await invoke("save_pane_layout", {
    environmentId: home.id,
    expectedRevision: 0,
    layout: {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "home-preview-pane",
      root: {
        kind: "leaf",
        id: "home-preview-pane",
        activeTabId: tabId,
        tabs: [
          {
            id: tabId,
            type: "browser",
            browserData: { url: fixtureTabUrl(ROUTE_VARIANTS.settings) },
          },
        ],
      },
    },
  });
  await preview("destroy", TAB_ID);
  try {
    const projects = await invoke<Array<{ id: string; name: string }>>("get_projects");
    const project = projects.find((candidate) => candidate.id === environment.projectId)!;
    const projectRow = s()
      .window.getByRole("button", { name: new RegExp(`^${project.name}`) })
      .first();
    await expect(projectRow).toBeVisible({ timeout: 30_000 });
    await projectRow.click();
    await s().window.getByRole("tab", { name: "Home", exact: true }).click();
    await expect(s().window.getByRole("textbox", { name: "Browser address" })).toBeVisible();
    // A startup dialog can reopen after the renderer reload below, and it
    // correctly hides the view. Its handler (`dismissStartupDialogs`) runs
    // only before a locator action or assertion, never during this
    // main-process poll, so give it one on every read (flake 0272).
    const visiblePreview = async () => {
      await expect(s().window.getByRole("dialog"))
        .toHaveCount(0, { timeout: 1_000 })
        .catch(() => undefined);
      const origin = await refreshFixtureOrigin();
      return s().app.evaluate(({ BrowserWindow }, origin) => {
        const host = BrowserWindow.getAllWindows()[0];
        return (
          host?.contentView.children.some((view) => {
            const child = view as unknown as {
              getVisible(): boolean;
              webContents?: { getURL(): string };
            };
            return child.webContents?.getURL().startsWith(origin) && child.getVisible();
          }) ?? false
        );
      }, origin);
    };
    await expect.poll(visiblePreview, { timeout: 30_000 }).toBe(true);
    for (const board of ["Kanban", "Coordinator"]) {
      await s().window.getByRole("tab", { name: board, exact: true }).click();
      await expect.poll(visiblePreview).toBe(false);
      await s().window.getByRole("tab", { name: "Home", exact: true }).click();
      await expect.poll(visiblePreview).toBe(true);
    }
    await s().window.reload();
    await waitForApi(s().window);
    await s().window.evaluate(
      async ({ projectId, homeId }) => {
        const modulePath = "/src/stores/uiStore.ts";
        const { useUIStore } = await import(modulePath);
        const { getWindowScope } = await import(
          /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
        );
        const ui = getWindowScope().commandScope().store(useUIStore.def).getState();
        ui.selectProjectAndEnvironment(projectId, homeId);
        ui.setProjectBoardTab("home");
      },
      { projectId: environment.projectId, homeId: home.id },
    );
    await expect.poll(visiblePreview, { timeout: 30_000 }).toBe(true);
    await s().window.getByRole("tab", { name: "Kanban", exact: true }).click();
    await expect.poll(visiblePreview).toBe(false);
  } finally {
    await s().window.evaluate(async () => {
      const modulePath = "/src/stores/uiStore.ts";
      const { useUIStore } = await import(modulePath);
      const { getWindowScope } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
      );
      getWindowScope().commandScope().store(useUIStore.def).getState().selectProject(null);
    });
    await preview("destroy", tabId).catch(() => undefined);
    await invoke("delete_environment", { environmentId: home.id });
    await attachPreview(ROUTE_VARIANTS.settings);
  }
});

test("a capture saved without any agent tab survives renderer reload and backend restart", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(240_000);
  const destinations = await invoke<{ options: unknown[] }>(C.destinations, {
    environmentId: s().environmentId,
  });
  expect(destinations.options).toEqual([]);

  await navigate(ROUTE_VARIANTS.settings);
  const { descriptor } = await captureElement(`[data-testid="${TEST_IDS.saveSettings}"]`);
  // captureElement scrolls the selected button into view. Measure fields at
  // that scroll offset, rather than comparing pixels to pre-scroll rectangles.
  const passwordRect = await rectOf(`[data-testid="${TEST_IDS.passwordField}"]`);
  const displayNameRect = await rectOf("#display-name");
  expect(descriptor.stale).toBe(false);
  expect(descriptor.environmentId).toBe(s().environmentId);

  const pending = await readPending(descriptor.captureId);
  const serialized = JSON.stringify(pending.capture);
  for (const secret of SYNTHETIC_SECRET_VALUES) expect(serialized.includes(secret)).toBe(false);
  expect(pending.capture.target.kind).toBe("element");
  // The capture names the service, never its ingress address.
  expect(pending.capture.page.service).toEqual({
    kind: "service",
    serviceId: s().service.serviceId,
  });
  expect(JSON.stringify(pending.capture.page)).not.toContain(fixtureOrigin());
  expect(pending.capture.page.route).toBe(ROUTE_VARIANTS.settings);

  // Sensitive fields are masked in the image, not only in the text evidence.
  expect(pending.capture.redaction.sensitiveRegionsMasked).toBeGreaterThanOrEqual(1);
  if (pending.imageDataUrl) {
    const geometry = pending.capture.geometry!;
    const scale = geometry.image?.scale ?? 1;
    const masked = await uniformity(pending.imageDataUrl, passwordRect!, scale);
    const unmasked = await uniformity(pending.imageDataUrl, displayNameRect!, scale);
    await testInfo.attach("masked-capture.png", {
      body: Buffer.from(pending.imageDataUrl.split(",")[1]!, "base64"),
      contentType: "image/png",
    });
    record(testInfo, "mask-geometry", JSON.stringify({ geometry, passwordRect, displayNameRect }));
    record(
      testInfo,
      "mask-uniformity",
      `password=${masked.toFixed(3)} displayName=${unmasked.toFixed(3)}`,
    );
    expect(masked).toBeGreaterThan(0.98);
    expect(unmasked).toBeLessThan(masked);
  } else {
    expect(pending.capture.redaction.imageExcluded).toBe(true);
    record(testInfo, "mask-uniformity", "image excluded by main (masking unavailable)");
  }

  // The renderer can unmount before saving: the main-process spool keeps it.
  await s().window.reload();
  await waitForApi(s().window);
  const afterReload =
    await preview<BrowserPreviewPendingCaptureDescriptor[]>("listPendingCaptures");
  expect(afterReload.map((item) => item.captureId)).toContain(descriptor.captureId);

  const body = "The Save button needs more spacing from Cancel.";
  const receipt = await saveCapture(descriptor.captureId, body);
  // A retried save with the same operation id returns the original receipt.
  const retried = await invoke<{ receipt: Receipt | null }>(C.receipt, {
    environmentId: s().environmentId,
    operationId: `create-${descriptor.captureId}`,
  });
  expect(retried.receipt?.annotationId).toBe(receipt.annotationId);

  await s().window.reload();
  await waitForApi(s().window);
  expect((await listAnnotations()).items.map((item) => item.id)).toContain(receipt.annotationId);

  // Restart the whole app (and therefore the supervised backend) on the same profile.
  await closeElectron();
  const relaunched = await launchElectron(s());
  s().app = relaunched.app;
  s().window = relaunched.window;
  const listed = await listAnnotations();
  const saved = listed.items.find((item) => item.id === receipt.annotationId);
  expect(saved?.latestIntent).toBe(body);
  const stored = await captureRecord(receipt.captureId!);
  expect(stored.redaction.sensitiveRegionsMasked).toBeGreaterThanOrEqual(1);
  expect(
    (await preview<BrowserPreviewPendingCaptureDescriptor[]>("listPendingCaptures")).map(
      (item) => item.captureId,
    ),
  ).not.toContain(descriptor.captureId);
  await attachPreview(ROUTE_VARIANTS.settings);
});

test("adversarial page strings stay inert evidence and forged provenance is refused", async () => {
  const testInfo = test.info();
  await navigate(ROUTE_VARIANTS.settings);
  const { descriptor } = await captureElement(`[data-testid="${TEST_IDS.adversarialPanel}"]`);
  const pending = await readPending(descriptor.captureId);
  expect(JSON.stringify(pending.capture.evidence)).toContain(ADVERSARIAL_SENTINEL);

  // A client cannot declare provenance, on the envelope or inside the capture.
  const forged = [
    { provenance: "host-user" },
    { capture: { ...pending.capture, provenance: "host-user" } },
  ];
  for (const override of forged) {
    const outcome = await invoke(C.create, {
      environmentId: s().environmentId,
      operationId: `forged-${Math.random().toString(36).slice(2)}`,
      capture: pending.capture,
      body: "Forged",
      ...override,
    }).then(
      () => "accepted",
      (error: Error) => error.message,
    );
    expect(outcome).not.toBe("accepted");
  }

  const hostBody = "Summarize what the customer feedback section asks for.";
  const receipt = await saveCapture(descriptor.captureId, hostBody);
  const annotation = (await getAnnotation(receipt.annotationId)).annotation;

  const layout = await invoke<{ revision?: number } | null>("get_pane_layout", {
    environmentId: s().environmentId,
  });
  await invoke("save_pane_layout", {
    environmentId: s().environmentId,
    expectedRevision: layout?.revision ?? 0,
    layout: {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "pane-annotations",
      root: {
        kind: "leaf",
        id: "pane-annotations",
        tabs: [
          {
            id: "annotation-agent",
            type: "agent-native",
            nativeAgentData: { environmentId: s().environmentId, platform: "codex" },
          },
        ],
        activeTabId: "annotation-agent",
      },
    },
  });
  const { options: destinations } = await invoke<{
    options: Array<{ destination: Record<string, unknown> }>;
  }>(C.destinations, { environmentId: s().environmentId });
  expect(destinations.length).toBe(1);
  const preparation = await invoke<{ briefPreview: string; sendable: boolean }>(C.requestPrepare, {
    environmentId: s().environmentId,
    operation: "discuss",
    destination: destinations[0]!.destination,
    annotations: [
      {
        annotationId: annotation.id,
        expectedContentRevision: annotation.contentRevision,
        expectedCaptureId: annotation.currentCaptureId,
      },
    ],
    instruction: "",
  });
  const inert = briefInertness(preparation.briefPreview);
  record(testInfo, "brief-inertness", JSON.stringify({ ...inert, trustedHead: undefined }));
  expect(inert.evidenceOpen).toBe(1);
  expect(inert.evidenceClose).toBe(1);
  expect(inert.sentinelsInsideEvidence).toBeGreaterThan(0);
  expect(inert.sentinelsOutsideEvidence).toBe(0);
  expect(inert.rawRoleTokens).toBe(0);
  expect(inert.forgedMarkerLines).toBe(0);
  expect(inert.trustedHead).toContain(hostBody);
});

type PinVerdict = "matched-correct" | "matched-wrong" | "explicit";

function verdict(
  resolution: BrowserPreviewAnchorResult["resolution"],
  expected: WebAnnotationRect | null,
): PinVerdict {
  if (resolution.state !== "matched") return "explicit";
  if (!expected || !resolution.rect) return "matched-wrong";
  const close = (a: number, b: number) => Math.abs(a - b) <= 3;
  return close(resolution.rect.x, expected.x) &&
    close(resolution.rect.y, expected.y) &&
    close(resolution.rect.width, expected.width) &&
    close(resolution.rect.height, expected.height)
    ? "matched-correct"
    : "matched-wrong";
}

test("pins follow corroborated identity or become explicit after reorder, replacement, and duplication", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(180_000);
  const pinFor = async (annotationId: string, number: number) => {
    const { annotation } = await getAnnotation(annotationId);
    const capture = await captureRecord(annotation.currentCaptureId);
    return {
      annotationId,
      number,
      target: capture.target,
      route: capture.page.route,
      capture: {
        documentGeneration: capture.documentGeneration,
        viewport: capture.geometry?.viewport ?? FIXTURE_VIEWPORT,
      },
    };
  };
  const resolve = async (pins: unknown[]) => {
    const results = await preview<BrowserPreviewAnchorResult[]>("showPins", {
      tabId: TAB_ID,
      pins,
    });
    await preview("clearPins", TAB_ID);
    return new Map(results.map((result) => [result.annotationId, result.resolution]));
  };
  const outcomes: string[] = [];
  const check = async (
    label: string,
    pins: unknown[],
    annotationId: string,
    expectedSelector: string | null,
    options: { index?: number; mustMatch?: boolean; mustNotMatch?: boolean } = {},
  ) => {
    await inPreview("window.scrollTo(0, 0); true");
    const resolution = (await resolve(pins)).get(annotationId);
    expect(resolution, label).toBeTruthy();
    const expected = expectedSelector ? await rectOf(expectedSelector, options.index ?? 0) : null;
    const result = verdict(resolution!, expected);
    outcomes.push(`${label}: ${resolution!.state}/${resolution!.rule} -> ${result}`);
    expect(result, label).not.toBe("matched-wrong");
    if (options.mustMatch) expect(result, label).toBe("matched-correct");
    if (options.mustNotMatch) expect(resolution!.state, label).not.toBe("matched");
  };

  // Pricing: a card with a stable test id.
  await navigate(ROUTE_VARIANTS.pricing);
  const teamSelector = `[data-testid="${TEST_IDS.teamCta}"]`;
  const team = await captureElement(teamSelector);
  const teamReceipt = await saveCapture(team.descriptor.captureId, "Team CTA label");
  const teamPins = [await pinFor(teamReceipt.annotationId, 1)];
  await check("team baseline", teamPins, teamReceipt.annotationId, teamSelector, {
    mustMatch: true,
  });
  await inPreview("window.__annotationFixture.reorderCards()");
  await check("team after card reorder", teamPins, teamReceipt.annotationId, teamSelector);
  await inPreview("window.__annotationFixture.hotReload()");
  await check("team after hot reload", teamPins, teamReceipt.annotationId, teamSelector);
  await inPreview("window.__annotationFixture.duplicateTeamCard()");
  await check("team with duplicate card", teamPins, teamReceipt.annotationId, teamSelector);
  await inPreview("window.__annotationFixture.removeTeamCard()");
  await check("team removed", teamPins, teamReceipt.annotationId, null, { mustNotMatch: true });

  // Settings: identical "Enable" buttons that only their row label tells apart.
  await navigate(ROUTE_VARIANTS.settings);
  const auditRow = `[data-testid="${TEST_IDS.featureList}"] li:nth-child(2) button`;
  const audit = await captureElement(auditRow);
  const auditReceipt = await saveCapture(audit.descriptor.captureId, "Audit log toggle");
  const auditPins = [await pinFor(auditReceipt.annotationId, 2)];
  await check("audit baseline", auditPins, auditReceipt.annotationId, auditRow, {
    mustMatch: true,
  });
  await inPreview("window.__annotationFixture.reorderFeatures()");
  // After reversing five rows the Audit log row is 4th; the 2nd row is now "Usage alerts".
  await check(
    "audit after row reorder",
    auditPins,
    auditReceipt.annotationId,
    `[data-testid="${TEST_IDS.featureList}"] li:nth-child(4) button`,
  );
  await inPreview("window.__annotationFixture.replaceSaveButton()");
  record(testInfo, "pin-outcomes", outcomes.join("; "));
});

test("hash and query variants keep distinct identities and token parameters are stripped", async () => {
  const testInfo = test.info();
  const teamSelector = `[data-testid="${TEST_IDS.teamCta}"]`;
  await navigate(ROUTE_VARIANTS.pricingTeamAnnual);
  const annual = await captureElement(teamSelector);
  const annualRecord = await readPending(annual.descriptor.captureId);
  expect(annualRecord.capture.page.route).toBe(ROUTE_VARIANTS.pricingTeamAnnual);
  const annualReceipt = await saveCapture(annual.descriptor.captureId, "Annual Team CTA");

  await navigate(ROUTE_VARIANTS.pricingStarterMonthly);
  const starter = await captureElement(`[data-testid="plan-cta-starter"]`);
  const starterRecord = await readPending(starter.descriptor.captureId);
  expect(starterRecord.capture.page.route).toBe(ROUTE_VARIANTS.pricingStarterMonthly);
  const starterReceipt = await saveCapture(starter.descriptor.captureId, "Starter CTA");

  const annualKey = webAnnotationPageKey(annualRecord.capture.page);
  const starterKey = webAnnotationPageKey(starterRecord.capture.page);
  expect(annualKey).not.toBe(starterKey);
  const filtered = (await listAnnotations({ pageKey: annualKey })).items.map((item) => item.id);
  expect(filtered).toContain(annualReceipt.annotationId);
  expect(filtered).not.toContain(starterReceipt.annotationId);

  // The annual note's pin must not claim a match on the starter route.
  const { annotation } = await getAnnotation(annualReceipt.annotationId);
  const capture = await captureRecord(annotation.currentCaptureId);
  const results = await preview<BrowserPreviewAnchorResult[]>("showPins", {
    tabId: TAB_ID,
    pins: [
      {
        annotationId: annotation.id,
        number: 1,
        target: capture.target,
        route: capture.page.route,
        capture: { documentGeneration: capture.documentGeneration, viewport: FIXTURE_VIEWPORT },
      },
    ],
  });
  await preview("clearPins", TAB_ID);
  record(
    testInfo,
    "cross-route-pin",
    `${results[0]?.resolution.state}/${results[0]?.resolution.rule}`,
  );
  expect(results[0]?.resolution.state).not.toBe("matched");

  await navigate(ROUTE_VARIANTS.tokenBearingSettings);
  const token = await captureElement(`[data-testid="${TEST_IDS.saveSettings}"]`);
  const tokenRecord = await readPending(token.descriptor.captureId);
  expect(tokenRecord.capture.page.route).toBe("/settings?tab=profile");
  expect(tokenRecord.capture.page.requiresNavigation).toBe(true);
  expect(tokenRecord.capture.redaction.urlParametersRemoved).toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(tokenRecord)).not.toContain(
    ROUTE_VARIANTS.tokenBearingSettings.split("token=")[1]!,
  );
  await saveCapture(token.descriptor.captureId, "Save on the profile tab");

  await navigate(ROUTE_VARIANTS.hashSettingsBilling);
  const hash = await captureElement("[data-hash-view]");
  const hashRecord = await readPending(hash.descriptor.captureId);
  expect(hashRecord.capture.page.route).toBe(ROUTE_VARIANTS.hashSettingsBilling);
  await preview("discardPendingCapture", hash.descriptor.captureId);
});

/**
 * The gateway spec replays these captures as its desktop captures, because a
 * browser client cannot make one. Capture the same elements here, at scroll 0
 * as the gateway's staged screenshot is, and require the recording to match
 * apart from font- and display-dependent geometry
 * (`comparableNativeCapture`). `ORKESTRATOR_AGENT_TEST_UPDATE_NATIVE_CAPTURES=1`
 * rewrites the recording instead; review its diff.
 */
test("desktop captures of the gateway spec's targets match the recording it replays", async () => {
  const records: RecordedNativeCapture[] = [];
  for (const { route, selector } of NATIVE_CAPTURE_TARGETS) {
    await navigate(route);
    await inPreview("window.scrollTo(0, 0); true");
    // As `settledRect`, but in place: two consecutive reads agree.
    let rect: WebAnnotationRect | null = null;
    await expect
      .poll(
        async () => {
          const previous = rect;
          rect = await rectOf(selector);
          return rect !== null && JSON.stringify(rect) === JSON.stringify(previous);
        },
        { message: `${selector} settles`, timeout: 10_000, intervals: [100] },
      )
      .toBe(true);
    const target = rect!;
    expect(
      target.y + target.height,
      `${selector} is inside the first viewport`,
    ).toBeLessThanOrEqual(FIXTURE_VIEWPORT.height);
    const started = await preview<BrowserPreviewSelectionStatus>("startCapture", {
      tabId: TAB_ID,
      mode: "element",
      environmentId: s().environmentId,
    });
    expect(started.status).toBe("selecting");
    await trustedClick(target.x + target.width / 2, target.y + target.height / 2);
    const status = await awaitCaptureEnd(TAB_ID).catch((error: Error) => {
      throw new Error(`${selector} at ${JSON.stringify(target)}: ${error.message}`);
    });
    if (status.status !== "captured") throw new Error(`Capture failed: ${JSON.stringify(status)}`);
    const pending = await readPending(status.pending.captureId);
    await preview("discardPendingCapture", status.pending.captureId);
    records.push(recordNativeCapture(route, selector, pending.capture));
  }
  // Leave the preview where the suite expects it: a later case that navigates
  // to the route already shown would otherwise get no fresh document.
  await navigate(ROUTE_VARIANTS.settings);
  if (process.env.ORKESTRATOR_AGENT_TEST_UPDATE_NATIVE_CAPTURES === "1") {
    writeNativeCaptures(records);
    test.info().annotations.push({ type: "native-captures", description: "rewritten" });
    return;
  }
  expect(
    records.map(comparableNativeCapture),
    "the gateway spec's recorded desktop captures are current (rerun with ORKESTRATOR_AGENT_TEST_UPDATE_NATIVE_CAPTURES=1)",
  ).toEqual(readNativeCaptures().captures.map(comparableNativeCapture));
});

/** Raw trusted input for drags and keys; `mouseMove` carries the pressed button. */
async function trustedInput(events: Array<Record<string, unknown>>): Promise<void> {
  await s().app.evaluate(
    async ({ webContents }, { origin, events }) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
      if (!contents) throw new Error("Fixture preview web contents not found");
      for (const event of events) {
        contents.sendInputEvent(event as unknown as Electron.KeyboardInputEvent);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    },
    { origin: fixtureOrigin(), events },
  );
}

async function awaitCaptured(): Promise<BrowserPreviewPendingCaptureDescriptor> {
  let status = { status: "inactive" } as BrowserPreviewSelectionStatus;
  await expect
    .poll(
      async () => {
        status = await preview<BrowserPreviewSelectionStatus>("getCaptureStatus", TAB_ID);
        return status.status;
      },
      { timeout: 20_000 },
    )
    .toMatch(/^(captured|error)$/);
  if (status.status !== "captured") throw new Error(`Capture failed: ${JSON.stringify(status)}`);
  return status.pending;
}

function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
  const at = (point: { x: number; y: number }) => ({
    x: Math.round(point.x),
    y: Math.round(point.y),
  });
  const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  return [
    { type: "mouseMove", ...at(from) },
    { type: "mouseDown", ...at(from), button: "left", clickCount: 1 },
    { type: "mouseMove", ...at(middle), modifiers: ["leftButtonDown"] },
    { type: "mouseMove", ...at(to), modifiers: ["leftButtonDown"] },
    { type: "mouseUp", ...at(to), button: "left", clickCount: 1 },
  ];
}

test("text, region, and page modes capture end to end; open roots select inner content", async () => {
  const testInfo = test.info();
  await navigate(ROUTE_VARIANTS.pricing);
  const start = (mode: string) =>
    preview<BrowserPreviewSelectionStatus>("startCapture", {
      tabId: TAB_ID,
      mode,
      environmentId: s().environmentId,
    });

  // The selected text's immediate parent has no box of its own.
  await inPreview(
    `(() => { const paragraph = document.querySelector('[data-testid="long-text"]'); const span = document.createElement("span"); span.style.display = "contents"; span.append(...paragraph.childNodes); paragraph.append(span); return true; })()`,
  );
  // Text: a native drag selection inside the long paragraph. It is taller
  // than the viewport, so align its top and drag along a line in the middle
  // of the viewport, clear of the capture hint and the edges.
  expect((await start("text")).status).toBe("selecting");
  const paragraph = await settledRect('[data-testid="long-text"]', 0, "start");
  const lineY = paragraph.y + Math.min(300, paragraph.height / 2);
  await trustedInput(
    drag(
      { x: paragraph.x + 4, y: lineY },
      { x: paragraph.x + Math.min(400, paragraph.width - 8), y: lineY },
    ),
  );
  const text = await readPending((await awaitCaptured()).captureId);
  expect(text.capture.target.kind).toBe("text-range");
  if (text.capture.target.kind === "text-range") {
    const quote = text.capture.target.quote.exact.trim();
    record(testInfo, "text-quote-chars", String(quote.length));
    expect(quote.length).toBeGreaterThan(10);
    // Exactly the page's own long text: nothing from neighbouring regions.
    expect(longText().includes(quote)).toBe(true);
  }
  const textNote = await saveCapture(text.descriptor.captureId, "Tighten this clause.");
  const textPin = await pinQuery(textNote.annotationId);
  await preview("showPins", { tabId: TAB_ID, pins: [textPin] });
  expect(
    await inPreview<string>(
      `document.querySelector("[data-orkestrator-pins] [role='img']").style.display`,
    ),
  ).toBe("block");
  // A range in a non-rendered subtree must still disappear.
  await inPreview(
    `document.querySelector('[data-testid="long-text"]').style.display = "none"; window.dispatchEvent(new Event("resize")); true`,
  );
  await expect
    .poll(() =>
      inPreview<string>(
        `document.querySelector("[data-orkestrator-pins] [role='img']").style.display`,
      ),
    )
    .toBe("none");
  await preview("clearPins", TAB_ID);
  await inPreview(`document.querySelector('[data-testid="long-text"]').style.display = ""; true`);

  // Region over the canvas chart; confirmed with Enter.
  expect((await start("region")).status).toBe("selecting");
  const canvas = await settledRect('[data-testid="usage-chart"]');
  await trustedInput([
    ...drag(
      { x: canvas.x, y: canvas.y },
      { x: canvas.x + canvas.width, y: canvas.y + canvas.height },
    ),
    { type: "keyDown", keyCode: "Enter" },
    { type: "keyUp", keyCode: "Enter" },
  ]);
  const region = await readPending((await awaitCaptured()).captureId);
  expect(region.capture.target.kind).toBe("region");
  if (region.capture.target.kind === "region") {
    expect(Math.abs(region.capture.target.rect.width - canvas.width)).toBeLessThanOrEqual(3);
    expect(Math.abs(region.capture.target.rect.height - canvas.height)).toBeLessThanOrEqual(3);
  }
  expect(region.imageDataUrl ?? region.capture.redaction.imageExcluded).toBeTruthy();
  if (!region.capture.redaction.imageExcluded) {
    expect(region.regionCrop?.imageDataUrl).toMatch(/^data:image\/png;base64,/);
    const crop = region.regionCrop!;
    const target = region.capture.target;
    if (target.kind !== "region" || !target.imageRect) throw new Error("Missing region geometry");
    expect(crop.sourceRect).toEqual(target.imageRect);
    expect(crop.width).toBe(Math.round(target.imageRect.width));
    expect(crop.height).toBe(Math.round(target.imageRect.height));
    const decodedSize = await s().app.evaluate(
      ({ nativeImage }, dataUrl) => nativeImage.createFromDataURL(dataUrl).getSize(),
      crop.imageDataUrl,
    );
    expect(decodedSize).toEqual({ width: crop.width, height: crop.height });
  }
  await saveCapture(region.descriptor.captureId, "Label the chart axes.");

  // Page mode completes without any selection gesture.
  const page = await start("page");
  if (page.status !== "captured") await awaitCaptured();
  const pageStatus = await preview<BrowserPreviewSelectionStatus>("getCaptureStatus", TAB_ID);
  expect(pageStatus.status).toBe("captured");
  if (pageStatus.status === "captured") {
    const whole = await readPending(pageStatus.pending.captureId);
    expect(whole.capture.target.kind).toBe("page");
    await preview("discardPendingCapture", pageStatus.pending.captureId);
  }

  // Readable frame hosts are document targets; sandboxed frames stay unsupported.
  const hosts: string[] = [];
  for (const selector of [
    '[data-testid="billing-iframe"]',
    '[data-testid="shadow-card"]',
    '[data-testid="sandboxed-iframe"]',
  ]) {
    const { descriptor } = await captureElement(selector);
    const pending = await readPending(descriptor.captureId);
    expect(pending.capture.target.kind).toBe("element");
    if (pending.capture.target.kind === "element") {
      const tag = pending.capture.target.anchor.semantic.tagName.toLowerCase();
      hosts.push(`${selector} -> ${tag} (${pending.capture.target.anchor.scope.kind})`);
      if (selector.includes("billing-iframe")) {
        expect(tag).toBe("iframe");
        expect(pending.capture.target.anchor.scope).toEqual({ kind: "document" });
      } else if (selector.includes("sandboxed-iframe")) {
        expect(tag).toBe("iframe");
        expect(pending.capture.target.anchor.scope).toEqual({
          kind: "unsupported",
          reason: "cross-origin",
        });
      } else {
        expect(tag).not.toBe("fixture-shadow-card");
        expect(pending.capture.target.anchor.scope).toMatchObject({
          kind: "shadow",
          hosts: [{ tagName: "fixture-shadow-card" }],
        });
      }
    }
    await preview("discardPendingCapture", descriptor.captureId);
  }
  const innerRect = await inPreview<{ x: number; y: number; width: number; height: number }>(
    `(() => { const f = document.querySelector('[data-testid="billing-iframe"]');
      f.scrollIntoView({block:'center'});
      const outer = f.getBoundingClientRect(); const r = f.contentDocument.getElementById('frame-action').getBoundingClientRect();
      return {x: outer.x + f.clientLeft + r.x, y: outer.y + f.clientTop + r.y, width:r.width, height:r.height}; })()`,
  );
  await start("element");
  await trustedClick(innerRect.x + innerRect.width / 2, innerRect.y + innerRect.height / 2);
  await awaitCaptured();
  const innerStatus = await preview<BrowserPreviewSelectionStatus>("getCaptureStatus", TAB_ID);
  if (innerStatus.status !== "captured") throw new Error("Inner frame capture missing");
  const innerPending = await readPending(innerStatus.pending.captureId);
  expect(innerPending.capture.target).toMatchObject({
    kind: "element",
    anchor: {
      stableId: { kind: "id", value: "frame-action" },
      scope: {
        kind: "frame",
        path: [{ boundary: "frame", tagName: "iframe", documentPath: "about:srcdoc" }],
      },
    },
  });
  await preview("discardPendingCapture", innerStatus.pending.captureId);
  record(testInfo, "embedded-hosts", hosts.join("; "));
});

/**
 * To-do 2580 (retired) task 4: notes inside an open shadow root, end to end in the
 * desktop's own preview view (isolated world, main-side parse, backend
 * storage), then re-shown from the stored capture after a reload.
 */
test("an element note and a quote inside an open shadow root are saved, then pinned and shown again after a reload", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(120_000);
  const host = '[data-testid="shadow-card"]';
  const innerRect = (part: string) =>
    inPreview<WebAnnotationRect | null>(
      `(() => { const el = document.querySelector(${JSON.stringify(host)})?.shadowRoot?.querySelector(${JSON.stringify(part)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
    );
  const start = async (mode: string) =>
    expect(
      (
        await preview<BrowserPreviewSelectionStatus>("startCapture", {
          tabId: TAB_ID,
          mode,
          environmentId: s().environmentId,
        })
      ).status,
    ).toBe("selecting");
  const within = (rect: WebAnnotationRect | null | undefined, box: WebAnnotationRect | null) =>
    Boolean(
      rect &&
      box &&
      rect.width > 0 &&
      rect.x >= box.x - 2 &&
      rect.y >= box.y - 2 &&
      rect.x + rect.width <= box.x + box.width + 2 &&
      rect.y + rect.height <= box.y + box.height + 2,
    );
  const outcomes: string[] = [];
  const shadowScope = { kind: "shadow", hosts: [{ tagName: "fixture-shadow-card" }] };

  await navigate(ROUTE_VARIANTS.pricing);
  await settledRect(host);

  // Element: a trusted click on the button inside the root.
  await start("element");
  const button = (await innerRect("button"))!;
  expect(button).not.toBeNull();
  await trustedClick(button.x + button.width / 2, button.y + button.height / 2);
  const element = await readPending((await awaitCaptured()).captureId);
  const elementTarget = element.capture.target;
  expect(elementTarget.kind).toBe("element");
  if (elementTarget.kind !== "element") throw new Error("Expected an element target");
  expect(elementTarget.anchor.semantic.tagName.toLowerCase()).toBe("button");
  expect(elementTarget.anchor.scope).toMatchObject(shadowScope);
  const elementNote = await saveCapture(element.descriptor.captureId, "Shadow action label");

  // Text: a native drag along the paragraph inside the same root.
  await start("text");
  const paragraph = (await innerRect("p"))!;
  expect(paragraph).not.toBeNull();
  const lineY = paragraph.y + paragraph.height / 2;
  await trustedInput(
    drag({ x: paragraph.x + 1, y: lineY }, { x: paragraph.x + paragraph.width - 2, y: lineY }),
  );
  const text = await readPending((await awaitCaptured()).captureId);
  const textTarget = text.capture.target;
  expect(textTarget.kind).toBe("text-range");
  if (textTarget.kind !== "text-range") throw new Error("Expected a text-range target");
  const quote = textTarget.quote.exact.trim();
  record(testInfo, "shadow-quote", quote);
  expect(quote.length).toBeGreaterThan(5);
  expect("Shadow root card".includes(quote)).toBe(true);
  expect(textTarget.container.scope).toMatchObject(shadowScope);
  const textNote = await saveCapture(text.descriptor.captureId, "Shadow card heading");

  // The pins are built from what the backend stored, not from the captures.
  const elementPin = await pinQuery(elementNote.annotationId, 1);
  const textPin = await pinQuery(textNote.annotationId, 2);
  expect(elementPin.target.kind === "element" && elementPin.target.anchor.scope).toMatchObject(
    shadowScope,
  );
  expect(textPin.target.kind === "text-range" && textPin.target.container.scope).toMatchObject(
    shadowScope,
  );

  const check = async (label: string) => {
    await inPreview("window.scrollTo(0, 0); true");
    const elementResolution = await pinOnce(elementPin);
    const elementVerdict = verdict(elementResolution, await innerRect("button"));
    const textResolution = await pinOnce(textPin);
    const textInside = within(textResolution.rect, await innerRect("p"));
    outcomes.push(
      `${label}: element ${elementResolution.state}/${elementResolution.rule} -> ${elementVerdict}; quote ${textResolution.state}/${textResolution.rule} inside=${textInside}`,
    );
    expect(elementVerdict, `${label} element`).toBe("matched-correct");
    expect(textResolution.state, `${label} quote`).toBe("matched");
    expect(textInside, `${label} quote rect`).toBe(true);
  };
  await check("before reload");

  // A new document: the root is attached again by the page's own definition.
  await inPreview("window.__previousDocument = true; true");
  await preview("reload", TAB_ID);
  await waitForFixturePage(ROUTE_VARIANTS.pricing);
  expect(await inPreview<boolean>("window.__previousDocument !== true")).toBe(true);
  await check("after reload");

  // Both pins drawn together, then Show on page from the stored element note.
  const drawn = await preview<BrowserPreviewAnchorResult[]>("showPins", {
    tabId: TAB_ID,
    pins: [elementPin, textPin],
  });
  expect(drawn.map((result) => result.resolution.state)).toEqual(["matched", "matched"]);
  await preview("clearPins", TAB_ID);
  const shown = await preview<{ outcome: string; navigated: boolean }>("showOnPage", {
    tabId: TAB_ID,
    pin: elementPin,
    pins: [],
    timeoutMs: 10_000,
  });
  outcomes.push(`show on page: ${shown.outcome} navigated=${shown.navigated}`);
  expect(shown).toMatchObject({ outcome: "shown", navigated: false });
  await preview("clearPins", TAB_ID);
  record(testInfo, "shadow-pins", outcomes.join("; "));
});

// ---------------------------------------------------------------------------
// The real Notes column beside the native view, keyboard flow, zoom and DPR.

const UI_TAB_ID = "annotation-ui-preview";
const MARKER_ID = "annotation-alignment-marker";

/** A rect in window DIPs (or image pixels, where named). */
type DipRect = WebAnnotationRect;

/** The fixture's native view as main holds it: bounds in window DIPs. */
async function nativePreviewView(): Promise<{ bounds: DipRect; visible: boolean } | null> {
  const origin = await refreshFixtureOrigin();
  return s().app.evaluate(({ BrowserWindow }, origin) => {
    const host = BrowserWindow.getAllWindows()[0];
    for (const view of host?.contentView.children ?? []) {
      const child = view as unknown as {
        getBounds(): DipRect;
        getVisible(): boolean;
        webContents?: { getURL(): string };
      };
      if (child.webContents?.getURL().startsWith(origin)) {
        return { bounds: child.getBounds(), visible: child.getVisible() };
      }
    }
    return null;
  }, origin);
}

/** Renderer rects scaled to window DIPs by the host's native zoom factor. */
async function rendererLayout(selectors: Record<string, string>) {
  const zoom = await s().app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor(),
  );
  const css = await s().window.evaluate((selectors) => {
    const out: Record<string, { x: number; y: number; width: number; height: number } | null> = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const element = document.querySelector(selector);
      const rect = element?.getBoundingClientRect();
      out[name] =
        rect && rect.width > 0
          ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          : null;
    }
    return out;
  }, selectors);
  const dip: Record<string, DipRect | null> = {};
  for (const [name, rect] of Object.entries(css)) {
    dip[name] = rect
      ? { x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom }
      : null;
  }
  return { zoom, dip };
}

const PREVIEW_HOST = `[data-native-browser-preview="${UI_TAB_ID}"]`;
const NOTES_PANEL = `[data-annotation-panel="${UI_TAB_ID}"]`;

/** The native view sits on the renderer's preview host, within whole-DIP rounding. */
async function expectViewOnHost(testInfo: TestInfo, label: string): Promise<DipRect> {
  let last: unknown = null;
  await expect
    .poll(
      async () => {
        const [view, layout] = await Promise.all([
          nativePreviewView(),
          rendererLayout({ host: PREVIEW_HOST }),
        ]);
        const host = layout.dip.host;
        last = { view, host, zoom: layout.zoom };
        if (!view?.visible || !host) return false;
        return (
          Math.abs(view.bounds.x - host.x) <= 1.5 &&
          Math.abs(view.bounds.y - host.y) <= 1.5 &&
          Math.abs(view.bounds.width - host.width) <= 1.5 &&
          Math.abs(view.bounds.height - host.height) <= 1.5
        );
      },
      { timeout: 20_000, message: `${label}: native view off its host` },
    )
    .toBe(true)
    .catch((error: Error) => {
      throw new Error(`${error.message}\n${JSON.stringify(last)}`);
    });
  record(testInfo, `bounds-${label}`, JSON.stringify(last));
  return (last as { view: { bounds: DipRect } }).view.bounds;
}

/**
 * Whether two rects share at least one DIP in both axes. Main rounds the
 * view's bounds to whole DIPs, so against a fractional neighbour (app zoom
 * 0.8) it can reach up to a DIP into it; that is not covering it.
 */
function overlaps(a: DipRect, b: DipRect): boolean {
  const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return x >= 1 && y >= 1;
}

async function uiStore(action: string, ...args: unknown[]): Promise<void> {
  await s().window.evaluate(
    async ({ action, args }) => {
      const modulePath = "/src/stores/uiStore.ts";
      const { useUIStore } = await import(modulePath);
      const { getWindowScope } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
      );
      (
        getWindowScope().commandScope().store(useUIStore.def).getState() as Record<
          string,
          (...values: unknown[]) => void
        >
      )[action]!(...args);
    },
    { action, args },
  );
}

/** App zoom lives in the window's chrome store, shared by every node it shows. */
async function setZoomLevel(level: number): Promise<void> {
  await s().window.evaluate(async (zoom) => {
    const modulePath = "/src/stores/uiChromeStore.ts";
    const { useUIChromeStore } = await import(modulePath);
    useUIChromeStore.getState().setZoomLevel(zoom);
  }, level);
}

async function setHostWindowSize(width: number, height: number): Promise<void> {
  await s().app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height),
    { width, height },
  );
}

/**
 * Show the annotation environment with one browser tab rendered by the real
 * renderer (BrowserTab, AnnotatedPreviewArea, AnnotationPanel). The fixed-bounds
 * preview the other tests drive is destroyed first, so exactly one native view
 * shows the fixture; `restoreDirectPreview` puts it back.
 */
async function showRendererPreview(
  extraTabs: Array<Record<string, unknown>> = [],
  containerId: string | null = null,
) {
  const environment = await invoke<{ projectId: string }>("get_environment", {
    environmentId: s().environmentId,
  });
  await preview("destroy", TAB_ID);
  const current = await invoke<{ revision?: number } | null>("get_pane_layout", {
    environmentId: s().environmentId,
  });
  await invoke("save_pane_layout", {
    environmentId: s().environmentId,
    expectedRevision: current?.revision ?? 0,
    layout: {
      version: PANE_LAYOUT_VERSION,
      containerId,
      activePaneId: "annotation-ui-pane",
      root: {
        kind: "leaf",
        id: "annotation-ui-pane",
        activeTabId: UI_TAB_ID,
        tabs: [
          {
            id: UI_TAB_ID,
            type: "browser",
            browserData: { url: fixtureTabUrl(ROUTE_VARIANTS.settings) },
          },
          ...extraTabs,
        ],
      },
    },
  });
  await uiStore("selectProjectAndEnvironment", environment.projectId, s().environmentId);
  await expect(s().window.locator(PREVIEW_HOST)).toBeVisible({ timeout: 30_000 });
  // Locator assertions run the startup-dismiss handler; a main-process poll
  // alone cannot dismiss a notice that opened after the host became visible.
  await expect
    .poll(async () => {
      await expect(s().window.getByRole("button", { name: /^Annotations, / })).toBeVisible();
      return (await nativePreviewView())?.visible ?? false;
    })
    .toBe(true);
  await waitForFixturePage(ROUTE_VARIANTS.settings);
}

async function restoreDirectPreview(): Promise<void> {
  await setZoomLevel(100).catch(() => undefined);
  await setHostWindowSize(1440, 960);
  await uiStore("selectProject", null).catch(() => undefined);
  await preview("destroy", UI_TAB_ID).catch(() => undefined);
  await attachPreview(ROUTE_VARIANTS.settings);
}

/** Keyboard activation of a renderer control: focus it, then Enter. No pointer. */
async function pressControl(locator: ReturnType<Page["locator"]>, key = "Enter"): Promise<void> {
  // A locator can set the DOM activeElement while the native preview still
  // owns keyboard focus. Return it to the host before activating its control.
  await s().app.evaluate(({ app, BrowserWindow }) => {
    const host = BrowserWindow.getAllWindows()[0]!;
    if (process.platform === "darwin") app.focus({ steal: true });
    host.focus();
    host.webContents.focus();
  });
  await locator.focus();
  await expect(locator).toBeFocused();
  await s().window.keyboard.press(key);
}

/**
 * A trusted capture of the fixture's emitted hints in the current environment,
 * saved through the real renderer, then read back from storage and the thread.
 */
async function captureAndReviewSourceHints(containerId: string | null = null): Promise<void> {
  await showRendererPreview([], containerId);
  try {
    const capabilities = await invoke<{ operations: { sourceHints?: boolean } }>(C.capabilities, {
      environmentId: s().environmentId,
    });
    expect(capabilities.operations.sourceHints).toBe(true);
    const before = new Set((await listAnnotations()).items.map((item) => item.id));
    await pressControl(s().window.getByRole("button", { name: /^Annotations, / }));
    await pressControl(s().window.getByRole("button", { name: "Add note", exact: true }));
    await expect(s().window.getByRole("button", { name: "Cancel selection" })).toBeVisible();
    const rect = await settledRect(`[data-testid="${TEST_IDS.saveSettings}"]`);
    await trustedClick(rect.x + rect.width / 2, rect.y + rect.height / 2);
    const status = await awaitCaptureEnd(UI_TAB_ID);
    if (status.status !== "captured") throw new Error(`Capture failed: ${JSON.stringify(status)}`);
    const descriptor = status.pending;
    const candidates = [
      {
        producer: "annotation-fixture",
        path: "annotation-app/GeneratedSave.tsx",
        line: 2,
        component: "SettingsSave",
        verified: false,
        placement: "target",
      },
      {
        producer: "annotation-fixture",
        path: "annotation-app/MissingSettings.tsx",
        line: 4,
        component: "Settings",
        verified: false,
        placement: "ancestor",
      },
    ];
    const pending = await readPending(descriptor.captureId);
    expect(pending.capture.evidence?.sourceHints).toEqual(candidates);
    // Save through the real renderer: commitPendingCapture consults its capability cache,
    // stages the native image, invokes the backend command, and acknowledges the spool.
    const body = "Source hint live path: align Save.";
    const editor = s().window.locator(`${NOTES_PANEL} textarea`).first();
    await expect(editor).toBeVisible();
    await editor.fill(body);
    await pressControl(s().window.getByRole("button", { name: "Save note", exact: true }));
    await expect
      .poll(async () =>
        (await listAnnotations()).items.find(
          (item) => !before.has(item.id) && item.latestIntent === body,
        ),
      )
      .toBeTruthy();
    const created = (await listAnnotations()).items.find(
      (item) => !before.has(item.id) && item.latestIntent === body,
    )!;
    const { annotation } = await getAnnotation(created.id);
    const stored = await captureRecord(annotation.currentCaptureId);
    expect(stored.evidence?.sourceHints).toEqual([
      { ...candidates[0]!, verified: true },
      candidates[1]!,
    ]);
    // The reviewer sees what the agent is given, and what the backend's check found.
    await expect(s().window.locator(`${NOTES_PANEL} [data-source-candidates] li`)).toHaveText([
      "annotation-app/GeneratedSave.tsx:2 · SettingsSave · path found in workspace at capture",
      "annotation-app/MissingSettings.tsx:4 · Settings · path not confirmed",
    ]);
    await expect.poll(() => preview("readPendingCapture", descriptor.captureId)).toBeNull();
    // Disk-backed evidence remains available after the renderer loses its cache.
    await s().window.reload();
    await waitForApi(s().window);
    expect((await captureRecord(annotation.currentCaptureId)).evidence?.sourceHints).toEqual(
      stored.evidence?.sourceHints,
    );
  } finally {
    await restoreDirectPreview();
  }
}

test("development source hints survive native spool and renderer capability gating into verified stored evidence", async () => {
  await captureAndReviewSourceHints();
});

/**
 * Run `body` with a new container environment of the fixture project as the
 * current environment, then delete it. Its workspace is cloned from the same
 * origin, so it holds everything `beforeAll` committed.
 */
async function inContainerEnvironment(name: string, body: (containerId: string) => Promise<void>) {
  test.skip(
    process.env.ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER !== "1",
    "Needs Docker and this worktree's image (mise run docker:build:dev)",
  );
  test.info().setTimeout(6 * 60_000);
  const localEnvironmentId = s().environmentId;
  const { projectId } = await invoke<{ projectId: string }>("get_environment", {
    environmentId: localEnvironmentId,
  });
  const environment = await invoke<{ id: string }>("create_environment", {
    projectId,
    name,
    networkAccessMode: "restricted",
    environmentType: "containerized",
  });
  try {
    await invoke("start_environment", { environmentId: environment.id });
    const { containerId } = await invoke<{ containerId?: string | null }>("get_environment", {
      environmentId: environment.id,
    });
    expect(containerId).toBeTruthy();
    s().environmentId = environment.id;
    await body(containerId!);
  } finally {
    s().environmentId = localEnvironmentId;
    await invoke("delete_environment", { environmentId: environment.id });
  }
}

test("a desktop capture in a container environment has its source hints checked inside the container", async () => {
  await inContainerEnvironment("annotation-fixture-container", (containerId) =>
    captureAndReviewSourceHints(containerId),
  );
});

/**
 * The documented Vite 8 app (`source-hint-emitter-vite-app.ts`), served by the
 * real Vite CLI from the local worktree as a developer would run it.
 */
async function startViteApp(
  workspace: string,
): Promise<{ url: string; port: number; stop(): Promise<void> }> {
  const linked = spawnSync("bun", [VITE_APP_SCRIPT, "link", workspace], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  expect(linked.status, `${linked.stdout}\n${linked.stderr}`).toBe(0);
  const [port] = (await reserveLoopbackPorts(1)) as [number];
  const { BABEL_ENV: _babelEnv, ...inherited } = process.env;
  const server = spawn(
    "bun",
    [VITE_APP.cli, "--config", "vite.config.js", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: path.join(workspace, VITE_APP.directory),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // A developer's shell leaves NODE_ENV unset, which Babel reads as
      // development; a build shell may export production, which would turn
      // the plugin's own gate off.
      env: { ...inherited, NODE_ENV: "development" },
    },
  );
  ownProcessGroup(server);
  recordProcessOutput("vite-app", server);
  const url = `http://127.0.0.1:${port}`;
  await waitForUrl(url);
  return { url, port, stop: () => stopProcessGroup(server) };
}

/**
 * Capture the Vite app's Save button in the native preview and save it in the
 * current environment: the page's stamps become candidates, and the backend
 * marks each path it finds in that environment's workspace.
 */
async function captureViteSourceHints(
  verifyTwoRoutes?: (tabId: string, service: PreviewService, first: Receipt) => Promise<void>,
): Promise<void> {
  const vite = await startViteApp(s().worktreePath);
  const tabId = "annotation-vite-tab";
  await preview("destroy", TAB_ID);
  let service: PreviewService | null = null;
  try {
    // The dev server is its own preview service of the local environment.
    service = await registerPreviewService("annotation-vite", vite.port, "/");
    const state = await attachService("/", { tabId, service });
    previewOriginOverride = new URL(state.url).origin;
    // React renders once the dev server has transformed the module graph.
    const selector = JSON.stringify(VITE_APP.selector);
    await expect
      .poll(
        () =>
          inPreview<string | null>(
            `document.querySelector(${selector})?.getAttribute("data-orkestrator-source") ?? null`,
          ).catch(() => null),
        { timeout: 60_000 },
      )
      .toMatch(/^annotation-vite\/web\/src\/ViteSave\.tsx:2:\d+$/);
    const { descriptor } = await captureElement(VITE_APP.selector, 0, 1, tabId);
    const candidates = VITE_APP.candidates.map((candidate) => ({ ...candidate, verified: false }));
    expect((await readPending(descriptor.captureId)).capture.evidence?.sourceHints).toEqual(
      candidates,
    );
    const receipt = await saveCapture(descriptor.captureId, "Vite source hint: align Save.");
    const { annotation } = await getAnnotation(receipt.annotationId);
    const stored = (await captureRecord(annotation.currentCaptureId)).evidence?.sourceHints;
    expect(stored).toEqual(candidates.map((candidate) => ({ ...candidate, verified: true })));
    await verifyTwoRoutes?.(tabId, service, receipt);
    test
      .info()
      .annotations.push({ type: "vite-source-hints", description: JSON.stringify(stored) });
  } finally {
    previewOriginOverride = null;
    await preview("destroy", tabId).catch(() => undefined);
    if (service) {
      await invoke("remove_preview_service", {
        serviceId: service.serviceId,
        operationId: `remove-${service.serviceId}`,
      }).catch(() => undefined);
    }
    await vite.stop().catch(() => undefined);
    await attachPreview(ROUTE_VARIANTS.settings);
  }
}

test("two native Vite captures form one shared-component request through the gateway after reload", async () => {
  await captureViteSourceHints(async (tabId, service, first) => {
    await attachService(VITE_APP.profileRoute, { tabId, service });
    await expect
      .poll(() =>
        inPreview<boolean>(
          'Boolean(document.querySelector("[data-testid=vite-profile] [data-testid=vite-save]"))',
        ).catch(() => false),
      )
      .toBe(true);
    const { descriptor } = await captureElement(VITE_APP.selector, 0, 1, tabId);
    const second = await saveCapture(
      descriptor.captureId,
      "Vite source hint: align Save on profile.",
    );
    const noteIds = [first.annotationId, second.annotationId];
    expect(noteIds[0]).not.toBe(noteIds[1]);

    await s().window.reload();
    await waitForApi(s().window);
    const gatewayOrigin = await s().window.evaluate(
      () =>
        (globalThis as { orkestratorDesktopHost?: { baseUrl?: string } }).orkestratorDesktopHost
          ?.baseUrl,
    );
    expect(gatewayOrigin, "desktop window uses the direct gateway client").toBeTruthy();

    const throughGateway: Invoke = async <T>(command: string, args?: Record<string, unknown>) => {
      const [request, result] = await Promise.all([
        s().window.waitForRequest((candidate) => {
          const url = new URL(candidate.url());
          return (
            url.origin === new URL(gatewayOrigin!).origin &&
            url.pathname === "/__orkestrator/invoke" &&
            candidate.method() === "POST" &&
            candidate.postDataJSON()?.command === command
          );
        }),
        invoke<T>(command, args),
      ]);
      expect((await request.response())?.ok()).toBe(true);
      return result;
    };
    const environmentId = s().environmentId;
    const overview = await throughGateway<WebAnnotationComponentGroupsResult>(C.componentGroups, {
      environmentId,
    });
    const group = overview.groups.find(({ name }) => name === "ViteSave");
    expect(group).toMatchObject({ notes: 2, pages: 2 });
    const detail = await throughGateway<WebAnnotationComponentGroupsResult>(C.componentGroups, {
      environmentId,
      key: group!.key,
      select: true,
    });
    const picks = detail.selection!.items;
    expect(picks.map((item) => item.id).sort()).toEqual(noteIds.sort());
    expect(picks.map((item) => item.page.route).sort()).toEqual(["/", VITE_APP.profileRoute]);
    const option = await offerCodexDestination("annotation-group-codex");
    const framing = { source: "source-hint", key: group!.key };
    const prepared = await throughGateway<WebAnnotationPreparation>(C.requestPrepare, {
      environmentId,
      operation: "implement",
      destination: option.destination,
      annotations: picks.map((item) => ({
        annotationId: item.id,
        expectedContentRevision: item.contentRevision,
        expectedCaptureId: item.currentCaptureId,
      })),
      sharedComponent: framing,
      instruction: "Align Save on both pages",
    });
    expect(prepared).toMatchObject({ sendable: true, sharedComponent: framing });
    expect(prepared.briefPreview).toContain(VITE_APP.profileRoute);
    for (const id of noteIds) {
      const { requests } = await throughGateway<{ requests: WebAnnotationRequest[] }>(
        C.requestList,
        {
          environmentId,
          annotationId: id,
        },
      );
      expect(requests).toEqual([]);
    }
    await expectNoCodexLaunch();
  });
});

test("the same Vite dev-server capture in a container environment is checked inside the container", async () => {
  await inContainerEnvironment("annotation-vite-container", () => captureViteSourceHints());
});

test("the real Notes column shrinks the native view, overlays hide it, and the narrow switch swaps surfaces", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(180_000);
  await showRendererPreview();
  try {
    const notesButton = s().window.getByRole("button", { name: /^Annotations, / });
    await expect(notesButton).toHaveAttribute("aria-expanded", "false");
    const closed = await expectViewOnHost(testInfo, "notes-closed");

    // Opening Notes gives the column real width; the native view shrinks to
    // the host and never reaches under the column, its resize handle or a
    // focus ring inside it.
    await pressControl(notesButton);
    // Force the late startup-notice race, using the production dialog and
    // focus hook. The installed locator handler must dismiss it on the next
    // assertion and return focus to Notes without another locator.focus().
    await s().window.evaluate(async () => {
      // Reuse the app's versioned Vite URLs so hooks use its React singleton.
      const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
      const reactPath = resources.find((url) => url.includes("/deps/react.js?"))!;
      const rootPath = resources.find((url) => url.includes("/deps/react-dom_client.js?"))!;
      const dialogPath = "/src/components/ui/alert-dialog.tsx";
      const focusPath = "/src/lib/dialog-focus.ts";
      const { default: React } = await import(reactPath);
      const { default: ReactDOM } = await import(rootPath);
      const dialog = await import(dialogPath);
      const { useDialogFocusReturn } = await import(focusPath);
      const mount = document.createElement("div");
      document.body.append(mount);
      const root = ReactDOM.createRoot(mount);
      function LateNotice() {
        const [open, setOpen] = React.useState(true);
        const focus = useDialogFocusReturn();
        return React.createElement(
          dialog.AlertDialog,
          { open, onOpenChange: setOpen },
          React.createElement(
            dialog.AlertDialogContent,
            { ...focus, "data-late-startup-notice": "" },
            React.createElement(dialog.AlertDialogTitle, null, "GitHub CLI not found"),
            React.createElement(dialog.AlertDialogDescription, null, "Forced late startup check"),
            React.createElement(dialog.AlertDialogAction, null, "Continue without GitHub CLI"),
          ),
        );
      }
      root.render(React.createElement(LateNotice));
      window.addEventListener(
        "cleanup-late-startup-notice",
        () => {
          root.unmount();
          mount.remove();
        },
        { once: true },
      );
    });
    await expect
      .poll(() =>
        s().window.evaluate(() => Boolean(document.querySelector("[data-late-startup-notice]"))),
      )
      .toBe(true);
    await expect(notesButton).toBeFocused();
    await expect(s().window.locator("[data-late-startup-notice]")).toHaveCount(0);
    await s().window.evaluate(() => window.dispatchEvent(new Event("cleanup-late-startup-notice")));
    await expect(s().window.locator(NOTES_PANEL)).toBeVisible();
    for (const zoom of [100, 80, 125]) {
      await setZoomLevel(zoom);
      await expect
        .poll(() => rendererLayout({}).then((layout) => layout.zoom))
        .toBeCloseTo(zoom / 100, 2);
      const bounds = await expectViewOnHost(testInfo, `notes-open-zoom-${zoom}`);
      const { dip } = await rendererLayout({
        notes: NOTES_PANEL,
        handle: '[aria-label="Resize annotations panel"]',
      });
      expect(dip.notes).not.toBeNull();
      expect(overlaps(bounds, dip.notes!)).toBe(false);
      expect(overlaps(bounds, dip.handle!)).toBe(false);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(dip.handle!.x + 1);
      if (zoom === 100) expect(bounds.width).toBeLessThan(closed.width - 200);
    }
    // At 150% the 1440-DIP window is 960 CSS px wide, so the column becomes
    // the narrow Preview/Notes switch; Preview still lands on its host.
    await setZoomLevel(150);
    const zoomedSurfaces = s().window.getByRole("tablist", { name: "Preview or notes" });
    await expect(zoomedSurfaces).toBeVisible({ timeout: 20_000 });
    await pressControl(zoomedSurfaces.getByRole("tab", { name: "Preview" }));
    await expectViewOnHost(testInfo, "notes-open-zoom-150-narrow");
    await setZoomLevel(100);
    await expect(zoomedSurfaces).toHaveCount(0, { timeout: 20_000 });
    await expectViewOnHost(testInfo, "notes-open-zoom-reset");

    const addNote = s().window.getByRole("button", { name: "Add note" });
    await addNote.focus();
    const ring = await s().window.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      const rect = element?.getBoundingClientRect();
      // Two-pixel ring plus offset, generously.
      return rect
        ? { x: rect.x - 4, y: rect.y - 4, width: rect.width + 8, height: rect.height + 8 }
        : null;
    });
    const view = (await nativePreviewView())!;
    expect(ring).not.toBeNull();
    expect(overlaps(view.bounds, ring!)).toBe(false);

    // The server switcher sits in the title bar. Its Radix menu can land
    // beside or over the preview, depending on the available space.
    const servers = s()
      .window.getByTestId("desktop-agent-info-slot")
      .getByRole("button", { name: /^Connected server: / });
    await pressControl(servers);
    await expect(s().window.getByRole("menu")).toBeVisible();
    let menuLayout = "";
    const menuAgainstView = async () => {
      const [view, layout] = await Promise.all([
        nativePreviewView(),
        rendererLayout({ menu: '[role="menu"]' }),
      ]);
      const menu = layout.dip.menu;
      if (!view || !menu) return "unmeasured";
      const covered = overlaps(view.bounds, menu);
      menuLayout = JSON.stringify({ view, menu, covered });
      if (covered) return view.visible ? "view over the menu" : "covered: hidden";
      return view.visible ? "beside: visible" : "hidden beside the menu";
    };
    await expect.poll(menuAgainstView).toMatch(/^(beside: visible|covered: hidden)$/);
    record(testInfo, "title-bar-menu", menuLayout);
    // A translated menu keeps its position while Radix updates its own
    // wrapper. Exercise both placements regardless of where it opens.
    const placeServerMenu = (placement: "beside" | "over") =>
      s().window.evaluate(
        ({ hostSelector, placement }) => {
          const menu = document.querySelector<HTMLElement>('[role="menu"]');
          const host = document.querySelector(hostSelector);
          if (!menu || !host) throw new Error("menu or preview host missing");
          menu.style.removeProperty("translate");
          const from = menu.getBoundingClientRect();
          const to = host.getBoundingClientRect();
          const x = placement === "beside" ? to.left - from.width - 4 : to.left + 24;
          menu.style.translate = `${x - from.left}px ${to.top + 24 - from.top}px`;
        },
        { hostSelector: PREVIEW_HOST, placement },
      );
    await placeServerMenu("beside");
    await expect.poll(menuAgainstView).toBe("beside: visible");
    record(testInfo, "menu-beside-view", menuLayout);
    await placeServerMenu("over");
    await expect.poll(menuAgainstView).toBe("covered: hidden");
    record(testInfo, "menu-over-view", menuLayout);
    await placeServerMenu("beside");
    await expect.poll(menuAgainstView).toBe("beside: visible");
    await s().window.keyboard.press("Escape");
    await expect(s().window.getByRole("menu")).toHaveCount(0);
    await expect.poll(async () => (await nativePreviewView())?.visible).toBe(true);
    await pressControl(servers);
    await pressControl(s().window.getByRole("menuitem", { name: "New connection" }));
    const dialog = s().window.getByRole("dialog", { name: "New connection" });
    await expect(dialog).toBeVisible();
    await expect.poll(async () => (await nativePreviewView())?.visible).toBe(false);
    await s().window.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expectViewOnHost(testInfo, "after-dialog");

    // Under 720 px the column becomes a Preview/Notes switch.
    await setHostWindowSize(900, 900);
    const surfaces = s().window.getByRole("tablist", { name: "Preview or notes" });
    await expect(surfaces).toBeVisible({ timeout: 20_000 });
    await pressControl(surfaces.getByRole("tab", { name: "Notes" }));
    await expect(surfaces.getByRole("tab", { name: "Notes" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(s().window.locator(NOTES_PANEL)).toBeVisible();
    await expect.poll(async () => (await nativePreviewView())?.visible).toBe(false);
    await pressControl(surfaces.getByRole("tab", { name: "Preview" }));
    const narrow = await expectViewOnHost(testInfo, "narrow-preview");
    const { dip } = await rendererLayout({ notes: NOTES_PANEL });
    expect(dip.notes).toBeNull();
    expect(narrow.width).toBeGreaterThan(300);
    await setHostWindowSize(1440, 960);
    await expect(surfaces).toHaveCount(0, { timeout: 20_000 });
    await expectViewOnHost(testInfo, "wide-again");
    await pressControl(s().window.getByRole("button", { name: "Close annotations" }));
    await expect(notesButton).toHaveAttribute("aria-expanded", "false");
    await expect(notesButton).toBeFocused();
    const reclosed = await expectViewOnHost(testInfo, "notes-reclosed");
    expect(Math.abs(reclosed.width - closed.width)).toBeLessThanOrEqual(1.5);
  } finally {
    await s().window.evaluate(() => window.dispatchEvent(new Event("cleanup-late-startup-notice")));
    await restoreDirectPreview();
  }
});

/** Reach controls through Chromium's tab order, without locator.focus(). */
async function tabTo(locator: ReturnType<Page["locator"]>, backwards = false): Promise<void> {
  await expect(locator).toBeVisible();
  const key = backwards ? "Shift+Tab" : "Tab";
  for (let step = 0; step < 100; step++) {
    if (await locator.evaluate((element) => element === document.activeElement)) return;
    await s().window.keyboard.press(key);
  }
  await expect(locator, `unreachable through ${key}`).toBeFocused();
}

async function tabActivate(locator: ReturnType<Page["locator"]>, key = "Enter") {
  await tabTo(locator);
  await expect(locator).toBeFocused();
  await s().window.keyboard.press(key);
}

async function expectNoCodexLaunch(): Promise<void> {
  expect(await readFile(path.join(s().profile.dataDir, "codex-launches"), "utf8")).toBe("");
}

test("a hidden or stalled prepare spools text without the previous frame", async () => {
  const origin = fixtureOrigin();
  for (const scenario of ["hidden", "stalled"]) {
    await s().app.evaluate(
      ({ webContents }, { origin, scenario }) => {
        const contents = webContents
          .getAllWebContents()
          .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
        if (!contents) throw new Error("No preview web contents");
        const execute = contents.executeJavaScriptInIsolatedWorld;
        contents.executeJavaScriptInIsolatedWorld = (worldId, scripts, userGesture) => {
          const [script] = scripts;
          if (!script?.code.startsWith("/*orkestrator:capture-prepare*/"))
            return execute.call(contents, worldId, scripts, userGesture);
          contents.executeJavaScriptInIsolatedWorld = execute;
          // Alter only this prepare invocation, in the same world as the real
          // capture runtime. Input and the spool still use production paths.
          const code = `(async () => {
            const request = window.requestAnimationFrame;
            const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
            try {
              if (${JSON.stringify(scenario)} === "hidden")
                Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
              else window.requestAnimationFrame = () => 0;
              return await (${script.code.replace(/;$/, "")});
            } finally {
              window.requestAnimationFrame = request;
              if (visibility) Object.defineProperty(document, "visibilityState", visibility);
              else delete document.visibilityState;
            }
          })();`;
          return execute.call(contents, worldId, [{ ...script, code }], userGesture);
        };
      },
      { origin, scenario },
    );
    const { descriptor } = await captureElement(`[data-testid="${TEST_IDS.saveSettings}"]`);
    try {
      expect(descriptor.staleReason).toContain("did not finish drawing");
      expect(descriptor.image).toBeNull();
      const pending = await readPending(descriptor.captureId);
      expect(pending.imageDataUrl).toBeNull();
      expect(pending.capture.evidence?.text).toContain("Save");
    } finally {
      await preview("discardPendingCapture", descriptor.captureId);
    }
  }
});

test("focus-loss diagnostics preserve the keyboard failure using real Electron window facts", async () => {
  const original = new Error("controlled keyboard failure");
  let explained: unknown;
  try {
    await keyboardAnnotationCase(async () => {
      const host = await s().app.browserWindow(s().window);
      await host.evaluate((window) => window.blur());
      await host.dispose();
      const facts = await readWindowFocus(s().app, s().window);
      expect(facts.electronPid).toBe(await s().app.evaluate(() => process.pid));
      expect(facts.electronPid).not.toBe(s().app.process().pid);
      expect(facts.windowFocused).toBe(false);
      throw original;
    });
  } catch (error) {
    explained = error;
  }
  expect(explained).toBeInstanceOf(Error);
  expect((explained as Error).cause).toBe(original);
  expect((explained as Error).message).toMatch(/^(Lost|No) window focus:/);
  expect((explained as Error).message).toContain(original.message);
  expect((explained as Error).stack).toContain("web-annotations-electron.spec.ts");
});

test("focus-loss diagnostics recognise another window in the same Electron main process", async () => {
  test.skip(headlessElectronRequested(), "Requires native window focus");
  const front = readFrontApplication();
  test.skip(
    front.kind === "front" && front.application.name === "loginwindow",
    "The macOS desktop is locked; native focus cannot be acquired",
  );
  const app = s().app;
  const host = await app.browserWindow(s().window);
  const mainPid = await app.evaluate(() => process.pid);
  // Launching through .bin/electron must exercise the wrapper/main distinction.
  expect(app.process().pid).not.toBe(mainPid);
  const other = await app.evaluateHandle(
    ({ BrowserWindow }) => new BrowserWindow({ width: 320, height: 180, show: false }),
  );
  try {
    await other.evaluate((window) =>
      window.loadURL("data:text/html,<title>Focus regression</title>"),
    );
    await app.evaluate(({ app }, window) => {
      window.show();
      if (process.platform === "darwin") app.focus({ steal: true });
      window.focus();
    }, other);
    await expect.poll(() => other.evaluate((window) => window.isFocused())).toBe(true);
    // X11 reports the new window's focus and the old one's blur as separate
    // events, so for a moment both windows say they are focused.
    await expect.poll(() => host.evaluate((window) => window.isFocused())).toBe(false);
    const facts = await readWindowFocus(app, s().window);
    expect(facts).toMatchObject({
      electronPid: mainPid,
      windowFocused: false,
      appHasFocusedWindow: true,
    });
    if (process.platform === "darwin") {
      expect(facts.front).toMatchObject({ kind: "front", application: { pid: mainPid } });
    }
    let explained: unknown;
    try {
      expect(await host.evaluate((window) => window.isFocused()), "host lost the key window").toBe(
        true,
      );
    } catch (error) {
      explained = await explainLostFocus(error, app, s().window, true);
      expect((explained as Error).cause).toBe(error);
    }
    expect(explained).toBeInstanceOf(Error);
    expect((explained as Error).message.startsWith("Lost window focus:")).toBe(true);
    expect((explained as Error).message).toContain("another of the app's windows is focused");
    expect((explained as Error).message).not.toContain("another application took the key window");
    if (process.platform === "darwin") {
      expect((explained as Error).message).toContain(
        `macOS still has this Electron app (pid ${mainPid}) in front`,
      );
    }
  } finally {
    await other.evaluate((window) => window.destroy());
    await other.dispose();
    await host.evaluate((window) => window.focus());
    await host.dispose();
  }
});

test("keyboard alone creates a note and sends it, with focus handed to the native view and back", async () => {
  await keyboardAnnotationCase();
});

/** Optional failure injection exercises this case's real catch and cleanup path. */
async function keyboardAnnotationCase(afterFocusRead?: () => Promise<void>): Promise<void> {
  const testInfo = test.info();
  testInfo.setTimeout(180_000);
  const agentTabId = "annotation-ui-codex";
  await showRendererPreview([
    {
      id: agentTabId,
      type: "agent-native",
      nativeAgentData: { environmentId: s().environmentId, platform: "codex" },
    },
  ]);
  let draftKey: string | null = null;
  let annotationId: string | null = null;
  let sent = false;
  let requestId: string | null = null;
  // Read after the window is brought forward; a failure then names a lost
  // window focus (explainLostFocus) instead of a bare "inactive".
  let windowFocused: boolean | undefined;
  try {
    // Hold the destination's queue with an unsent chat draft (as the gateway
    // suite does), so the send is durable and observable but never executed.
    const { options } = await invoke<{
      options: Array<{ destination: { tabId: string; logicalSessionKey: string } }>;
    }>(C.destinations, { environmentId: s().environmentId });
    const option = options.find((candidate) => candidate.destination.tabId === agentTabId);
    expect(option, "codex tab offered as a destination").toBeTruthy();
    draftKey = `codex:${s().environmentId}:${encodeURIComponent(option!.destination.logicalSessionKey)}`;
    await invoke("save_compose_draft", {
      draftKey,
      ownerType: "environment",
      ownerId: s().environmentId,
      value: { text: "Held by the annotation suite", mentions: [], attachments: [] },
    });
    const before = new Set((await listAnnotations()).items.map((item) => item.id));

    // Bring the app forward so native focus is observable. Another app, or a
    // locked session, may keep the key window; then OS focus is not asserted,
    // but the in-app handoff still is: the view Chromium focuses (main
    // focusing the preview, then the host) and the renderer's editor focus.
    await trackWebContentsFocus(s().app);
    const focusedViews = async () =>
      (await focusedWebContentsUrls(s().app)).map((url) =>
        url.startsWith(fixtureOrigin()) ? "preview" : url === s().window.url() ? "host" : url,
      );
    windowFocused = await s().app.evaluate(async ({ app, BrowserWindow }) => {
      const host = BrowserWindow.getAllWindows()[0]!;
      if (process.platform === "darwin") app.focus({ steal: true });
      host.focus();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return host.isFocused();
    });
    record(testInfo, "window-focused", String(windowFocused));
    await afterFocusRead?.();

    await tabActivate(s().window.getByRole("button", { name: /^Annotations, / }));
    // Start in the native page, then reach its target with real Tab events.
    // The inspector seeds its candidate from that focused element on start.
    await s().app.evaluate(({ webContents }, origin) => {
      webContents
        .getAllWebContents()
        .find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(origin))
        ?.focus();
    }, fixtureOrigin());
    for (let step = 0; step < 100; step++) {
      const onTarget = await inPreview<boolean>(
        `document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(TEST_IDS.saveSettings)}`,
      );
      if (onTarget) break;
      await trustedInput([
        { type: "keyDown", keyCode: "Tab" },
        { type: "keyUp", keyCode: "Tab" },
      ]);
    }
    expect(await inPreview(`document.activeElement?.getAttribute('data-testid')`)).toBe(
      TEST_IDS.saveSettings,
    );
    await s().app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.focus(),
    );
    await expect.poll(focusedViews).toEqual(["host"]);
    const addNote = s().window.getByRole("button", { name: "Add note" });
    await tabTo(addNote);
    // Reverse and return to establish both directions of the local tab order.
    await s().window.keyboard.press("Shift+Tab");
    await expect(addNote).not.toBeFocused();
    await s().window.keyboard.press("Tab");
    await expect(addNote).toBeFocused();
    await tabActivate(s().window.getByRole("button", { name: "Add note" }));
    await expect(s().window.getByRole("button", { name: "Cancel selection" })).toBeVisible();
    const previewFocus = () =>
      s().app.evaluate(({ webContents }, origin) => {
        const contents = webContents
          .getAllWebContents()
          .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin));
        return contents?.isFocused() ?? false;
      }, fixtureOrigin());
    await expect.poll(focusedViews).toEqual(["preview"]);
    if (windowFocused) await expect.poll(previewFocus).toBe(true);
    record(testInfo, "preview-focused-while-selecting", String(await previewFocus()));
    await trustedInput([
      { type: "keyDown", keyCode: "Enter" },
      { type: "char", keyCode: "\r" },
      { type: "keyUp", keyCode: "Enter" },
    ]);

    // Main hands focus back: the renderer focuses the note editor.
    const editor = s().window.locator(`${NOTES_PANEL} textarea`).first();
    await expect(editor).toBeFocused({ timeout: 20_000 });
    await expect.poll(focusedViews).toEqual(["host"]);
    const body = "Keyboard-only note: align the Save button with Cancel.";
    await s().window.keyboard.type(body);
    await tabActivate(s().window.getByRole("button", { name: "Save note", exact: true }));
    await expect
      .poll(async () => (await listAnnotations()).items.find((item) => !before.has(item.id)))
      .toBeTruthy();
    const created = (await listAnnotations()).items.find((item) => !before.has(item.id))!;
    annotationId = created.id;
    expect(created.latestIntent).toBe(body);
    const saved = await invoke<WebAnnotationGetResult>(C.get, {
      environmentId: s().environmentId,
      annotationId: created.id,
    });
    expect(saved.capture?.target.kind).toBe("element");
    if (saved.capture?.target.kind !== "element") throw new Error("Missing keyboard capture");
    expect(saved.capture.target.anchor.stableId).toEqual({
      kind: "test-id",
      value: TEST_IDS.saveSettings,
    });

    // Send by keyboard: Discuss…, the session, Discuss with <agent>, then Send.
    const thread = s().window.locator(NOTES_PANEL);
    const discuss = thread.getByRole("button", { name: "Discuss…" });
    await expect(discuss).toBeVisible({ timeout: 20_000 });
    await tabActivate(discuss);
    const composer = thread.getByRole("region", { name: "Ask an agent" });
    await expect(composer).toBeVisible();
    // Choose the codex session (Space on its radio), then the operation, which
    // prepares the brief; Send appears with its preview.
    const session = composer
      .getByRole("radiogroup", { name: "Agent session" })
      .getByRole("radio")
      .first();
    await expect(session).toBeVisible({ timeout: 20_000 });
    await tabActivate(session, "Space");
    await expect(session).toHaveAttribute("aria-checked", "true");
    const prepare = composer.getByRole("button", { name: /^Discuss with / });
    await expect(prepare).toBeEnabled({ timeout: 20_000 });
    await tabActivate(prepare);
    const send = composer.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled({ timeout: 20_000 });
    sent = true;
    await tabActivate(send);
    await expect
      .poll(async () => {
        const got = await invoke<{ requests: WebAnnotationRequest[] }>(C.get, {
          environmentId: s().environmentId,
          annotationId: created.id,
        });
        requestId = got.requests[0]?.id ?? null;
        return got.requests.map((request) => `${request.operation}:${request.state}`);
      })
      .toEqual(["discuss:queued"]);
  } catch (error) {
    // Another application can take the key window mid-case on a shared
    // desktop. Still fail, but say so rather than report a bare "inactive".
    throw await explainLostFocus(error, s().app, s().window, windowFocused);
  } finally {
    try {
      if (draftKey) {
        // Discover receipts again even if an assertion failed immediately after
        // Send. Never release the hold on an unreadable/ambiguous request.
        const { requests } = await invoke<{ requests: WebAnnotationRequest[] }>(C.requestList, {
          environmentId: s().environmentId,
          ...(annotationId ? { annotationId } : {}),
        });
        if (sent)
          expect(requests.length, "Send receipt before releasing draft hold").toBeGreaterThan(0);
        if (requestId) expect(requests.some((request) => request.id === requestId)).toBe(true);
        for (const request of requests) {
          if (request.state !== "cancelled") {
            const cancelled = await invoke<{ request: WebAnnotationRequest; outcome: string }>(
              C.requestCancel,
              {
                environmentId: s().environmentId,
                requestId: request.id,
                expectedRevision: request.revision,
              },
            );
            expect(cancelled.outcome).toBe("cancelled");
          }
          const got = await invoke<{ request: WebAnnotationRequest }>(C.requestGet, {
            environmentId: s().environmentId,
            requestId: request.id,
          });
          expect(got.request.state).toBe("cancelled");
          const queue = await invoke<{
            messages: Array<{ id: string }>;
            inFlight?: unknown;
          } | null>("get_prompt_queue", { queueKey: request.queueKey });
          expect(queue?.messages.some((message) => message.id === request.id) ?? false).toBe(false);
          expect(queue?.inFlight ?? null).toBeNull();
        }
        await expectNoCodexLaunch();
        await invoke("delete_compose_draft", { draftKey });
      }
    } finally {
      // A failed cancellation leaves its draft in place until profile disposal.
      await restoreDirectPreview();
    }
  }
}

/** The pin query `showPins`/`showOnPage` take, built from the saved capture. */
async function pinQuery(annotationId: string, number = 1) {
  const { annotation } = await getAnnotation(annotationId);
  const capture = await captureRecord(annotation.currentCaptureId);
  return {
    annotationId,
    number,
    target: capture.target,
    route: capture.page.route,
    capture: {
      documentGeneration: capture.documentGeneration,
      viewport: capture.geometry?.viewport ?? FIXTURE_VIEWPORT,
    },
  };
}

async function pinOnce(pin: Awaited<ReturnType<typeof pinQuery>>) {
  const [result] = await preview<BrowserPreviewAnchorResult[]>("showPins", {
    tabId: TAB_ID,
    pins: [pin],
  });
  await preview("clearPins", TAB_ID);
  return result!.resolution;
}

function inViewport(rect: WebAnnotationRect | null): boolean {
  return (
    rect !== null &&
    rect.y >= 0 &&
    rect.y + Math.min(rect.height, 40) <= FIXTURE_VIEWPORT.height &&
    rect.width > 0
  );
}

test("pins and Show on page stay on the target or become explicit offscreen, in a closed modal, and across a late-font shift", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(180_000);
  const outcomes: string[] = [];
  const note = (line: string) => outcomes.push(line);
  try {
    // Offscreen: a footer 2,400 px below the fold.
    await navigate(ROUTE_VARIANTS.dialogs);
    const footer = `[data-testid="${TEST_IDS.offscreenFooter}"]`;
    const footerNote = await saveCapture(
      (await captureElement(footer)).descriptor.captureId,
      "Footer copy",
    );
    const footerPin = await pinQuery(footerNote.annotationId);
    await inPreview("window.scrollTo(0, 0); true");
    expect(inViewport(await rectOf(footer)), "footer starts offscreen").toBe(false);
    const offscreen = await pinOnce(footerPin);
    const offscreenVerdict = verdict(offscreen, await rectOf(footer));
    note(`offscreen pin: ${offscreen.state}/${offscreen.rule} -> ${offscreenVerdict}`);
    expect(offscreenVerdict).toBe("matched-correct");
    const shown = await preview<{ outcome: string; navigated: boolean; resolution: any }>(
      "showOnPage",
      { tabId: TAB_ID, pin: footerPin, pins: [], timeoutMs: 10_000 },
    );
    note(`offscreen show on page: ${shown.outcome} navigated=${shown.navigated}`);
    expect(shown).toMatchObject({ outcome: "shown", navigated: false });
    // Its resolution is the pre-scroll rect; after the scroll a fresh pin
    // must land on the footer, now in view.
    expect(shown.resolution.state).toBe("matched");
    await expect.poll(async () => inViewport(await rectOf(footer))).toBe(true);
    expect(verdict(await pinOnce(footerPin), await rectOf(footer))).toBe("matched-correct");

    // Modal: a button inside a <dialog> opened with showModal().
    await inPreview("window.scrollTo(0, 0); true");
    const opener = await settledRect(`[data-testid="${TEST_IDS.openDialog}"]`);
    await trustedClick(opener.x + opener.width / 2, opener.y + opener.height / 2);
    await expect
      .poll(() =>
        inPreview<boolean>(`document.querySelector('[data-testid="${TEST_IDS.dialog}"]').open`),
      )
      .toBe(true);
    const confirm = `[data-testid="${TEST_IDS.dialogConfirm}"]`;
    const modalNote = await saveCapture(
      (await captureElement(confirm)).descriptor.captureId,
      "Dialog save label",
    );
    const modalPin = await pinQuery(modalNote.annotationId);
    const open = await pinOnce(modalPin);
    note(`modal open pin: ${open.state}/${open.rule} -> ${verdict(open, await rectOf(confirm))}`);
    expect(verdict(open, await rectOf(confirm))).toBe("matched-correct");
    await inPreview(`document.querySelector('[data-testid="${TEST_IDS.dialog}"]').close(); true`);
    // Closed: the element still matches by identity but renders no box, so no
    // pin is drawn (not one at the page's corner) and Show on page says hidden.
    const [closedResult] = await preview<BrowserPreviewAnchorResult[]>("showPins", {
      tabId: TAB_ID,
      pins: [modalPin],
    });
    const closed = closedResult!.resolution;
    const badge = await inPreview<string>(
      `(() => { const badge = document.querySelector("[data-orkestrator-pins] [role='img']"); return badge ? badge.style.display : "absent"; })()`,
    );
    await preview("clearPins", TAB_ID);
    note(`modal closed pin: ${closed.state}/${closed.rule} badge=${badge}`);
    expect(closed).toMatchObject({ state: "matched", rect: null });
    expect(badge).toBe("none");
    const closedShow = await preview<{ outcome: string; resolution: any }>("showOnPage", {
      tabId: TAB_ID,
      pin: modalPin,
      pins: [],
      timeoutMs: 5_000,
    });
    note(`modal closed show on page: ${closedShow.outcome}/${closedShow.resolution.state}`);
    expect(closedShow.outcome).toBe("hidden");
    record(
      testInfo,
      "modal-closed",
      `${closed.state}, badge ${badge}; show on page ${closedShow.outcome}`,
    );

    // Late font. While a font holds the load event, main resolves pins only
    // after load, so they land on the target after its shift.
    const target = `[data-testid="${TEST_IDS.fontShiftTarget}"]`;
    const settled = () =>
      inPreviewNow<boolean>(`document.body.classList.contains("fonts-settled")`);
    const targetNow = () => rectOf(target, 0, inPreviewNow);
    const blocking = `${ROUTE_VARIANTS.lateFont}?delay=2500`;
    await navigate(blocking);
    await expect.poll(settled, { timeout: 15_000 }).toBe(true);
    const blockingNote = await saveCapture(
      (await captureElement(target)).descriptor.captureId,
      "Release notes button",
    );
    const blockingPin = await pinQuery(blockingNote.annotationId);
    await reloadFixtureScript(ROUTE_VARIANTS.lateFont);
    expect(await settled(), "font still loading").toBe(false);
    const unshifted = await targetNow();
    const afterLoad = await pinOnce(blockingPin);
    const shifted = await targetNow();
    expect(await settled(), "the pin resolved after the font settled").toBe(true);
    expect(shifted!.y - unshifted!.y, "the font shift moved the target down").toBeGreaterThan(30);
    note(
      `font holding load: pin ${afterLoad.state}/${afterLoad.rule} -> ${verdict(afterLoad, shifted)} after a ${Math.round(shifted!.y - unshifted!.y)} px shift`,
    );
    expect(verdict(afterLoad, shifted)).toBe("matched-correct");

    // A font a script loads after the load event: a pin drawn before the
    // shift follows it through main's live re-resolution.
    const lazy = `${ROUTE_VARIANTS.lateFont}?delay=2500&lazy=1`;
    await navigate(lazy);
    await expect.poll(settled, { timeout: 15_000 }).toBe(true);
    const lazyNote = await saveCapture(
      (await captureElement(target)).descriptor.captureId,
      "Release notes button (lazy font)",
    );
    const lazyPin = await pinQuery(lazyNote.annotationId);
    await reloadFixtureScript(ROUTE_VARIANTS.lateFont);
    const [drawn] = await preview<BrowserPreviewAnchorResult[]>("showPins", {
      tabId: TAB_ID,
      pins: [lazyPin],
    });
    const before = await targetNow();
    expect(await settled(), "pin drawn before the font settled").toBe(false);
    expect(verdict(drawn!.resolution, before)).toBe("matched-correct");
    await expect.poll(settled, { timeout: 15_000 }).toBe(true);
    const after = await targetNow();
    expect(after!.y - before!.y, "the font shift moved the target down").toBeGreaterThan(30);
    // The drawn outline (what the user sees) follows the target.
    const outline = () =>
      inPreviewNow<WebAnnotationRect | null>(
        `(() => { const badge = document.querySelector("[data-orkestrator-pins] [role='img']"); const box = badge && badge.previousElementSibling; if (!box || box.style.display === "none") return null; return { x: parseFloat(box.style.left), y: parseFloat(box.style.top), width: parseFloat(box.style.width), height: parseFloat(box.style.height) }; })()`,
      );
    await expect
      .poll(async () => verdict({ ...drawn!.resolution, rect: await outline() }, after), {
        timeout: 10_000,
      })
      .toBe("matched-correct");
    await preview("clearPins", TAB_ID);
    note(
      `lazy font: pin drawn before the shift, live pin matched-correct after a ${Math.round(after!.y - before!.y)} px shift`,
    );
  } finally {
    record(testInfo, "pin-outcomes", outcomes.join("; "));
    console.log(`[annotation-pins] ${outcomes.join("; ")}`);
  }
});

async function offerCodexDestination(agentTabId: string): Promise<WebAnnotationDestinationOption> {
  const current = await invoke<{ revision?: number } | null>("get_pane_layout", {
    environmentId: s().environmentId,
  });
  await invoke("save_pane_layout", {
    environmentId: s().environmentId,
    expectedRevision: current?.revision ?? 0,
    layout: {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "annotation-result-pane",
      root: {
        kind: "leaf",
        id: "annotation-result-pane",
        activeTabId: agentTabId,
        tabs: [
          {
            id: agentTabId,
            type: "agent-native",
            nativeAgentData: { environmentId: s().environmentId, platform: "codex" },
          },
        ],
      },
    },
  });
  const { options } = await invoke<{ options: WebAnnotationDestinationOption[] }>(C.destinations, {
    environmentId: s().environmentId,
  });
  const option = options.find((candidate) => candidate.destination.tabId === agentTabId);
  expect(option, "codex tab offered as a destination").toBeTruthy();
  return option!;
}

/** Hold a codex destination with a compose draft and send one held request. */
async function heldRequest(annotationId: string) {
  const option = await offerCodexDestination("annotation-result-codex");
  const draftKey = `codex:${s().environmentId}:${encodeURIComponent(option.destination.logicalSessionKey)}`;
  await invoke("save_compose_draft", {
    draftKey,
    ownerType: "environment",
    ownerId: s().environmentId,
    value: { text: "Held by the annotation suite", mentions: [], attachments: [] },
  });
  const { annotation } = await getAnnotation(annotationId);
  const preparation = await invoke<{ preparationId: string; bodyHash: string }>(C.requestPrepare, {
    environmentId: s().environmentId,
    operation: "implement",
    destination: option.destination,
    annotations: [
      {
        annotationId,
        expectedContentRevision: annotation.contentRevision,
        expectedCaptureId: annotation.currentCaptureId,
      },
    ],
    instruction: "",
  });
  const { request } = await invoke<{ request: WebAnnotationRequest }>(C.requestSend, {
    environmentId: s().environmentId,
    preparationId: preparation.preparationId,
    requestId: `req-result-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    bodyHash: preparation.bodyHash,
  });
  const cleanup = async () => {
    const latest = (
      await invoke<{ request: WebAnnotationRequest }>(C.requestGet, {
        environmentId: s().environmentId,
        requestId: request.id,
      })
    ).request;
    if (latest.state !== "cancelled") {
      const cancelled = await invoke<{ outcome: string }>(C.requestCancel, {
        environmentId: s().environmentId,
        requestId: request.id,
        expectedRevision: latest.revision,
      });
      expect(cancelled.outcome).toBe("cancelled");
    }
    await expectNoCodexLaunch();
    await invoke("delete_compose_draft", { draftKey });
  };
  return { request, cleanup };
}

/** A result (after) capture of `selector`, committed the way the renderer commits it. */
async function captureResult(
  selector: string,
  requestId: string,
  annotationId: string,
  point?: () => Promise<{ x: number; y: number }>,
) {
  const rect = point ? null : await settledRect(selector);
  const started = await preview<BrowserPreviewSelectionStatus>("startCapture", {
    tabId: TAB_ID,
    mode: "element",
    environmentId: s().environmentId,
    annotationId,
    purpose: "result",
    result: { requestId },
  });
  expect(started.status).toBe("selecting");
  const at = point
    ? await point()
    : { x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2 };
  await trustedClick(at.x, at.y);
  const status = await awaitCaptureEnd(TAB_ID);
  if (status.status !== "captured")
    throw new Error(`Result capture failed: ${JSON.stringify(status)}`);
  const pending = await readPending(status.pending.captureId);
  const assetIds: string[] = [];
  if (pending.imageDataUrl) {
    const staged = await invoke<{ asset: { id: string } }>(C.assetStage, {
      environmentId: s().environmentId,
      operationId: `asset-${status.pending.captureId}`,
      mediaType: "image/png",
      data: pending.imageDataUrl.slice(pending.imageDataUrl.indexOf(",") + 1),
    });
    assetIds.push(staged.asset.id);
  }
  const meta = pending.result;
  const committed = await invoke<{ captureId: string }>(C.resultCapture, {
    environmentId: s().environmentId,
    operationId: `result-${status.pending.captureId}`,
    requestId,
    annotationId,
    ...(meta
      ? {
          zoomFactor: meta.zoomFactor,
          deviceScaleFactor: meta.deviceScaleFactor,
          scroll: meta.scroll,
          stability: meta.stability,
          masks: meta.masks.map((mask) => ({ source: mask.source, rect: mask.rect })),
        }
      : {}),
    capture: { ...pending.capture, assetIds },
  });
  await preview("acknowledgePendingCapture", {
    captureId: status.pending.captureId,
    annotationId,
    backendCaptureId: committed.captureId,
  });
  const stored = (await captureRecord(committed.captureId)) as unknown as {
    comparison?: { differences: string[]; targetMatch: string; stability?: string };
  };
  return {
    stability: meta?.stability ?? null,
    differences: [...(stored.comparison?.differences ?? [])].sort(),
    targetMatch: stored.comparison?.targetMatch ?? null,
  };
}

test("native result recapture compares real screenshots and excludes editor redactions", async () => {
  test.setTimeout(90_000);
  await navigate(ROUTE_VARIANTS.motion);
  const banner = `[data-testid="${TEST_IDS.animatedBanner}"]`;
  // Keep the fixture animation within a fixed box, so it does not move the
  // selected content or undermine the layout settle check.
  await inPreview(`(() => {
    const css = document.createElement("style");
    css.textContent = ${JSON.stringify(`${banner} { animation: none !important; background: #fff; }`)};
    css.id = "diff-fixture-style";
    document.head.append(css);
    return true;
  })()`);
  await preview("startCapture", {
    tabId: TAB_ID,
    mode: "page",
    environmentId: s().environmentId,
  });
  const originalPending = await awaitCaptureEnd(TAB_ID);
  if (originalPending.status !== "captured") throw new Error("Original capture failed");
  const original = await saveCapture(originalPending.pending.captureId, "Compare the fixture.");

  const held = await heldRequest(original.annotationId);
  try {
    const started = await preview<BrowserPreviewSelectionStatus>("startCapture", {
      tabId: TAB_ID,
      mode: "page",
      environmentId: s().environmentId,
      purpose: "result",
      result: {
        requestId: held.request.id,
        originalCaptureId: original.captureId,
        sampleUnstable: true,
      },
    });
    const first = started.status === "captured" ? started : await awaitCaptureEnd(TAB_ID);
    if (first.status !== "captured") throw new Error(`Capture failed: ${first.status}`);
    // Change the fixture only after Electron has acquired the first real
    // frame. A free-running animation can land on the same phase twice on
    // a busy host, which would make an empty motion mask legitimate.
    await s().app.evaluate(
      ({ webContents }, { origin, banner }) => {
        const contents = webContents
          .getAllWebContents()
          .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin))!;
        const capturePage = contents.capturePage;
        contents.capturePage = async (...args: Parameters<typeof capturePage>) => {
          contents.capturePage = capturePage;
          const image = await capturePage.apply(contents, args);
          await contents.mainFrame.executeJavaScript(`new Promise((resolve) => {
            document.querySelector(${JSON.stringify(banner)}).style.backgroundColor = "#000";
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          })`);
          return image;
        };
      },
      { origin: previewOrigin(), banner },
    );
    const replacement = await preview<BrowserPreviewSelectionStatus>("startCapture", {
      tabId: TAB_ID,
      mode: "page",
      environmentId: s().environmentId,
      recaptureCaptureId: first.pending.captureId,
    });
    const ready = replacement.status === "captured" ? replacement : await awaitCaptureEnd(TAB_ID);
    if (ready.status !== "captured") throw new Error(`Recapture failed: ${ready.status}`);
    const captureId = ready.pending.captureId;
    const pending = await readPending(captureId);
    expect(pending.result?.unstableRegions?.length).toBeGreaterThan(0);
    expect(pending.result?.originalMasks?.captureId).toBe(original.captureId);

    await preview("setVisible", TAB_ID, false);
    // Mount the production redaction editor in the fixture renderer. The
    // controlled draft holds the request while the real preload and backend
    // accept the canvas output and the renderer's normal commit.
    await s().window.evaluate(
      async ({ captureId, requestId, annotationId, environmentId }) => {
        const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
        const reactPath = resources.find((url) => url.includes("/deps/react.js?"))!;
        const rootPath = resources.find((url) => url.includes("/deps/react-dom_client.js?"))!;
        const editorPath = "/src/components/browser/annotations/RedactionEditor.tsx";
        const redactPath = "/src/lib/web-annotations/redaction.ts";
        const commitPath = "/src/lib/web-annotations/capture-commit.ts";
        const intentPath = "/src/lib/web-annotations/capture-intents.ts";
        const syncPath = "/src/lib/web-annotations/sync.ts";
        const storePath = "/src/stores/webAnnotationStore.ts";
        const desktop = (window as unknown as { orkestrator: OrkestratorElectronApi }).orkestrator;
        const api = desktop.browserPreview.capture;
        const pending = (await api.readPendingCapture(captureId))!;
        const { default: React } = await import(reactPath);
        const { default: ReactDOM } = await import(rootPath);
        const { RedactionEditor } = await import(editorPath);
        const { redactPngDataUrl } = await import(redactPath);
        const { commitPendingCapture } = await import(commitPath);
        const { rememberCaptureIntent } = await import(intentPath);
        const { acquireWebAnnotationSync } = await import(syncPath);
        const { getWebAnnotationCache } = await import(storePath);
        const sync = acquireWebAnnotationSync(environmentId, { visible: false });
        const mount = document.createElement("div");
        mount.dataset.resultRedactionFixture = "";
        Object.assign(mount.style, {
          position: "fixed",
          top: "20px",
          left: "20px",
          zIndex: "10000",
          width: "400px",
          padding: "16px",
          backgroundColor: "#18181b",
        });
        document.body.append(mount);
        const root = ReactDOM.createRoot(mount);
        const deadline = Date.now() + 10_000;
        try {
          while (!getWebAnnotationCache(environmentId).capabilities?.operations.resultDiffs) {
            if (Date.now() > deadline) throw new Error("Result diffs were not advertised");
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          rememberCaptureIntent(captureId, {
            kind: "result",
            requestId,
            annotationId,
            createdAt: Date.now(),
          });
          root.render(
            React.createElement(RedactionEditor, {
              imageDataUrl: pending.imageDataUrl!,
              imageSize: pending.descriptor.image!,
              onCancel: () => undefined,
              onApply: async (regions: WebAnnotationRect[]) => {
                try {
                  const imageDataUrl = await redactPngDataUrl(pending.imageDataUrl!, regions);
                  await api.replacePendingCaptureImage(captureId, {
                    regions,
                    imageDataUrl,
                    manualRegions: regions.length,
                  });
                  const after = (await api.readPendingCapture(captureId))!;
                  const committed = await commitPendingCapture({
                    api,
                    environmentId,
                    captureId,
                    record: after,
                    input: { body: "" },
                  });
                  mount.dataset.committedCapture = committed.backendCaptureId;
                } catch (error) {
                  mount.dataset.commitError = String(error);
                } finally {
                  sync.release();
                  root.unmount();
                }
              },
            }),
          );
        } catch (error) {
          sync.release();
          root.unmount();
          mount.remove();
          throw error;
        }
      },
      {
        captureId,
        requestId: held.request.id,
        annotationId: original.annotationId,
        environmentId: s().environmentId,
      },
    );
    const editor = s().window.locator("[data-result-redaction-fixture]");
    await editor.getByRole("button", { name: "Add box" }).click();
    await editor.getByRole("button", { name: "Apply redaction" }).click();
    await expect(editor).toHaveAttribute("data-committed-capture", /^capture-/);
    const stored = await editor.getAttribute("data-committed-capture");
    const diff = await invoke(C.resultDiff, {
      environmentId: s().environmentId,
      captureId: stored,
    });
    expect(diff).toMatchObject({
      diff: {
        status: "compared",
        advisory: true,
        changedPixels: 0,
        excluded: { masks: 1, unstableRegions: expect.any(Number) },
      },
    });
  } finally {
    await s()
      .window.locator("[data-result-redaction-fixture]")
      .evaluate((element) => element.remove())
      .catch(() => undefined);
    await preview("setVisible", TAB_ID, true);
    await held.cleanup();
  }
});

test("result captures label stability and comparison differences, and Show on page reports an expired sign-in redirect", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(240_000);
  const outcomes: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const compare = async (
    label: string,
    selector: string,
    request: { request: WebAnnotationRequest },
    annotationId: string,
    expected: { stability: "stable" | "unstable"; differences: string[] },
    point?: () => Promise<{ x: number; y: number }>,
  ) => {
    const result = await captureResult(selector, request.request.id, annotationId, point);
    outcomes.push(
      `${label}: ${result.stability} [${result.differences.join(",")}] ${result.targetMatch}`,
    );
    expect(result.stability, label).toBe(expected.stability);
    expect(result.differences, label).toEqual([...expected.differences].sort());
    return result;
  };
  try {
    // A settled page and the same target: nothing to label.
    await navigate(ROUTE_VARIANTS.motion);
    const staticCopy = `[data-testid="${TEST_IDS.staticCopy}"]`;
    const banner = `[data-testid="${TEST_IDS.animatedBanner}"]`;
    const copyNote = await saveCapture(
      (await captureElement(staticCopy)).descriptor.captureId,
      "Static copy",
    );
    const copyRequest = await heldRequest(copyNote.annotationId);
    cleanups.push(copyRequest.cleanup);
    await compare("same route, settled", staticCopy, copyRequest, copyNote.annotationId, {
      stability: "stable",
      differences: [],
    });
    // A CSS animation elsewhere on the page does not unsettle this target;
    // the animated banner itself never settles.
    // It slides 160 px; the strip from 160 px to its width is always under it.
    const underBanner = () =>
      inPreview<{ x: number; y: number }>(
        `(() => { const el = document.querySelector(${JSON.stringify(banner)}); const row = el.parentElement.getBoundingClientRect(); const box = el.getBoundingClientRect(); return { x: row.x + (160 + el.offsetWidth) / 2, y: box.y + box.height / 2 }; })()`,
      );
    await compare(
      "animated target",
      banner,
      copyRequest,
      copyNote.annotationId,
      { stability: "unstable", differences: ["target", "unstable"] },
      underBanner,
    );
    // Another route, then another viewport.
    await navigate(ROUTE_VARIANTS.settings);
    await compare(
      "different route",
      `[data-testid="${TEST_IDS.saveSettings}"]`,
      copyRequest,
      copyNote.annotationId,
      { stability: "stable", differences: ["route", "target"] },
    );
    await navigate(ROUTE_VARIANTS.motion);
    await preview("setBounds", TAB_ID, { x: 0, y: 0, width: 1000, height: 700 });
    try {
      await compare("different viewport", staticCopy, copyRequest, copyNote.annotationId, {
        stability: "stable",
        differences: ["viewport"],
      });
    } finally {
      await preview("setBounds", TAB_ID, { x: 0, y: 0, ...FIXTURE_VIEWPORT });
    }

    // A web font (loaded by script after the load event) still loading for
    // the whole stability window.
    const fontRoute = `${ROUTE_VARIANTS.lateFont}?delay=6000&lazy=1`;
    const fontTarget = `[data-testid="${TEST_IDS.fontShiftTarget}"]`;
    await navigate(fontRoute);
    await expect
      .poll(() => inPreview<boolean>(`document.body.classList.contains("fonts-settled")`), {
        timeout: 15_000,
      })
      .toBe(true);
    const fontNote = await saveCapture(
      (await captureElement(fontTarget)).descriptor.captureId,
      "Release notes button",
    );
    const fontRequest = await heldRequest(fontNote.annotationId);
    cleanups.push(fontRequest.cleanup);
    await reloadFixtureScript(ROUTE_VARIANTS.lateFont);
    await expect
      .poll(() => inPreviewNow<string>("document.fonts.status"), {
        timeout: 10_000,
        intervals: [50],
      })
      .toBe("loading");
    await compare("font loading", fontTarget, fontRequest, fontNote.annotationId, {
      stability: "unstable",
      differences: ["unstable"],
    });
    await expect
      .poll(() => inPreviewNow<boolean>(`document.body.classList.contains("fonts-settled")`), {
        timeout: 15_000,
      })
      .toBe(true);
    await compare("font settled", fontTarget, fontRequest, fontNote.annotationId, {
      stability: "stable",
      differences: [],
    });

    // Expired sign-in: the page's route now redirects to /sign-in.
    await navigate(ROUTE_VARIANTS.account);
    const plan = `[data-testid="${TEST_IDS.accountPlan}"]`;
    const accountNote = await saveCapture(
      (await captureElement(plan)).descriptor.captureId,
      "Account plan copy",
    );
    const accountRequest = await heldRequest(accountNote.annotationId);
    cleanups.push(accountRequest.cleanup);
    const accountPin = await pinQuery(accountNote.annotationId);
    await fetch(`${s().fixture.url}/__fixture/state`, {
      method: "POST",
      body: JSON.stringify({ sessionExpired: true }),
    });
    await navigate(ROUTE_VARIANTS.settings);
    const redirected = await preview<{ outcome: string; navigated: boolean }>("showOnPage", {
      tabId: TAB_ID,
      pin: accountPin,
      pins: [],
      timeoutMs: 10_000,
    });
    outcomes.push(
      `expired sign-in show on page: ${redirected.outcome} navigated=${redirected.navigated}`,
    );
    expect(redirected).toMatchObject({ outcome: "navigation-required", navigated: true });
    await expect
      .poll(() => inPreview<string>("location.pathname"), { timeout: 10_000 })
      .toBe(ROUTE_VARIANTS.signIn);
    await compare(
      "expired sign-in",
      `[data-testid="${TEST_IDS.signInSubmit}"]`,
      accountRequest,
      accountNote.annotationId,
      { stability: "stable", differences: ["route", "target"] },
    );
  } finally {
    record(testInfo, "result-comparisons", outcomes.join("; "));
    console.log(`[annotation-comparisons] ${outcomes.join("; ")}`);
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
});

test("baselines: client selection-to-saved timing and backend command latency", async () => {
  const testInfo = test.info();
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null;
  };
  const p90 = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length
      ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]!
      : null;
  };
  const client = Object.fromEntries(
    Object.entries(clientTimings).map(([key, values]) => [
      key,
      {
        count: values.length,
        medianMs: median(values),
        p90Ms: p90(values),
        maxMs: Math.max(...values),
      },
    ]),
  );
  const metrics = await invoke<{
    durations: Record<string, { count: number; totalMs: number; maxMs: number }>;
  }>(C.metrics, {});
  const backend = Object.fromEntries(
    Object.entries(metrics.durations)
      .filter(([key]) => /^(command_ms|request_|capture)/.test(key))
      .map(([key, value]) => [
        key,
        {
          count: value.count,
          meanMs: Math.round(value.totalMs / Math.max(1, value.count)),
          maxMs: Math.round(value.maxMs),
        },
      ]),
  );
  const line = JSON.stringify({ client, backend });
  record(testInfo, "baselines", line.slice(0, 8_000));
  console.log(`[annotation-baseline] ${line}`);
  expect(clientTimings.selectionToSpool.length).toBeGreaterThan(0);
  expect(clientTimings.spoolToSaved.length).toBeGreaterThan(0);
});

/** The highlight's border colour once selected (`browser-preview-annotation-script.ts`). */
const SELECTED_HIGHLIGHT_RGB: [number, number, number] = [245, 158, 11];
/** The marker under the highlight's 10% tint. */
const TINTED_MARKER_RGB: [number, number, number] = [233, 13, 255];
/** One opaque red pixel, which shows the byte order `toBitmap()` uses on this platform. */
const RED_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
/** How far around the target, in image pixels, `colorBox` looks for its colours. */
const CAPTURE_SEARCH_MARGIN = 12;

/**
 * Bounding box, in image pixels, of pixels within `tolerance` of `rgb` inside
 * `within` (image pixels), read in the platform's own byte order: the selected
 * border's amber with red and blue swapped is close to the hover border's blue.
 */
async function colorBox(
  dataUrl: string,
  rgb: [number, number, number],
  within: DipRect,
  tolerance = 40,
) {
  return s().app.evaluate(
    ({ nativeImage }, { dataUrl, redPixel, rgb, within, tolerance }) => {
      const redAt = nativeImage.createFromDataURL(redPixel).toBitmap()[0] === 255 ? 0 : 2;
      const image = nativeImage.createFromDataURL(dataUrl);
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      const near = (red: number, green: number, blue: number) =>
        Math.abs(red - rgb[0]) <= tolerance &&
        Math.abs(green - rgb[1]) <= tolerance &&
        Math.abs(blue - rgb[2]) <= tolerance;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      const x0 = Math.max(0, Math.floor(within.x));
      const y0 = Math.max(0, Math.floor(within.y));
      const x1 = Math.min(width, Math.ceil(within.x + within.width));
      const y1 = Math.min(height, Math.ceil(within.y + within.height));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const offset = (y * width + x) * 4;
          const red = bitmap[offset + redAt]!;
          const green = bitmap[offset + 1]!;
          const blue = bitmap[offset + 2 - redAt]!;
          if (near(red, green, blue)) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
      }
      return maxX < 0
        ? null
        : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
    },
    { dataUrl, redPixel: RED_PIXEL, rgb, within, tolerance },
  );
}

function scaled(rect: DipRect, scale: number, inset = 0): DipRect {
  return {
    x: (rect.x + inset) * scale,
    y: (rect.y + inset) * scale,
    width: (rect.width - 2 * inset) * scale,
    height: (rect.height - 2 * inset) * scale,
  };
}

function expectBoxNear(
  label: string,
  box: DipRect | null,
  expected: DipRect,
  tolerance: number,
): void {
  expect(box, `${label}: no pixels`).not.toBeNull();
  const detail = `${label}: ${JSON.stringify({ box, expected })}`;
  expect(Math.abs(box!.x - expected.x), detail).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(box!.y - expected.y), detail).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(box!.width - expected.width), detail).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(box!.height - expected.height), detail).toBeLessThanOrEqual(tolerance);
}

async function setPreviewZoom(factor: number): Promise<void> {
  await s().app.evaluate(
    ({ webContents }, { origin, factor }) => {
      webContents
        .getAllWebContents()
        .find((candidate) => !candidate.isDestroyed() && candidate.getURL().startsWith(origin))
        ?.setZoomFactor(factor);
    },
    { origin: fixtureOrigin(), factor },
  );
}

async function relaunch(switches: string[]): Promise<void> {
  await closeElectron();
  const relaunched = await launchElectron(s(), switches);
  s().app = relaunched.app;
  s().window = relaunched.window;
  await attachPreview(ROUTE_VARIANTS.settings);
}

test("capture pixels stay on the target at preview zoom 0.8, 1 and 1.5 and at DPR 1 and 2", async () => {
  const testInfo = test.info();
  testInfo.setTimeout(420_000);
  const natural = await s().app.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor);
  record(testInfo, "natural-scale-factor", String(natural));
  // Exercise both forced branches on every host, including forced DPR 1 on
  // non-Retina machines. Natural capture remains a separate baseline.
  const runs = [
    { dpr: natural, switches: [] as string[] },
    ...[1, 2].map((dpr) => ({ dpr, switches: [`--force-device-scale-factor=${dpr}`] })),
  ];
  let forced = false;
  try {
    for (const run of runs) {
      if (run.switches.length > 0 || forced) {
        await relaunch(run.switches);
        forced = run.switches.length > 0;
      }
      const scaleFactor = await s().app.evaluate(
        ({ screen }) => screen.getPrimaryDisplay().scaleFactor,
      );
      expect(scaleFactor).toBe(run.dpr);
      for (const layout of ["direct", "notes"] as const) {
        const tabId = layout === "direct" ? TAB_ID : UI_TAB_ID;
        if (layout === "direct") {
          // 800 DIPs keeps DPR 2 below the 2000-pixel reduction bound.
          await attachPreview(ROUTE_VARIANTS.settings, { x: 0, y: 0, width: 800, height: 600 });
        } else {
          await setHostWindowSize(1280, 900);
          await showRendererPreview();
          const notes = s().window.getByRole("button", { name: /^Annotations, / });
          if ((await notes.getAttribute("aria-expanded")) === "false") await pressControl(notes);
          const bounds = await expectViewOnHost(testInfo, `capture-notes-dpr-${run.dpr}`);
          expect(bounds.x).toBeGreaterThan(0);
          expect(bounds.y).toBeGreaterThan(0);
          expect(bounds.width).toBeLessThanOrEqual(1000);
        }
        for (const zoom of [0.8, 1, 1.5]) {
          await setPreviewZoom(zoom);
          // The white surround covers the search window: the fixture's text
          // would otherwise show through the highlight's outer ring, where its
          // LCD antialiasing (native windows only) has highlight-like pixels.
          const surround = Math.ceil((CAPTURE_SEARCH_MARGIN + 1) / (run.dpr * zoom));
          await inPreview(
            `(() => { document.getElementById(${JSON.stringify(MARKER_ID)})?.remove(); const marker = document.createElement("div"); marker.id = ${JSON.stringify(MARKER_ID)}; Object.assign(marker.style, { position: "fixed", left: "200px", top: "140px", width: "160px", height: "90px", background: "rgb(255, 0, 255)", boxShadow: "0 0 0 ${surround}px white", zIndex: "2147480000" }); document.body.append(marker); return true; })()`,
          );
          const { descriptor, rect } = await captureElement(`#${MARKER_ID}`, 0, zoom, tabId);
          const pending = await readPending(descriptor.captureId);
          const label = `${run.switches.length ? "forced" : "natural"}-${layout}-dpr-${run.dpr}-zoom-${zoom}`;
          try {
            expect(pending.capture.target.kind).toBe("element");
            const geometry = pending.capture.geometry!;
            expect(geometry.zoomFactor).toBeCloseTo(zoom, 2);
            expect(geometry.devicePixelRatio).toBeCloseTo(run.dpr * zoom, 1);
            expect(pending.imageDataUrl, `${label}: image`).toBeTruthy();
            const scale = geometry.image!.scale;
            expect(geometry.image!.reduced, `${label}: full native scale`).toBe(false);
            expect(scale).toBeCloseTo(run.dpr * zoom, 1);
            if (pending.capture.target.kind !== "element") throw new Error(label);
            const target = pending.capture.target.rect;
            record(
              testInfo,
              label,
              JSON.stringify({
                geometry,
                target,
                rect,
                tag: pending.capture.target.anchor.semantic.tagName,
              }),
            );
            // The recorded target matches the page's own layout.
            expect(Math.abs(target.x - rect.x)).toBeLessThanOrEqual(1);
            expect(Math.abs(target.y - rect.y)).toBeLessThanOrEqual(1);
            expect(Math.abs(target.width - rect.width)).toBeLessThanOrEqual(1);
            // The highlight's border box is the target, and the marker shows
            // inside its 2 CSS px border, both within a device pixel or two.
            const tolerance = Math.max(2, Math.ceil(scale) + 1);
            const expected = scaled(target, scale);
            const search = {
              x: expected.x - CAPTURE_SEARCH_MARGIN,
              y: expected.y - CAPTURE_SEARCH_MARGIN,
              width: expected.width + 2 * CAPTURE_SEARCH_MARGIN,
              height: expected.height + 2 * CAPTURE_SEARCH_MARGIN,
            };
            const highlight = await colorBox(pending.imageDataUrl!, SELECTED_HIGHLIGHT_RGB, search);
            const marker = await colorBox(pending.imageDataUrl!, TINTED_MARKER_RGB, search);
            record(testInfo, `${label}-pixels`, JSON.stringify({ highlight, marker, expected }));
            const attachCapture = () =>
              testInfo.attach(`${label}.png`, {
                body: Buffer.from(pending.imageDataUrl!.split(",")[1]!, "base64"),
                contentType: "image/png",
              });
            try {
              expectBoxNear(`${label} highlight`, highlight, expected, tolerance);
              expectBoxNear(`${label} marker`, marker, scaled(target, scale, 2), tolerance);
            } catch (error) {
              // The image is the only evidence of what the stray pixels are,
              // and CI keeps attachments only from the failing case.
              await attachCapture();
              throw error;
            }
            if (zoom === 1) await attachCapture();
          } finally {
            await preview("discardPendingCapture", descriptor.captureId);
          }
        }
        await setPreviewZoom(1);
        await inPreview(`document.getElementById(${JSON.stringify(MARKER_ID)})?.remove(); true`);
        if (layout === "notes") await restoreDirectPreview();
      }
      await expectNoCodexLaunch();
    }
  } finally {
    if (forced) await relaunch([]);
    else await setPreviewZoom(1).catch(() => undefined);
  }
});

test("profile storage and logs contain no synthetic secret", async () => {
  // Stop the app first so every buffered log and spool write is on disk.
  await closeElectron();
  await expectNoCodexLaunch();
  const scan = await findSyntheticSecrets([s().profile.dataDir, s().profile.logDir]);
  expect(scan.scannedFiles).toBeGreaterThan(0);
  expect(scan.hits).toEqual([]);
});
