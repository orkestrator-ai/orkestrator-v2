type QuitApp = Pick<Electron.App, "on" | "quit">;

/**
 * Quits when the last window closes, but never before startup has produced one.
 *
 * First-run startup is a sequence of windows with gaps between them. The agent
 * platform picker closes the moment the user chooses, and the toolchain
 * progress window is created asynchronously afterwards, so for a moment the
 * process owns no window at all. Everywhere except macOS `window-all-closed`
 * quits, which turned that gap into "the button did nothing and the app
 * disappeared": the process exited mid-startup, before the selection had even
 * been written to disk.
 *
 * The gate covers the whole startup sequence rather than one window, so a later
 * step that briefly owns no window cannot reintroduce the gap. Setup windows
 * handle an unsolicited close explicitly; known programmatic handoffs are the
 * only pre-main windowless periods left for this global policy to ignore.
 */
export function registerWindowAllClosedQuit(options: {
  app: QuitApp;
  platform: NodeJS.Platform;
  /**
   * Quit even on macOS. An `agent-test` profile is supervised by a launcher
   * that waits for the process to exit, so a windowless app that lingers in the
   * dock would hang the run.
   */
  alwaysQuit: boolean;
}): { markMainWindowCreated(): void } {
  let hasCreatedMainWindow = false;
  options.app.on("window-all-closed", () => {
    if (!hasCreatedMainWindow) return;
    if (options.platform !== "darwin" || options.alwaysQuit) options.app.quit();
  });
  return {
    markMainWindowCreated(): void {
      hasCreatedMainWindow = true;
    },
  };
}

/**
 * Turns a request to open the app while it is quitting into a relaunch.
 *
 * `before-quit` detaches from a service or stops a desktop-owned backend, but the process lingers while the
 * log flush holds `will-quit` open. macOS "Quit & Reopen" (after a privacy
 * grant such as Full Disk Access) asks LaunchServices to open the app during
 * that window; LaunchServices finds the dying process and sends it a reopen
 * instead of starting a new one. Answering with a window leaves a renderer
 * bound to a closed connection, and no fresh process is started to replace it.
 * Relaunching after exit gives the user the new instance they asked for.
 */
export function registerQuitReopenRelaunch(options: {
  app: Pick<Electron.App, "on" | "relaunch">;
  /** Agent-test launchers supervise one process; never spawn a replacement. */
  allowRelaunch: boolean;
  /** Replaces `app.relaunch()`; an AppImage must restart from its image file. */
  relaunch?: () => void;
}): {
  isQuitting(): boolean;
  /**
   * Relaunches once after the quit, with `relaunch` in place of the default. When
   * it throws, nothing is scheduled and a later call tries again.
   */
  scheduleRelaunch(relaunch?: () => void): void;
  deferReopenWhileQuitting(): boolean;
} {
  let quitting = false;
  let relaunchScheduled = false;
  const scheduleRelaunch = (relaunch = options.relaunch): void => {
    if (relaunchScheduled) return;
    if (relaunch) relaunch();
    else options.app.relaunch();
    relaunchScheduled = true;
  };
  options.app.on("before-quit", () => {
    quitting = true;
  });
  return {
    isQuitting: () => quitting,
    scheduleRelaunch,
    deferReopenWhileQuitting(): boolean {
      if (!quitting) return false;
      if (options.allowRelaunch && !relaunchScheduled) {
        scheduleRelaunch();
      }
      // The pending quit resumes after the logging shutdown flushes its tail.
      // A second quit here would bypass that will-quit hold.
      return true;
    },
  };
}

/** Startup promises can reject after before-quit has closed the connection. */
export function handleStartupFailure(options: {
  isQuitting(): boolean;
  error: unknown;
  /** May return a promise: the quit then waits for the failure to be answered. */
  report(error: unknown): void | Promise<void>;
  recover?(): boolean;
  quit(): void;
}): void {
  if (options.isQuitting() || options.recover?.()) return;
  const reported = options.report(options.error);
  if (reported) void reported.catch(() => undefined).finally(() => options.quit());
  else options.quit();
}
