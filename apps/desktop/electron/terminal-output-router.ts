/**
 * Which path carries each shown terminal's output for a leaf workspace
 * client in Electron main (`docs/architecture/remote-gateway.md`, "Leaf
 * terminals from the desktop").
 *
 * The workspace's main event stream carries no terminal output at all. A
 * terminal a window shows (one its renderer listens to) gets its output on
 * its own channel of the leaf's terminal WebSocket (`TerminalInputSocket`).
 * When the socket cannot carry it (an older leaf or relay refused the
 * upgrade, the leaf refused the channel, or the channel is not back within
 * `fallbackDelayMs`), its output comes on one filtered event stream
 * (`includeEvents`) holding just those terminals, as a browser's terminal
 * stream does. Terminals nobody shows travel on neither.
 *
 * Output is a live hint over the leaf's snapshot. Whenever a terminal's path
 * changes or reconnects without a continuous cursor, the router tells the
 * renderer with a `{ desynced: true }` frame, and the renderer reads its
 * snapshot again. The first path a terminal gets resolves its readiness
 * instead: the renderer reads its snapshot after that.
 *
 * Every timer here stops on `dispose`.
 */
import { ReconnectBackoff } from "@orkestrator/protocol/reconnect-backoff";
import type { TerminalOutputFrame, TerminalOutputRouteState } from "./terminal-input-socket.js";

export const TERMINAL_OUTPUT_EVENT_PREFIX = "terminal-output-";

/** Asks the renderer to read the terminal's snapshot again (`decodeTerminalOutputPayload`). */
export const TERMINAL_OUTPUT_RECONCILE_PAYLOAD = Object.freeze({ text: "", desynced: true });

export const TERMINAL_OUTPUT_ROUTER_DEFAULTS = {
  /** How long a terminal waits for its socket channel before the stream carries it. */
  fallbackDelayMs: 2_000,
  streamReconnectDelayMs: 1_000,
  streamMaxReconnectDelayMs: 30_000,
  streamHealthyAfterMs: 30_000,
  /** Shown terminals one client carries; more are not routed. */
  maxSessions: 256,
} as const;

export interface TerminalOutputStreamHandlers {
  onOpen(): void;
  onEvent(event: string, payload: unknown): void;
  /** The stream failed or ended by itself; `close()` reports nothing. */
  onError(): void;
}

export interface TerminalOutputStreamConnection {
  close(): void;
}

export interface TerminalOutputRouterOptions {
  socket: { setOutput(sessionId: string, wanted: boolean): void };
  /** Opens a filtered event stream for exactly these events. */
  openStream(
    events: readonly string[],
    handlers: TerminalOutputStreamHandlers,
  ): TerminalOutputStreamConnection;
  /** Hands a `terminal-output-<id>` event to the client's listener. */
  deliver(event: string, payload: unknown): void;
  fallbackDelayMs?: number;
  streamReconnectDelayMs?: number;
  maxSessions?: number;
}

type Route = {
  path: "pending" | "socket" | "stream";
  /** Readiness resolved: any later path change asks the renderer to reconcile. */
  announced: boolean;
  ready: Promise<void>;
  resolveReady: () => void;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
};

/** Content-free counters for tests and diagnostics. */
export interface TerminalOutputRouterStats {
  sessions: number;
  onSocket: number;
  onStream: number;
  pending: number;
  streamOpen: boolean;
  reconciles: number;
}

export class TerminalOutputRouter {
  private readonly routes = new Map<string, Route>();
  private readonly fallbackDelayMs: number;
  private readonly maxSessions: number;
  private readonly backoff: ReconnectBackoff;
  private stream: TerminalOutputStreamConnection | null = null;
  /** Sorted sessions the open (or opening) stream was asked for. */
  private streamSessions: string[] = [];
  private streamOpen = false;
  private streamRefreshQueued = false;
  private streamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private suspended = false;
  private disposed = false;
  private reconciles = 0;

  constructor(private readonly options: TerminalOutputRouterOptions) {
    this.fallbackDelayMs =
      options.fallbackDelayMs ?? TERMINAL_OUTPUT_ROUTER_DEFAULTS.fallbackDelayMs;
    this.maxSessions = options.maxSessions ?? TERMINAL_OUTPUT_ROUTER_DEFAULTS.maxSessions;
    const reconnectDelayMs =
      options.streamReconnectDelayMs ?? TERMINAL_OUTPUT_ROUTER_DEFAULTS.streamReconnectDelayMs;
    this.backoff = new ReconnectBackoff({
      initialDelayMs: reconnectDelayMs,
      maxDelayMs: Math.max(
        reconnectDelayMs,
        TERMINAL_OUTPUT_ROUTER_DEFAULTS.streamMaxReconnectDelayMs,
      ),
      healthyAfterMs: TERMINAL_OUTPUT_ROUTER_DEFAULTS.streamHealthyAfterMs,
    });
  }

  /** The terminals windows show now; output of any other terminal is not carried. */
  setSessions(sessionIds: Iterable<string>): void {
    if (this.disposed) return;
    const wanted = new Set<string>();
    for (const sessionId of sessionIds) {
      if (wanted.size >= this.maxSessions) break;
      wanted.add(sessionId);
    }
    for (const sessionId of Array.from(this.routes.keys())) {
      if (!wanted.has(sessionId)) this.remove(sessionId);
    }
    for (const sessionId of wanted) {
      if (!this.routes.has(sessionId)) this.add(sessionId);
    }
  }

  /**
   * Settles once a path carries this terminal's output, so a snapshot read
   * that follows cannot precede it; at once for a terminal not shown.
   */
  ready(sessionId: string): Promise<void> {
    return this.routes.get(sessionId)?.ready ?? Promise.resolve();
  }

  /** An output frame from the terminal's socket channel. */
  socketOutput(sessionId: string, frame: TerminalOutputFrame): void {
    if (!this.routes.has(sessionId)) return;
    this.options.deliver(`${TERMINAL_OUTPUT_EVENT_PREFIX}${sessionId}`, frame);
  }

  /** The terminal's socket channel changed state (`TerminalInputSocket` `onOutputRoute`). */
  socketRoute(
    sessionId: string,
    state: TerminalOutputRouteState,
    detail?: { continuous: boolean },
  ): void {
    const route = this.routes.get(sessionId);
    if (!route) return;
    switch (state) {
      case "ready": {
        this.clearFallback(route);
        const fromStream = route.path === "stream";
        route.path = "socket";
        if (fromStream) this.refreshStream();
        // Back from the stream, the socket's cursor says nothing about what
        // the stream delivered meanwhile.
        this.announce(sessionId, route, !fromStream && detail?.continuous === true);
        return;
      }
      case "lost":
        if (route.path !== "socket") return;
        route.path = "pending";
        this.startFallback(sessionId, route);
        return;
      case "unavailable":
        this.moveToStream(route);
        return;
    }
  }

  /** No verified route: drop the stream until `resume`. */
  suspend(): void {
    if (this.disposed) return;
    this.suspended = true;
    this.clearStreamReconnect();
    this.closeStream();
  }

  /** A route (or credential) is back: the stream opens again now. */
  resume(): void {
    if (this.disposed) return;
    this.suspended = false;
    this.clearStreamReconnect();
    this.closeStream();
    this.refreshStream();
  }

  getStats(): TerminalOutputRouterStats {
    let onSocket = 0;
    let onStream = 0;
    let pending = 0;
    for (const route of this.routes.values()) {
      if (route.path === "socket") onSocket += 1;
      else if (route.path === "stream") onStream += 1;
      else pending += 1;
    }
    return {
      sessions: this.routes.size,
      onSocket,
      onStream,
      pending,
      streamOpen: this.streamOpen,
      reconciles: this.reconciles,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const sessionId of Array.from(this.routes.keys())) this.remove(sessionId);
    this.clearStreamReconnect();
    this.closeStream();
  }

  private add(sessionId: string): void {
    let resolveReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const route: Route = {
      path: "pending",
      announced: false,
      ready,
      resolveReady,
      fallbackTimer: null,
    };
    this.routes.set(sessionId, route);
    this.startFallback(sessionId, route);
    // May report back synchronously (an `unavailable` socket), so last.
    this.options.socket.setOutput(sessionId, true);
  }

  private remove(sessionId: string): void {
    const route = this.routes.get(sessionId);
    if (!route) return;
    this.routes.delete(sessionId);
    this.clearFallback(route);
    route.resolveReady();
    this.options.socket.setOutput(sessionId, false);
    if (route.path === "stream") this.refreshStream();
  }

  private startFallback(sessionId: string, route: Route): void {
    this.clearFallback(route);
    route.fallbackTimer = setTimeout(() => {
      route.fallbackTimer = null;
      if (this.routes.get(sessionId) === route && route.path === "pending") {
        this.moveToStream(route);
      }
    }, this.fallbackDelayMs);
    route.fallbackTimer.unref?.();
  }

  private clearFallback(route: Route): void {
    if (route.fallbackTimer) clearTimeout(route.fallbackTimer);
    route.fallbackTimer = null;
  }

  private moveToStream(route: Route): void {
    this.clearFallback(route);
    if (route.path === "stream") return;
    route.path = "stream";
    this.refreshStream();
  }

  /**
   * The first path resolves readiness; a later one that may have missed
   * output asks the renderer to read its snapshot again.
   */
  private announce(sessionId: string, route: Route, continuous: boolean): void {
    if (!route.announced) {
      route.announced = true;
      route.resolveReady();
      return;
    }
    if (continuous) return;
    this.reconciles += 1;
    this.options.deliver(
      `${TERMINAL_OUTPUT_EVENT_PREFIX}${sessionId}`,
      TERMINAL_OUTPUT_RECONCILE_PAYLOAD,
    );
  }

  private refreshStream(): void {
    if (this.streamRefreshQueued || this.disposed) return;
    this.streamRefreshQueued = true;
    // One reopen for a burst of changes (a window showing several terminals).
    queueMicrotask(() => {
      this.streamRefreshQueued = false;
      this.applyStream();
    });
  }

  private applyStream(): void {
    if (this.disposed || this.suspended) return;
    const sessions = Array.from(this.routes)
      .filter(([, route]) => route.path === "stream")
      .map(([sessionId]) => sessionId)
      .sort();
    const unchanged =
      sessions.length === this.streamSessions.length &&
      sessions.every((sessionId, index) => sessionId === this.streamSessions[index]);
    if (unchanged && (this.stream || this.streamReconnectTimer)) return;
    this.clearStreamReconnect();
    if (this.stream) {
      this.backoff.disconnected();
      this.closeStream();
    }
    this.streamSessions = sessions;
    if (sessions.length === 0) {
      this.backoff.reset();
      return;
    }
    const connection = this.options.openStream(
      sessions.map((sessionId) => `${TERMINAL_OUTPUT_EVENT_PREFIX}${sessionId}`),
      {
        onOpen: () => {
          if (this.stream !== connection) return;
          this.streamOpen = true;
          this.backoff.connected();
          // Terminal output is never replayed, so whatever the previous
          // connection had in flight is gone: every terminal it now carries
          // reconciles, except one this open makes ready for the first time.
          for (const sessionId of sessions) {
            const route = this.routes.get(sessionId);
            if (route?.path === "stream") this.announce(sessionId, route, false);
          }
        },
        onEvent: (event, payload) => {
          if (this.stream !== connection) return;
          if (!event.startsWith(TERMINAL_OUTPUT_EVENT_PREFIX)) return;
          const route = this.routes.get(event.slice(TERMINAL_OUTPUT_EVENT_PREFIX.length));
          // A terminal back on its socket channel gets nothing from here.
          if (route?.path === "stream") this.options.deliver(event, payload);
        },
        onError: () => {
          if (this.stream !== connection) return;
          this.closeStream();
          this.scheduleStreamReconnect();
        },
      },
    );
    this.stream = connection;
  }

  private closeStream(): void {
    const stream = this.stream;
    this.stream = null;
    this.streamOpen = false;
    stream?.close();
  }

  private scheduleStreamReconnect(): void {
    if (this.streamReconnectTimer || this.disposed) return;
    this.streamReconnectTimer = setTimeout(() => {
      this.streamReconnectTimer = null;
      this.applyStream();
    }, this.backoff.nextDelayMs());
    this.streamReconnectTimer.unref?.();
  }

  private clearStreamReconnect(): void {
    if (this.streamReconnectTimer) clearTimeout(this.streamReconnectTimer);
    this.streamReconnectTimer = null;
  }
}
