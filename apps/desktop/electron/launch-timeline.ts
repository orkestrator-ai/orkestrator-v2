import { desktopStartupEventOf } from "@orkestrator/protocol/debug-logging";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  BACKEND_STARTUP_PHASES,
  type BackendStartupPhase,
} from "@orkestrator/protocol/backend-startup";

/**
 * Timing marks along the path from launching the desktop to its first window
 * (efficiency plan item 3001). Each mark is one `desktop.launch` `mark` line
 * with the stage name, the milliseconds since the main process started, and
 * the milliseconds since the previous mark. Once the first window has loaded,
 * painted and mounted its workspace, one `complete` line carries every stage
 * at once.
 *
 * The lines are content-free: a stage is a fixed name from {@link LAUNCH_STAGES},
 * never a path, token or command line. `scripts/measure-launch.ts` reads them
 * from a `dev:test` profile's `electron.log`.
 */
export const DESKTOP_LAUNCH_STAGES = [
  /** `main.ts` finished evaluating its imports and top-level setup. */
  "main-evaluated",
  /** Electron's `whenReady` resolved and startup began. */
  "app-ready",
  /** The enabled agent platforms are known. */
  "platforms-selected",
  /** The pinned agent toolchain is verified and activated. */
  "toolchain-ready",
  /** The macOS permission probe settled (or was not needed). */
  "permissions-settled",
  /** The backend process was spawned. */
  "backend-spawned",
  /** The backend printed its ready line. */
  "backend-ready-line",
  /** The backend's auth file was read and its event stream opened. */
  "backend-connected",
  /** The connection manager finished `initialize()`. */
  "connection-initialised",
  /** The partition sweeps that must finish before any window finished. */
  "partitions-swept",
  /** The first main window was constructed (since 3005, while the backend starts). */
  "first-window-created",
  /**
   * The startup window, created while the backend started, was bound to its
   * initialised connection and began loading its workspace document (plan
   * item 3005).
   */
  "first-window-bound",
  /** The first main window loaded its renderer (its workspace document). */
  "first-window-loaded",
  /**
   * The first main window was ready to show (its first paint, hidden or not;
   * since 3005, its connecting state).
   */
  "first-window-shown",
  /**
   * The first main window's renderer committed its workspace's first render
   * (its `[DesktopStartup] mounted` marker, efficiency plan item 3005).
   */
  "workspace-mounted",
] as const;

export type DesktopLaunchStage = (typeof DESKTOP_LAUNCH_STAGES)[number];
/** A backend startup phase as the desktop saw its line arrive. */
export type BackendLaunchStage = `backend.${BackendStartupPhase}`;
export type LaunchStage = DesktopLaunchStage | BackendLaunchStage;

/** Stage names in their usual order. Stream open, load and paint can overlap. */
export const LAUNCH_STAGES: readonly LaunchStage[] = [
  ...DESKTOP_LAUNCH_STAGES.slice(0, DESKTOP_LAUNCH_STAGES.indexOf("backend-spawned") + 1),
  ...BACKEND_STARTUP_PHASES.map((phase): BackendLaunchStage => `backend.${phase}`),
  ...DESKTOP_LAUNCH_STAGES.slice(DESKTOP_LAUNCH_STAGES.indexOf("backend-spawned") + 1),
];

const KNOWN_STAGES = new Set<string>(LAUNCH_STAGES);

export function isLaunchStage(value: string): value is LaunchStage {
  return KNOWN_STAGES.has(value);
}

export type LaunchTimeline = {
  /** Record a stage once; later marks of the same stage are ignored. */
  mark(stage: LaunchStage): void;
  /** The backend printed a startup phase line. */
  backendPhase(phase: BackendStartupPhase): void;
  /** Milliseconds since the main process started, for each stage marked so far. */
  snapshot(): Partial<Record<LaunchStage, number>>;
};

export type LaunchTimelineSink = {
  mark(fields: { stage: LaunchStage; atMs: number; stepMs: number }): void;
  complete(fields: Partial<Record<LaunchStage, number>> & { totalMs: number }): void;
};

function defaultSink(): LaunchTimelineSink {
  const log = createLogger("desktop.launch");
  return {
    mark: (fields) => log.info("mark", fields),
    complete: (fields) => log.info("complete", fields),
  };
}

/**
 * `now` is milliseconds since the main process started: Node's
 * `performance.now()` counts from the process's time origin.
 */
export function createLaunchTimeline(
  options: { now?: () => number; sink?: LaunchTimelineSink } = {},
): LaunchTimeline {
  const now = options.now ?? (() => performance.now());
  const sink = options.sink ?? defaultSink();
  const marks = new Map<LaunchStage, number>();
  let previous = 0;
  let completed = false;
  const timeline: LaunchTimeline = {
    mark(stage) {
      if (completed || marks.has(stage)) return;
      const atMs = Math.round(now());
      marks.set(stage, atMs);
      sink.mark({ stage, atMs, stepMs: Math.max(0, atMs - previous) });
      previous = atMs;
      // The window's load and its first paint finish in either order; the
      // launch ends when both have and its workspace has mounted.
      if (
        marks.has("first-window-loaded") &&
        marks.has("first-window-shown") &&
        marks.has("workspace-mounted")
      ) {
        completed = true;
        sink.complete({ ...timeline.snapshot(), totalMs: atMs });
      }
    },
    backendPhase(phase) {
      timeline.mark(`backend.${phase}`);
    },
    snapshot() {
      return Object.fromEntries(marks) as Partial<Record<LaunchStage, number>>;
    },
  };
  return timeline;
}

/** The parts of a window and its renderer startup tracking reads. */
export type StartupWindowLike = {
  once(event: "ready-to-show" | "closed", callback: () => void): unknown;
  webContents?: {
    mainFrame?: unknown;
    on(
      event: "console-message",
      listener: (details: { frame?: unknown; message?: unknown }) => void,
    ): unknown;
  };
};

/**
 * Tracks the startup window's milestones: loaded and painted (`onReady`, which
 * starts deferred maintenance), and its workspace mounted, which the renderer
 * reports with its exact `[DesktopStartup] mounted` marker.
 */
export function trackStartupWindow(timeline: LaunchTimeline, onReady?: () => void) {
  let loaded = false;
  let painted = false;
  let closed = false;
  let failureShown = false;
  let finishWaitingForFailure: (() => void) | undefined;
  return {
    created(window: StartupWindowLike) {
      timeline.mark("first-window-created");
      window.once("closed", () => {
        closed = true;
        finishWaitingForFailure?.();
      });
      const contents = window.webContents;
      contents?.on("console-message", ({ frame, message }) => {
        if (closed || frame !== contents.mainFrame || typeof message !== "string") return;
        const event = desktopStartupEventOf(message);
        if (event === "mounted") timeline.mark("workspace-mounted");
        if (event === "backend-unavailable") {
          failureShown = true;
          finishWaitingForFailure?.();
        }
      });
      window.once("ready-to-show", () => {
        if (closed) return;
        timeline.mark("first-window-shown");
        painted = true;
        if (loaded) onReady?.();
      });
    },
    /** Give the tagged renderer time to publish its failure before reporting and quitting. */
    async waitForFailureScreen() {
      if (closed || failureShown) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          finishWaitingForFailure = undefined;
          resolve();
        };
        const timeout = setTimeout(finish, 1_000);
        finishWaitingForFailure = finish;
      });
    },
    loaded() {
      if (closed) return;
      timeline.mark("first-window-loaded");
      loaded = true;
      if (painted) onReady?.();
    },
  };
}
