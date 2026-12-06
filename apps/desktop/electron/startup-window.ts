import { LOCAL_CONNECTION_ID, type ConnectionList } from "@orkestrator/protocol/connections";
import {
  cleanupFailedDesktopWindow,
  releaseBoundWindowIfQuitting,
} from "./desktop-window-lifecycle.js";
import { STARTUP_DOCUMENT_QUERY } from "./startup-connection-gate.js";

/**
 * The first desktop window, opened while the Local backend starts (efficiency
 * plan item 3005).
 *
 * `openStartupWindow` creates it as soon as the toolchain and permission steps
 * are done, alongside the backend spawn. Its first document is tagged
 * (`startup-connection-gate.ts`), so it shows the renderer's connecting state
 * and never mounts the workspace. `bindStartupWindow` runs once the backend
 * has printed its ready line, its auth file has been read, its event stream is
 * open and the connections have initialised: it binds the window to its
 * connection, attaches the window's context, and loads the renderer again
 * without the tag. That document reads the window's identity and gateway as
 * every window's does, and mounts the workspace.
 */

export type StartupWindowLike = {
  isDestroyed(): boolean;
  destroy(): void;
  once(event: "closed", listener: () => void): unknown;
};

/** The startup tracker's two calls (`launch-timeline.ts` `trackStartupWindow`). */
export type StartupWindowTracker<W> = {
  created(window: W): void;
  loaded(): void;
};

export type StartupWindowDependencies<W extends StartupWindowLike> = {
  allocateSlot(): number;
  releaseSlot(slot: number): void;
  newScope(): string;
  /** True once: the first window in a process uses the legacy default session. */
  claimLegacyDefaultSession(): boolean;
  partitionFor(
    slot: number,
    connectionId: string,
    legacyDefaultSession: boolean,
  ): string | undefined;
  /**
   * Create the window and load its first document with `query`; `beforeLoad`
   * runs once the window exists and before anything loads.
   */
  createWindow(options: {
    partition: string | undefined;
    query: Record<string, string>;
    beforeLoad(window: W): void;
  }): Promise<W>;
  markMainWindowCreated(): void;
  bind(scope: string, connectionId: string): Promise<ConnectionList>;
  activeConnectionId(): string;
  releaseScope(scope: string): void;
  isQuitting(): boolean;
  quittingError(): Error;
  /** Register the window's context with its bound connection. */
  attach(window: W, scope: string, slot: number, activeConnectionId: string): void;
  /** The window's workspace document, without the startup tag. */
  loadWorkspace(window: W): Promise<void>;
  /** Marks `first-window-bound`. */
  bound(): void;
  /** The usual window on `connectionId`, when the startup one cannot be used. */
  openReplacement(connectionId: string): Promise<void>;
};

export type StartupWindowHandle<W> = {
  window: W;
  scope: string;
  slot: number;
  /** The connection its partition was chosen for. */
  partitionConnectionId: string;
  usesLegacyDefaultSession: boolean;
  /** From now the attached context's close handler owns the slot and scope. */
  markAttached(): void;
  /** Gives the slot back once, unless the window is attached. */
  releaseSlot(): void;
  /** The user closed it before it was attached. */
  closedWhileConnecting(): boolean;
};

export async function openStartupWindow<W extends StartupWindowLike>(
  deps: StartupWindowDependencies<W>,
  tracker: StartupWindowTracker<W>,
  persistedConnectionId: string | null,
): Promise<StartupWindowHandle<W>> {
  const partitionConnectionId = persistedConnectionId ?? LOCAL_CONNECTION_ID;
  const scope = deps.newScope();
  const slot = deps.allocateSlot();
  const usesLegacyDefaultSession = deps.claimLegacyDefaultSession();
  let attached = false;
  let slotReleased = false;
  const releaseSlot = () => {
    if (attached || slotReleased) return;
    slotReleased = true;
    deps.releaseSlot(slot);
  };
  let created: W | null = null;
  try {
    const window = await deps.createWindow({
      partition: deps.partitionFor(slot, partitionConnectionId, usesLegacyDefaultSession),
      query: { ...STARTUP_DOCUMENT_QUERY },
      beforeLoad: (createdWindow) => {
        created = createdWindow;
        tracker.created(createdWindow);
        // Closed while it connects: its slot goes back here. Once attached,
        // its context's close handler releases everything instead.
        createdWindow.once("closed", releaseSlot);
      },
    });
    // It is the user's main window from now: closing it follows the usual
    // all-windows-closed policy.
    deps.markMainWindowCreated();
    return {
      window,
      scope,
      slot,
      partitionConnectionId,
      usesLegacyDefaultSession,
      markAttached: () => {
        attached = true;
      },
      releaseSlot,
      closedWhileConnecting: () => !attached && window.isDestroyed(),
    };
  } catch (error) {
    const window = created as W | null;
    if (window && !window.isDestroyed()) window.destroy();
    releaseSlot();
    throw error;
  }
}

/**
 * Bind, attach and load the workspace document. Call only after the backend
 * is ready and the connections have initialised; a spawned backend is never
 * treated as ready here.
 */
export async function bindStartupWindow<W extends StartupWindowLike>(
  deps: StartupWindowDependencies<W>,
  handle: StartupWindowHandle<W>,
  tracker: StartupWindowTracker<W>,
): Promise<void> {
  const { window, scope, slot } = handle;
  // The user closed it while it connected; startup ends without a window,
  // as it would had they closed it after it opened.
  if (handle.closedWhileConnecting()) return;
  let connections: ConnectionList;
  try {
    connections = await deps.bind(scope, deps.activeConnectionId());
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    handle.releaseSlot();
    throw error;
  }
  // A quit may have stopped the Local backend while the binding was pending.
  if (
    releaseBoundWindowIfQuitting({
      isQuitting: deps.isQuitting,
      releaseScope: () => deps.releaseScope(scope),
      releaseSlot: handle.releaseSlot,
    })
  ) {
    throw deps.quittingError();
  }
  if (handle.closedWhileConnecting()) {
    deps.releaseScope(scope);
    handle.releaseSlot();
    return;
  }
  const activeConnectionId =
    connections.connections.find((connection) => connection.active)?.id ?? LOCAL_CONNECTION_ID;
  if (!handle.usesLegacyDefaultSession && activeConnectionId !== handle.partitionConnectionId) {
    // Its renderer partition belongs to the connection it expected to
    // restore. Open the usual window on the one that was bound instead.
    deps.releaseScope(scope);
    window.destroy();
    await deps.openReplacement(activeConnectionId);
    return;
  }
  handle.markAttached();
  try {
    deps.attach(window, scope, slot, activeConnectionId);
  } catch (error) {
    cleanupFailedDesktopWindow({
      window,
      registered: false,
      releaseScope: () => deps.releaseScope(scope),
      releaseSlot: () => deps.releaseSlot(slot),
    });
    throw error;
  }
  deps.bound();
  try {
    await deps.loadWorkspace(window);
  } catch (error) {
    // Closed during the load: its context's close handler released it.
    if (window.isDestroyed()) return;
    cleanupFailedDesktopWindow({
      window,
      registered: true,
      releaseScope: () => deps.releaseScope(scope),
      releaseSlot: () => deps.releaseSlot(slot),
    });
    throw error;
  }
  tracker.loaded();
}
