import type { ConnectionList } from "@orkestrator/protocol/connections";
import { createLogger, formatLogError, startRendererLogVocabulary } from "@/lib/logger";
import { emitDesktopStartupMarker } from "./desktop-startup-marker";

const log = createLogger("web.startup");

type DesktopApi = Pick<NonNullable<Window["orkestrator"]>, "invoke" | "connections">;
/** The Local backend's database upgrade, or null when none is running. */
type UpgradeProgress = NonNullable<ConnectionList["startupUpgrade"]> | null;
type ConnectionResult = "ready" | "bridge-unavailable" | "backend-unavailable";
interface StartupTimer {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}
const browserTimer: StartupTimer = {
  set: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * One bounded startup attempt; never overlap or retry a hung IPC request.
 *
 * The first window opens while the Local backend starts (efficiency plan item
 * 3005). Until main has bound it to its connection, the connection-list
 * request answers `starting`: each such answer restarts the deadline, so a
 * slow backend start keeps the connecting state rather than the failure
 * screen, while a main process that stops answering still times out. Main
 * then reloads the window, and the reloaded document's check succeeds. A
 * `failed` answer (the backend did not start) ends the wait at once.
 *
 * `get_config` is the readiness proof for a Local backend: its answer is
 * discarded, but a backend that hangs or keeps failing it shows the failure
 * screen rather than a workspace that cannot load. `onReachable` runs once,
 * when the connection list has answered and only that proof is still out,
 * so the caller can load the renderer meanwhile (UI-performance item 1003).
 * The preload is ready and main has bound the window to its connection by
 * then, so the modules may choose a transport and capture the desktop APIs.
 */
export function waitForDesktopConnection({
  // The early renderer import can replace `orkestrator` with the composed
  // gateway transport. Readiness retries still go through preload IPC.
  getApi = () => window.orkestratorDesktopHost?.api ?? window.orkestrator,
  timeoutMs = 10_000,
  retryDelayMs = 250,
  timer = browserTimer,
  onReachable,
  onUpgrade,
}: {
  getApi?: () => DesktopApi | undefined;
  timeoutMs?: number;
  retryDelayMs?: number;
  timer?: StartupTimer;
  onReachable?: () => void;
  /** Told with each `starting` answer whether a database upgrade is what it waits for. */
  onUpgrade?: (progress: UpgradeProgress) => void;
} = {}): Promise<ConnectionResult> {
  return new Promise((resolve) => {
    let finished = false;
    let reached = false;
    const reach = () => {
      if (reached || !onReachable) return;
      reached = true;
      try {
        onReachable();
      } catch {
        // The caller's own start repeats the work and reports its failure.
      }
    };
    let retry: unknown;
    let failure: ConnectionResult = "bridge-unavailable";
    const finish = (result: ConnectionResult) => {
      if (finished) return;
      finished = true;
      timer.clear(deadline);
      if (retry !== undefined) timer.clear(retry);
      resolve(result);
    };
    let deadline = timer.set(() => finish(failure), timeoutMs);
    const attempt = async () => {
      try {
        const api = getApi();
        if (typeof api?.invoke === "function" && typeof api.connections?.list === "function") {
          // This round trip proves the preload and trusted IPC route both work.
          const connections = await api.connections.list();
          if (finished) return;
          if (connections.startupState === "failed") {
            finish("backend-unavailable");
            return;
          }
          if (connections.startupState === "starting") {
            onUpgrade?.(connections.startupUpgrade ?? null);
            timer.clear(deadline);
            deadline = timer.set(() => finish(failure), timeoutMs);
            retry = timer.set(() => void attempt(), retryDelayMs);
            return;
          }
          failure = "backend-unavailable";
          // Remote connection recovery/settings remain accessible when a remote
          // host is offline. A permanently failed Local backend is mountable too:
          // App owns its degraded-state banner and connection switching remains
          // available, while another reload cannot revive the backend process.
          if (connections.activeConnectionId === "local" && connections.localAvailable) {
            const proof = api.invoke("get_config");
            reach();
            await proof;
          }
          finish("ready");
          return;
        }
      } catch {
        // Requests and their responses can contain private data. Only the
        // phase is reported, once the bounded recovery attempt has expired.
      }
      if (!finished) retry = timer.set(() => void attempt(), retryDelayMs);
    };
    void attempt();
  });
}

export function isDesktopRenderer(target: Pick<Window, "location" | "navigator">): boolean {
  // A missing preload cannot identify itself. Packaged windows use file:;
  // development Electron windows use HTTP and carry Electron's user agent.
  return target.location.protocol === "file:" || /\bElectron\//.test(target.navigator.userAgent);
}

/**
 * The static frame `index.html` paints before any script runs (UI-performance
 * item 2002, LA-2). While it is there it is the starting screen; the failure
 * screen replaces it, and React's first commit removes it.
 */
export const STARTUP_FRAME_SELECTOR = "[data-startup-frame]";

function showStartupScreen(document: Document, failed: boolean, reload: () => void): void {
  const root = document.getElementById("root");
  if (!root) return;
  // The frame already says "Starting…" in the shell's own shape; replacing it
  // with a text panel would only flash a second starting screen.
  if (!failed && root.querySelector(STARTUP_FRAME_SELECTOR)) return;
  const panel = document.createElement("main");
  panel.className =
    "flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-8 text-center text-foreground";
  panel.setAttribute("role", failed ? "alert" : "status");
  const heading = document.createElement("h1");
  heading.className = "text-xl font-semibold";
  heading.textContent = failed ? "Orkestrator couldn’t connect" : "Starting Orkestrator…";
  const description = document.createElement("p");
  description.className = "max-w-md text-sm text-muted-foreground";
  description.textContent = failed
    ? "The app couldn’t finish starting. Reload the window to try again. If this continues, quit and reopen Orkestrator."
    : "Connecting to your workspace…";
  panel.append(heading, description);
  if (failed) {
    const button = document.createElement("button");
    button.type = "button";
    button.className =
      "rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus-hairline focus-hairline-outset";
    button.textContent = "Reload window";
    button.addEventListener("click", reload);
    panel.append(button);
  }
  root.replaceChildren(panel);
}

/**
 * Says in the launch window that the data is being upgraded, inside the static
 * frame when it is still there. A finished upgrade puts back what it replaced.
 * Returns the function that shows each report.
 */
function upgradeScreen(document: Document): (progress: UpgradeProgress) => void {
  let shown: { host: Element; before: Node[]; steps: HTMLElement; bar: HTMLElement } | null = null;
  const show = () => {
    const root = document.getElementById("root");
    if (!root) return null;
    const host =
      root.querySelector(`${STARTUP_FRAME_SELECTOR} .ork-startup-main`) ??
      root.querySelector('main[role="status"]') ??
      root;
    const panel = document.createElement("section");
    panel.className = "flex max-w-md flex-col items-center gap-3 px-8 text-center text-foreground";
    panel.setAttribute("role", "status");
    const heading = document.createElement("h1");
    heading.className = "text-xl font-semibold";
    heading.textContent = "Upgrading your data…";
    const description = document.createElement("p");
    description.className = "text-sm text-muted-foreground";
    description.textContent =
      "Orkestrator is upgrading its database for this version. This can take several minutes. Leave the app open until it finishes.";
    const track = document.createElement("div");
    track.className = "mt-1 h-1 w-64 overflow-hidden rounded-full bg-muted";
    track.setAttribute("aria-hidden", "true");
    const bar = document.createElement("div");
    bar.className = "h-full rounded-full bg-primary";
    track.append(bar);
    const steps = document.createElement("p");
    steps.className = "text-sm text-muted-foreground";
    panel.append(heading, description, track, steps);
    const before = Array.from(host.childNodes);
    host.replaceChildren(panel);
    return { host, before, steps, bar };
  };
  return (progress) => {
    if (!progress) {
      shown?.host.replaceChildren(...shown.before);
      shown = null;
      return;
    }
    shown ??= show();
    if (!shown) return;
    const { completed, total } = progress;
    const text =
      completed < total
        ? `${completed} of ${total} steps complete`
        : `${completed} of ${total} steps complete. Finishing…`;
    // Written only when it changes, so a screen reader announces each step once.
    if (shown.steps.textContent === text) return;
    shown.steps.textContent = text;
    shown.bar.style.width = `${total > 0 ? (completed / total) * 100 : 0}%`;
  };
}

/**
 * Calls `onCommit` once, when `#root` next holds the workspace's first React
 * commit, which replaces the startup screen. The static startup frame does
 * not count: a change that leaves it in place, or leaves `#root` empty, keeps
 * waiting, so the marker fires only for a mounted app. A mutation observer
 * rather than an animation frame, because a hidden window (`dev:test`) never
 * runs animation frames. Returns a function that stops waiting.
 */
export function onFirstRootCommit(document: Document, onCommit: () => void): () => void {
  const root = document.getElementById("root");
  const Observer = document.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (!root || typeof Observer !== "function") return () => undefined;
  const observer = new Observer(() => {
    if (!root.firstElementChild || root.querySelector(STARTUP_FRAME_SELECTOR)) return;
    observer.disconnect();
    onCommit();
  });
  observer.observe(root, { childList: true });
  return () => observer.disconnect();
}

/**
 * `prepare` starts loading the renderer once the connection is reachable,
 * while its readiness proof is still out (`waitForDesktopConnection`); `start`
 * runs only when the connection is ready, and must reuse that load.
 */
export async function startDesktopRenderer({
  start,
  prepare,
  target = window,
  connect = waitForDesktopConnection,
}: {
  start(): Promise<void>;
  prepare?: () => void;
  target?: Pick<Window, "location" | "navigator" | "document">;
  connect?: (options: {
    onReachable?: () => void;
    onUpgrade?: (progress: UpgradeProgress) => void;
  }) => Promise<ConnectionResult>;
}): Promise<void> {
  const desktop = isDesktopRenderer(target);
  let stopWaitingForMount: () => void = () => undefined;
  try {
    if (desktop) {
      showStartupScreen(target.document, false, () => target.location.reload());
      emitDesktopStartupMarker("checking");
      const result = await connect({
        ...(prepare ? { onReachable: prepare } : {}),
        onUpgrade: upgradeScreen(target.document),
      });
      if (result !== "ready") {
        showStartupScreen(target.document, true, () => target.location.reload());
        emitDesktopStartupMarker(result);
        startRendererLogVocabulary();
        return;
      }
      emitDesktopStartupMarker("ready");
      // The launch timing's `workspace-mounted` stage (efficiency plan 3005).
      stopWaitingForMount = onFirstRootCommit(target.document, () =>
        emitDesktopStartupMarker("mounted"),
      );
    }
    await start();
  } catch (error) {
    stopWaitingForMount();
    emitDesktopStartupMarker("renderer-load-failed");
    log.error("renderer.load-failed", { error: formatLogError(error) });
    showStartupScreen(target.document, true, () => target.location.reload());
    startRendererLogVocabulary();
  }
}
