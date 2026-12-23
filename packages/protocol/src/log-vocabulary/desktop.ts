import { defineLogAreas, ESSENTIAL_ERROR_FIELDS, THROTTLE_LOG_EVENTS } from "./define.js";

/** What `backend.exited` keeps: the error's identity and how the exit was classified. */
const BACKEND_EXIT_FIELDS = {
  ...ESSENTIAL_ERROR_FIELDS,
  exitCause: "label",
  ranForMs: "number",
  oomKills: "number",
  crashReport: "boolean",
} as const;

export const DESKTOP_LOG_AREAS = defineLogAreas({
  desktop: {
    description: "The Electron main process: startup, windows, quit and the Local backend's life.",
    events: {
      "scope.opened": "Desktop node scope through the bound hello.",
      "invoke.slow": "Desktop invoke response and parse times.",
      "backend.docker-context-seed-failed":
        "An agent-test profile fell back to the default Docker context.",
      "backend.exited": {
        description:
          "The Local backend exited unexpectedly; Local work is unavailable. `error.exitCode` and `error.signal` say how, `exitCause` classifies it (`backend-exit.ts`), `ranForMs` is how long it had been ready, `oomKills` the OOM kills its cgroup counted meanwhile (Linux) and `crashReport` whether Bun printed a crash report.",
        essential: true,
        fields: BACKEND_EXIT_FIELDS,
      },
      "backend.exited-recovering": {
        description:
          "The Local backend exited just after a remote update; relaunching unattended. The same fields as `backend.exited`.",
        essential: true,
        fields: BACKEND_EXIT_FIELDS,
      },
      "backend.keychain-link-remove-failed":
        "An agent-test profile kept a legacy link to the host keychain.",
      "backend.start-failed": {
        description:
          "The Local backend did not start. Saved remote machines can still be used when available.",
        essential: true,
        fields: ESSENTIAL_ERROR_FIELDS,
      },
      "clipboard.write-failed": "Writing text to the system clipboard failed.",
      "dev-mode.ignored-packaged":
        "A packaged app was launched with ELECTRON_DEV=1 and ignored it; it loads its bundled renderer.",
      "instance.already-running": "Another instance holds this data directory; this one will quit.",
      "keep-awake.changed": "The user switched keeping this computer awake on or off.",
      "keep-awake.refused":
        "Keeping this computer awake could not be turned on. `reason` is `refused` (Electron's `powerSaveBlocker` did not start), `no-service` (Linux: no session service takes the request) or `unknown-service` (Linux: the session bus could not be asked).",
      "keep-awake.save-failed":
        "The keep-awake choice could not be saved, so the next start uses the previous one. The window that asked says so.",
      "main-thread.stalled": {
        description:
          "A timer fired late, so windows, IPC and the stdout reader waited. `cpuMs` is the CPU time the process used in the window: near `lagMs` the main thread was busy, far below it the thread waited. Time the host slept is not in `lagMs` (see `main-thread.host-suspended`); `hostSuspendedMs` says how much was taken out of a stall that remained.",
        essential: true,
        minLevel: "error",
        fields: {
          lagMs: "number",
          intervalMs: "number",
          cpuMs: "number",
          hostSuspendedMs: "number",
        },
      },
      "main-thread.host-suspended": {
        description:
          "A main-thread timer fired late because the machine slept (its CPU time counters stopped, or the OS announced the sleep through Electron's `powerMonitor`), not because the thread was held, so it is not a stall. `suspendedMs` is the sleep, `lagMs` the whole lateness, `announcedMs` the part the OS announced (absent when only the counters found it) and `suppressed` the suspensions not written since the last line.",
        essential: true,
        fields: {
          suspendedMs: "number",
          lagMs: "number",
          intervalMs: "number",
          suppressed: "number",
          announcedMs: "number",
        },
      },
      "menu.open-external-failed":
        "A menu item could not open its page in the default browser (Help → Release Notes).",
      "node-listen.failed": "A node listener notification could not be applied.",
      "permission-splash.failed":
        "The macOS file access explanation window could not be shown; the permission probe continued.",
      "power-events.unavailable":
        "Electron's `powerMonitor` could not be subscribed to, so the main-thread stall monitor tells a sleep from a stall by the host CPU counters alone.",
      "process-memory":
        "Development only: working set per Electron process type, sampled on an interval.",
      "process-memory.failed": "Development only: one process memory sample could not be read.",
      "quit.signal-received": {
        description:
          "The desktop received SIGTERM or SIGHUP. `backendWaitMs` caps the remaining drain wait. `quitAlreadyRequested` indicates whether a quit request had already reached Electron's before-quit event.",
        essential: true,
        fields: { signal: "label", backendWaitMs: "number", quitAlreadyRequested: "boolean" },
      },
      "quit.signal-repeated": "Another termination signal arrived during shutdown and was ignored.",
      "quit.stopping-backend": "The app is quitting and has asked the Local backend to stop.",
      "realm-partitions.list-failed":
        "The partitions directory could not be read, so retired workspace realm storage stays until the next start.",
      "realm-partitions.remove-failed":
        "Some retired workspace realm storage directories could not be removed; count says how many.",
      "realm-partitions.removed":
        "Retired workspace realm storage was removed at startup; count says how many directories.",
      "relaunch.schedule-failed":
        "The AppImage relaunch waiter failed or an update restart was skipped because shutdown was unconfirmed.",
      "relaunch.service-register-failed":
        "The AppImage relaunch service was refused; using a detached waiter.",
      "renderer.gone-giving-up": "A renderer kept dying, so the window is no longer reloaded.",
      "renderer.gone-reloading": "A renderer died and the window is being reloaded.",
      "renderer.reload-failed": "Reloading a window after its renderer died failed.",
      "restart-prompt.failed": "A native restart prompt could not be shown.",
      "saved-machines.attach-failed": "Saved machines were not imported into the command node yet.",
      "saved-machines.attached": "Saved machines were imported into the local command node.",
      "startup.failed": "The application failed to start.",
      "uncaught-exception": {
        description: "The main process hit an uncaught exception.",
        essential: true,
        fields: ESSENTIAL_ERROR_FIELDS,
      },
      "uncaught-exception.dialog-failed": "The uncaught exception sheet could not be shown.",
      "window.create-failed": "A menu-driven new window could not be created.",
      "window.recreate-failed": "The main window could not be recreated on activation.",
      "window.second-launch-failed": "A second launch could not open a window.",
    },
  },
  "desktop.startup": {
    description:
      "Renderer startup markers and renderer process failures. These are the only events the renderer can place in the persistent log.",
    // Support recipes and docs/architecture/bridge-diagnostics.md search for this.
    tag: "DesktopStartup",
    events: {
      "backend-unavailable": "The renderer could not complete a Local backend read in time.",
      "bridge-unavailable": "The preload API or connection-list IPC did not answer.",
      checking: "The renderer began waiting for the desktop connection.",
      "page-load-failed": "Chromium failed to load the main document.",
      "preload-failed": "Electron rejected the preload script.",
      ready: "The renderer reached the desktop connection and may mount the workspace.",
      mounted:
        "The renderer's workspace committed its first render into the window (it replaced the startup screen).",
      "renderer-error": "An uncaught error occurred while the renderer was starting.",
      "renderer-gone": "A renderer process exited.",
      "renderer-load-failed": "Importing or mounting the application failed.",
      "unhandled-rejection": "An unhandled rejection occurred while the renderer was starting.",
    },
  },
  "desktop.launch": {
    description:
      "Timing marks along the path from launching the desktop to its first window. Stage names and milliseconds only.",
    events: {
      mark: "The launch reached a stage; atMs is since the main process started, stepMs since the previous mark.",
      complete:
        "The first window was shown and its workspace mounted; one line with every stage's atMs, for reading a launch at a glance.",
      "toolchain.full-check-ready":
        "The periodic full toolchain check ran after the first window; durationMs is how long it took.",
      "toolchain.full-check-aborted": "The periodic full toolchain check was cancelled on quit.",
      "toolchain.full-check-failed":
        "The periodic full toolchain check after the first window failed; the next launch repeats it.",
    },
  },
  "desktop.permissions": {
    description: "Permission requests refused on the renderer's session.",
    events: {
      denied: "A renderer asked for a permission the policy does not grant.",
    },
  },
  "desktop.webrequest": {
    description:
      "Main-process webRequest listeners on Electron sessions. Listener names only; never a URL, header or error message.",
    events: {
      "listener.failed-closed":
        "A listener's decision threw or rejected, so it answered with its fail-closed response.",
      "observer.failed":
        "A listener with no callback (a redirect observer) threw; its fallback ran.",
      "callback.failed": "Electron's webRequest callback threw while a listener answered.",
      ...THROTTLE_LOG_EVENTS,
    },
  },
  "desktop.dialog": {
    description: "Native dialogs, whose modal loops hold the main thread while they are open.",
    events: {
      "attention-failed": "A dialog could not ask for the user's attention.",
      closed: "A native dialog closed.",
      "hidden-cancelled": "A hidden profile cancelled a dialog without opening native UI.",
      "no-display-cancelled":
        "A headless Electron with no display cancelled a dialog instead of opening native UI.",
      "open-failed": "A dialog could not open; it was answered as cancelled.",
      opening: "A native dialog is opening.",
      "preview-beforeunload-ignored": "A browser preview's beforeunload handler was ignored.",
      "quitting-cancelled":
        "A dialog with no open window to attach to was cancelled because the app is quitting.",
      "renderer-beforeunload-cancelled": "A renderer's beforeunload handler cancelled an unload.",
    },
  },
  "backend.client": {
    description: "The desktop's HTTP and event stream client for a backend.",
    events: {
      "event-stream.disconnected": "The event stream dropped; the client reconnects with backoff.",
      "event-stream.malformed-frame": "An event stream frame could not be parsed and was dropped.",
      "terminal-socket.opened":
        "A leaf terminal WebSocket became ready; route is direct or relay, durationMs the handshake.",
      "terminal-socket.closed":
        "A leaf terminal WebSocket closed; code is the close code, pending the input it failed.",
      "terminal-socket.fallback":
        "A leaf or relay refused the terminal WebSocket upgrade; input uses HTTP and shown terminals' output a filtered event stream for a while. status is the HTTP status.",
      "terminal-socket.output-desync":
        "The leaf dropped output for a shown terminal's channel; it is subscribed again. reason is the leaf's desync reason.",
      "terminal-output.stream-disconnected":
        "The filtered event stream carrying shown terminals' output as a fallback dropped; it reconnects with backoff.",
      "terminal-socket.protocol-error":
        "A terminal WebSocket frame could not be parsed; the socket was closed.",
    },
  },
  connections: {
    description: "The desktop's saved machines and active connection.",
    events: {
      "catalogue.legacy-read-failed": "The previous connection list could not be read to migrate.",
      "catalogue.restored-from-backup": "The device catalogue was unreadable; the backup was used.",
      "restore.failed": "The previous remote connection could not be restored; using Local.",
      "remote-access.key-not-saved":
        "The Remote access controller key could not be read or saved, so this run uses a new key.",
      "remote-access.key-store-timeout":
        "The credential store did not answer for the Remote access controller key, so this run uses a new key.",
      "secure-storage.waiting": "Startup is waiting on an operating system keychain prompt.",
    },
  },
  workspaces: {
    description: "Node workspaces (node scopes) the desktop holds on other machines.",
    events: {
      "route.moved-direct": "A relayed workspace moved to its direct route.",
      "workspace.opened":
        "The command node issued a node workspace grant; durationMs is the open_node_workspace call.",
      "workspace.route-probed":
        "One route of a node workspace was probed; outcome is fixed, durationMs the probe.",
    },
  },
  toolchain: {
    description: "Preparing the pinned agent toolchain at desktop startup.",
    events: {
      "bootstrap-progress.show-failed": "The toolchain progress window could not be shown.",
      "prepare.failed": "Preparing the pinned agent tools failed.",
      "prepare.ready":
        "The pinned agent tools were verified and activated; durationMs is how long startup waited.",
    },
  },
  "artifact-host": {
    description: "Live artifact hosts in the desktop app.",
    events: {
      "host.ended": "A host ended; fields count its blocked and rejected requests by reason.",
    },
  },
});
