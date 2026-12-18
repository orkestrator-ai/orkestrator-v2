import { useSignal } from "@/lib/node-scope/providers";
import { constantSignal, createSignal, type WritableSignal } from "@/lib/node-scope/signal";
import { LOCAL_CONNECTION_ID, type ConnectionList } from "@orkestrator/protocol/connections";
import type { NodeConnectionState, ReadableSignal } from "@orkestrator/protocol/node-client";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { commandEventStreamConnection } from "@/lib/node-scope/command-client";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedService } from "@/lib/node-scope/scoped-service";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import type { GatewayEventStreamConnectionState } from "@/lib/native/web-gateway";
import { readCoordinatorFor } from "@/lib/read-coordinator";

/**
 * Whether a node's transport is known to be down, per node scope, plus the
 * window aggregate. The banner follows the node on screen.
 *
 * Two owners can say so for a node, and each reports only what it observes:
 *
 * - `gateway-event-stream`: the node's authoritative main stream (for the
 *   command scope the gateway's in browsers, on iOS and on Local desktop
 *   windows using the direct gateway, otherwise its client's `connection`);
 * - `desktop-connection`: Electron's connection list, for the window's active
 *   connection (a remote transport `reconnecting` or `unreachable`, or the
 *   Local backend having stopped). Only the command scope has one.
 *
 * A node counts as disconnected while any of its owners says so. That node's
 * read coordinator hears every change through `setDisconnected`, so its
 * automatic reads pause and reconcile once when it ends. Host meters can
 * resume sooner on evidence that this node still answers requests.
 *
 * The window aggregate is disconnected while any open node is, since the
 * earliest outage began.
 *
 * Browser `offline` is deliberately not an owner: a local desktop backend
 * stays reachable without internet.
 */
export type TransportConnectivitySource = "gateway-event-stream" | "desktop-connection";

export interface TransportConnectivity {
  disconnected: boolean;
  /** Wall-clock ms when the current outage began; null while connected. */
  since: number | null;
}

const CONNECTED: TransportConnectivity = { disconnected: false, since: null };

interface NodeConnectivity {
  readonly disconnectedSince: Map<TransportConnectivitySource, number>;
  readonly snapshot: WritableSignal<TransportConnectivity>;
  /** Called each time this node goes from disconnected to connected. */
  readonly reconnectListeners: Set<() => void>;
}

/** Window-level: the clock, and the aggregate's listeners and last snapshot. */
const windowListeners = new Set<() => void>();
let windowSnapshot: TransportConnectivity = CONNECTED;
let now: () => number = Date.now;

const nodeConnectivity = defineScopedStore<NodeConnectivity>("transport-connectivity", (scope) => {
  const state: NodeConnectivity = {
    disconnectedSince: new Map(),
    snapshot: createSignal(CONNECTED),
    reconnectListeners: new Set(),
  };
  // A closing node no longer counts towards the window's outage.
  scope.onDispose("transport-connectivity", () => {
    const wasDisconnected = state.snapshot.get().disconnected;
    state.disconnectedSince.clear();
    state.snapshot.set(CONNECTED);
    state.reconnectListeners.clear();
    if (wasDisconnected) notifyWindow();
  });
  return () => state;
});

function appCommandScope(): NodeScope {
  return getWindowScope().commandScope();
}

function connectivityOf(scope: NodeScope): NodeConnectivity {
  return scope.store(nodeConnectivity).getState();
}

function aggregate(): TransportConnectivity {
  let since: number | null = null;
  for (const scope of getWindowScope().nodeScopes.get()) {
    if (scope.disposed) continue;
    const node = connectivityOf(scope).snapshot.get();
    if (node.since !== null && (since === null || node.since < since)) since = node.since;
  }
  return since === null ? CONNECTED : { disconnected: true, since };
}

function notifyWindow(): void {
  const next = aggregate();
  if (next.disconnected === windowSnapshot.disconnected && next.since === windowSnapshot.since) {
    return;
  }
  windowSnapshot = next;
  for (const listener of Array.from(windowListeners)) listener();
}

function recompute(scope: NodeScope, state: NodeConnectivity): void {
  const values = Array.from(state.disconnectedSince.values());
  const since = values.length > 0 ? Math.min(...values) : null;
  const next: TransportConnectivity = since === null ? CONNECTED : { disconnected: true, since };
  const previous = state.snapshot.get();
  if (next.disconnected === previous.disconnected && next.since === previous.since) return;
  state.snapshot.set(next);
  if (next.disconnected !== previous.disconnected) {
    readCoordinatorFor(scope).setDisconnected(next.disconnected);
  }
  notifyWindow();
  if (previous.disconnected && !next.disconnected) {
    for (const listener of Array.from(state.reconnectListeners)) {
      try {
        listener();
      } catch {
        // One listener's fault must not keep the others from hearing it.
      }
    }
  }
}

/**
 * Calls `listener` each time `scope`'s node goes from disconnected to
 * connected. Per node, so a reconnect is heard even while another node keeps
 * the window aggregate disconnected. Returns the stop; disposing the scope
 * also drops it.
 */
export function onNodeReconnected(scope: NodeScope, listener: () => void): () => void {
  if (scope.disposed) return () => undefined;
  const { reconnectListeners } = connectivityOf(scope);
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

/**
 * Records what one owner currently observes for `scope`'s node (the command
 * scope by default). Repeated reports, and reports for a disposed scope, are
 * no-ops.
 */
export function setTransportDisconnected(
  source: TransportConnectivitySource,
  disconnected: boolean,
  scope: NodeScope = appCommandScope(),
): void {
  if (scope.disposed) return;
  const state = connectivityOf(scope);
  if (disconnected === state.disconnectedSince.has(source)) return;
  if (disconnected) state.disconnectedSince.set(source, now());
  else state.disconnectedSince.delete(source);
  recompute(scope, state);
}

/** One node's connectivity. */
export function getNodeConnectivity(scope: NodeScope): TransportConnectivity {
  return scope.disposed ? CONNECTED : connectivityOf(scope).snapshot.get();
}

/** The window aggregate: disconnected while any open node is. */
export function getTransportConnectivity(): TransportConnectivity {
  // Kept current by every node change; recomputed here too so a reader that
  // subscribed nothing (or a replaced window scope in tests) is never stale.
  const next = aggregate();
  if (next.disconnected !== windowSnapshot.disconnected || next.since !== windowSnapshot.since) {
    windowSnapshot = next;
  }
  return windowSnapshot;
}

export function subscribeTransportConnectivity(listener: () => void): () => void {
  windowListeners.add(listener);
  return () => {
    windowListeners.delete(listener);
  };
}

const noOutage = constantSignal(CONNECTED);

/** A different node can change without moving the aggregate's earliest outage. */
export function useTransportConnectivity(scope: NodeScope | null): TransportConnectivity {
  return useSignal(scope && !scope.disposed ? connectivityOf(scope).snapshot : noOutage);
}

/**
 * Whether Electron's connection list says this window's active connection is
 * down. `connecting` and `authenticating` are not outages (a first connect, or
 * a credential prompt the user is answering), and an authentication failure
 * is reported by the reads themselves rather than hidden behind a pause.
 */
export function connectionListDisconnected(list: ConnectionList): boolean {
  if (list.activeConnectionId === LOCAL_CONNECTION_ID) return list.localAvailable === false;
  const active = list.connections.find((connection) => connection.id === list.activeConnectionId);
  return active?.transport === "reconnecting" || active?.transport === "unreachable";
}

interface EventStreamConnectionSource {
  eventStreamConnection?: {
    state(): GatewayEventStreamConnectionState;
    subscribe(listener: (state: GatewayEventStreamConnectionState) => void): () => void;
  };
}

/**
 * `lapsed` and `failed` are outages; `connecting` may be a first connect. A
 * browser or iOS leaf client also reports its main stream's raw state, which
 * tells a dropped stream (`disconnected`, until it reopens) from a first one.
 */
function streamStateOf(
  state: NodeConnectionState,
  raw: GatewayEventStreamConnectionState | undefined,
): GatewayEventStreamConnectionState {
  if (state === "lapsed" || state === "failed" || raw === "disconnected") return "disconnected";
  return "connected";
}

/** A client's raw main-stream signal, when its transport has one (browser and iOS leaves). */
function rawEventStreamOf(
  client: NodeScope["client"],
): ReadableSignal<GatewayEventStreamConnectionState> | undefined {
  const candidate = (client as { eventStream?: unknown }).eventStream;
  if (!candidate || typeof candidate !== "object") return undefined;
  const signal = candidate as Partial<ReadableSignal<GatewayEventStreamConnectionState>>;
  return typeof signal.get === "function" && typeof signal.subscribe === "function"
    ? (signal as ReadableSignal<GatewayEventStreamConnectionState>)
    : undefined;
}

/**
 * Where `scope`'s main-stream state comes from. The app's command scope reads
 * the gateway's raw state when present. IPC-only windows have just the
 * desktop connection list. Other scopes use their client's `connection`.
 */
function eventStreamSourceFor(scope: NodeScope): EventStreamConnectionSource {
  if (scope === appCommandScope()) {
    return { eventStreamConnection: commandEventStreamConnection() };
  }
  const connection = scope.client.connection;
  const raw = rawEventStreamOf(scope.client);
  const state = () => streamStateOf(connection.get(), raw?.get());
  return {
    eventStreamConnection: {
      state,
      subscribe: (listener) => {
        const emit = () => listener(state());
        const stopConnection = connection.subscribe(emit);
        const stopRaw = raw?.subscribe(emit);
        return () => {
          stopConnection();
          stopRaw?.();
        };
      },
    },
  };
}

/**
 * Follows a node's main stream (the command scope's by default). Returns the
 * stop, which forgets the stream's report.
 */
export function startTransportConnectivity(
  source?: EventStreamConnectionSource,
  scope: NodeScope = appCommandScope(),
): () => void {
  const connection = (source ?? eventStreamSourceFor(scope)).eventStreamConnection;
  if (!connection) return () => undefined;
  const apply = (state: GatewayEventStreamConnectionState) =>
    setTransportDisconnected("gateway-event-stream", state === "disconnected", scope);
  const unsubscribe = connection.subscribe(apply);
  apply(connection.state());
  return () => {
    unsubscribe();
    setTransportDisconnected("gateway-event-stream", false, scope);
  };
}

/** Per node: follows the scope's main stream while its scope runs it. */
export const transportConnectivityService = defineScopedService(
  "transport-connectivity",
  (scope) => ({ stop: startTransportConnectivity(undefined, scope) }),
);

/**
 * Test seam: forgets every owner's report on every open scope of the app
 * window, drops the aggregate's listeners and restores the real clock.
 */
export function resetTransportConnectivityForTests(clock: () => number = Date.now): void {
  for (const scope of getWindowScope().nodeScopes.get()) {
    if (scope.disposed) continue;
    const state = connectivityOf(scope);
    state.disconnectedSince.clear();
    state.snapshot.set(CONNECTED);
  }
  windowSnapshot = CONNECTED;
  now = clock;
  windowListeners.clear();
}
