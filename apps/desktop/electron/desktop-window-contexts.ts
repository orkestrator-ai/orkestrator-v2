import { PUSH_STREAM_STATE_EVENT } from "@orkestrator/protocol/push-events";
import { LOCAL_CONNECTION_ID } from "@orkestrator/protocol/connections";
import {
  isPerNodeRelayedEvent,
  MAX_NODE_EVENT_WATCHES,
  relayedNodeEventNodeId,
} from "@orkestrator/protocol/node-events";
import { NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@orkestrator/protocol/gateway-event-stream";
import { TERMINAL_WEBSOCKET_MAX_SESSION_ID_BYTES } from "@orkestrator/protocol/terminal-websocket";
import type { ConnectionManager } from "./connection-manager.js";
import { NODE_EVENT_CHANNEL, NODE_SCOPE_RELEASED_EVENT } from "./node-ipc.js";
import { TERMINAL_OUTPUT_EVENT_PREFIX } from "./terminal-output-router.js";
import { rebindWindowPreviews, type WindowPreviewRuntime } from "./preview-connection-backend.js";
import { editDesktopConnection, type ConnectionEditContext } from "./desktop-connection-edits.js";
import { formatLogError, type Logger, type LogEventOf } from "@orkestrator/protocol/logger";

/** A renderer's web contents, as far as the window bookkeeping uses it. */
export type RendererContents = {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
};

/** The main process resources of one window's renderer. */
export interface DesktopWindowContextRecord
  extends
    ConnectionEditContext,
    WindowPreviewRuntime<{ destroyAll(): void }, { disposeAll(): Promise<void> }> {
  /** The window's renderer. */
  contents: RendererContents;
  slot: number;
  artifactHosts: { dispose(): void };
  /**
   * Read when the window was created: on Local it takes backend events and
   * commands over the gateway itself.
   */
  localGatewayTransport?: boolean;
}

/** The part of `ConnectionManager` the window bookkeeping uses. */
export type DesktopWindowConnections = Pick<
  ConnectionManager,
  | "connect"
  | "use"
  | "forget"
  | "getConnectionId"
  | "getList"
  | "release"
  | "setRelayedEvents"
  | "relayedEventReady"
> &
  Partial<
    Pick<
      ConnectionManager,
      "pushStreamClient" | "setTerminalOutputSessions" | "terminalOutputReady"
    >
  >;

/**
 * Node events a window takes whatever it listens to: the preload's own
 * connection state (`createNodeApis`) follows them.
 */
const ALWAYS_FORWARDED_NODE_EVENTS: ReadonlySet<string> = new Set([
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  NODE_SCOPE_RELEASED_EVENT,
]);
/** Distinct event names one document may listen to on one node. */
export const MAX_NODE_LISTENS = 4_096;
const MAX_NODE_EVENT_NAME_LENGTH =
  TERMINAL_OUTPUT_EVENT_PREFIX.length + TERMINAL_WEBSOCKET_MAX_SESSION_ID_BYTES;

type IpcSender = { sender?: { id: number } };

export interface DesktopWindowContextsOptions<T extends DesktopWindowContextRecord> {
  /** The connection manager, once connections are initialized. */
  connections(): DesktopWindowConnections | null;
  /** A new preview runtime for `context` on `connectionId`. */
  createPreviews(
    context: T,
    connectionId: string,
    partitionKey: string,
  ): { manager: T["browserPreviewManager"]; previewTransport: T["previewTransport"] };
  cancelPrompts(webContentsId: number): void;
  /** Revoke a scope's node workspace grant, if it holds one. */
  releaseWorkspaceGrant(scope: string): void;
  /**
   * Release a window's node scopes (`node-scopes.ts`): on close, and when its
   * command node changes.
   */
  releaseNodeScopes?(context: T): void;
  releaseSlot(slot: number): void;
  setConnectionTitle(context: T): void;
  publishConnectionLists(): void;
  /** The window list or focus changed; rebuild the application menu. */
  menuChanged(): void;
  logger: Pick<Logger<LogEventOf<"preview">>, "warn">;
}

export function emitToContents(contents: RendererContents, event: string, payload: unknown): void {
  if (!contents.isDestroyed()) contents.send("orkestrator:event", event, payload);
}

/**
 * The desktop windows by their renderer's ID: which window an IPC call came
 * from, which windows a connection's events reach, and what each window owns
 * until it closes. Other nodes reach a window through its node scopes.
 */
export class DesktopWindowContexts<T extends DesktopWindowContextRecord> {
  private readonly contexts = new Map<number, T>();
  readonly windows: ReadonlyMap<number, T> = this.contexts;
  /** The per-node relayed events each window listens to, by its renderer's ID. */
  private readonly relayedListens = new Map<number, Set<string>>();
  /** One push stream belongs to each IPC renderer that listens to its offer. */
  private readonly pushStreams = new Map<
    number,
    {
      connectionId: string;
      client: ReturnType<ConnectionManager["pushStreamClient"]>;
      stop: () => void;
    }
  >();
  /** What each connection's filtered stream was last told to carry. */
  private readonly appliedRelayedEvents = new Map<string, string>();
  /** Node scope connections: whose `orkestrator:node-event` each one feeds. */
  private readonly nodeConnections = new Map<
    string,
    Set<{ contents: RendererContents; nodeId: string }>
  >();
  /**
   * The node events each window's document listens to, by renderer ID and
   * node. Only these cross IPC on `orkestrator:node-event`.
   */
  private readonly nodeListens = new Map<number, Map<string, Set<string>>>();
  /** What each node scope connection was last told its windows show. */
  private readonly appliedTerminalOutput = new Map<string, string>();
  lastFocusedWindowId: number | null = null;

  constructor(private readonly options: DesktopWindowContextsOptions<T>) {}

  /**
   * Register a new window, which takes focus. The returned callback ends what
   * the window owns once it has closed.
   */
  register(context: T): () => void {
    const webContentsId = context.contents.id;
    const { scope, slot } = context;
    // A window starts with nothing listened to. Its document may have loaded
    // (and sent its resets) before this, as the startup document does.
    this.dropRelayedListens(webContentsId);
    this.contexts.set(webContentsId, context);
    this.lastFocusedWindowId = webContentsId;
    return () => {
      const closing = this.contexts.get(webContentsId);
      closing?.browserPreviewManager.destroyAll();
      closing?.artifactHosts.dispose();
      // Owned local listeners and tunnel connections end with the window;
      // the backend's services and applications keep running.
      void closing?.previewTransport.disposeAll().catch((error: unknown) => {
        this.options.logger.warn("transport.close-failed", { error: formatLogError(error) });
      });
      this.options.cancelPrompts(webContentsId);
      this.contexts.delete(webContentsId);
      this.dropRelayedListens(webContentsId);
      // Closing never stops the node's work; it only revokes the grant.
      if (closing) this.options.releaseNodeScopes?.(closing);
      this.options.releaseWorkspaceGrant(scope);
      this.options.connections()?.release(scope);
      this.options.releaseSlot(slot);
      if (this.lastFocusedWindowId === webContentsId) {
        this.lastFocusedWindowId = this.contexts.keys().next().value ?? null;
      }
      this.options.menuChanged();
    };
  }

  /** Every window renderer. */
  renderers(): T[] {
    return [...this.contexts.values()];
  }

  forEvent(event?: IpcSender): T {
    const context = event?.sender ? this.contexts.get(event.sender.id) : null;
    if (!context) throw new Error("The requesting window is no longer available");
    return context;
  }

  /** An event main itself raises for a connection; it reaches every renderer on it. */
  emitToConnection(connectionId: string, event: string, payload: unknown): void {
    this.sendToConnection(connectionId, event, payload, false);
  }

  /**
   * An event from a connection's backend. A window on the direct gateway
   * transport already has it from its own stream, so relaying it again would
   * deliver it twice.
   */
  relayBackendEvent(connectionId: string, event: string, payload: unknown): void {
    this.sendToConnection(connectionId, event, payload, connectionId === LOCAL_CONNECTION_ID);
  }

  /**
   * Deliver a node scope's connection events to its window, tagged with the
   * node, until the returned callback runs (the scope's release).
   */
  mapNodeConnection(
    context: { contents: RendererContents },
    nodeId: string,
    connectionId: string,
  ): () => void {
    const entry = { contents: context.contents, nodeId };
    const entries = this.nodeConnections.get(connectionId) ?? new Set();
    this.nodeConnections.set(connectionId, entries);
    entries.add(entry);
    this.syncNodeTerminalOutput();
    return () => {
      const current = this.nodeConnections.get(connectionId);
      if (!current?.delete(entry)) return;
      if (current.size === 0) this.nodeConnections.delete(connectionId);
      this.syncNodeTerminalOutput();
    };
  }

  /**
   * The sending document listens to `name` on `nodeId`. Recorded before
   * anything sent after it, so main forwards that event from now on.
   */
  addNodeListen(event: IpcSender | undefined, nodeId: string, name: unknown): void {
    const context = this.forEvent(event);
    if (typeof name !== "string" || name.length === 0) throw new Error("Expected an event name");
    if (name.length > MAX_NODE_EVENT_NAME_LENGTH) throw new Error("Node event name is too long");
    const byNode = this.nodeListens.get(context.contents.id) ?? new Map<string, Set<string>>();
    const listens = byNode.get(nodeId) ?? new Set<string>();
    if (listens.has(name)) return;
    if (listens.size >= MAX_NODE_LISTENS) throw new Error("Node event listen limit reached");
    this.nodeListens.set(context.contents.id, byNode);
    byNode.set(nodeId, listens);
    listens.add(name);
    if (name.startsWith(TERMINAL_OUTPUT_EVENT_PREFIX)) this.syncNodeTerminalOutput();
  }

  removeNodeListen(event: IpcSender | undefined, nodeId: string, name: unknown): void {
    if (typeof name !== "string") return;
    const context = this.forEvent(event);
    const byNode = this.nodeListens.get(context.contents.id);
    const listens = byNode?.get(nodeId);
    if (!listens?.delete(name)) return;
    if (listens.size === 0) byNode!.delete(nodeId);
    if (name.startsWith(TERMINAL_OUTPUT_EVENT_PREFIX)) this.syncNodeTerminalOutput();
  }

  /**
   * A window's document is new: nothing the previous one listened to on any
   * node stands. A preload sends this as it starts, which can be before main
   * has registered its window (the startup document loads first); such a
   * renderer has nothing recorded, so there is nothing to reset.
   */
  resetNodeListens(event: IpcSender | undefined): void {
    const senderId = event?.sender?.id;
    if (senderId === undefined) return;
    if (this.nodeListens.delete(senderId)) this.syncNodeTerminalOutput();
  }

  /**
   * Settles once `name` can reach the sending document: for a shown
   * terminal's output, once a path carries it, so the snapshot the renderer
   * reads next cannot precede it. At once for anything else.
   */
  nodeListenReady(event: IpcSender | undefined, nodeId: string, name: unknown): Promise<void> {
    const context = this.forEvent(event);
    if (
      typeof name !== "string" ||
      !this.nodeListens.get(context.contents.id)?.get(nodeId)?.has(name)
    ) {
      return Promise.reject(new Error("Node event listen was not registered"));
    }
    if (!name.startsWith(TERMINAL_OUTPUT_EVENT_PREFIX)) return Promise.resolve();
    const connectionId = this.nodeConnectionOf(context.contents, nodeId);
    const connections = this.options.connections();
    if (!connectionId || !connections?.terminalOutputReady) return Promise.resolve();
    return connections.terminalOutputReady(
      connectionId,
      name.slice(TERMINAL_OUTPUT_EVENT_PREFIX.length),
    );
  }

  private nodeConnectionOf(contents: RendererContents, nodeId: string): string | null {
    for (const [connectionId, entries] of this.nodeConnections) {
      for (const entry of entries) {
        if (entry.contents === contents && entry.nodeId === nodeId) return connectionId;
      }
    }
    return null;
  }

  private nodeListensTo(contents: RendererContents, nodeId: string, event: string): boolean {
    if (ALWAYS_FORWARDED_NODE_EVENTS.has(event)) return true;
    return this.nodeListens.get(contents.id)?.get(nodeId)?.has(event) ?? false;
  }

  /**
   * Tell each node scope connection which of its terminals its windows show:
   * only their output is carried to this computer.
   */
  private syncNodeTerminalOutput(): void {
    const connections = this.options.connections();
    if (!connections?.setTerminalOutputSessions) return;
    const wanted = new Map<string, Set<string>>();
    for (const [connectionId, entries] of this.nodeConnections) {
      const sessions = new Set<string>();
      for (const { contents, nodeId } of entries) {
        if (contents.isDestroyed()) continue;
        const listens = this.nodeListens.get(contents.id)?.get(nodeId);
        if (!listens) continue;
        for (const name of listens) {
          if (name.startsWith(TERMINAL_OUTPUT_EVENT_PREFIX)) {
            const sessionId = name.slice(TERMINAL_OUTPUT_EVENT_PREFIX.length);
            if (sessionId) sessions.add(sessionId);
          }
        }
      }
      if (sessions.size > 0) wanted.set(connectionId, sessions);
    }
    for (const connectionId of Array.from(this.appliedTerminalOutput.keys())) {
      if (wanted.has(connectionId)) continue;
      this.appliedTerminalOutput.delete(connectionId);
      connections.setTerminalOutputSessions(connectionId, []);
    }
    for (const [connectionId, sessions] of wanted) {
      const sorted = [...sessions].sort();
      const key = sorted.join(",");
      if (this.appliedTerminalOutput.get(connectionId) === key) continue;
      this.appliedTerminalOutput.set(connectionId, key);
      connections.setTerminalOutputSessions(connectionId, sorted);
    }
  }

  /** Whether any open window would take terminal output from main's local stream. */
  needsLocalTerminalRelay(): boolean {
    for (const context of this.contexts.values()) {
      if (!context.localGatewayTransport) return true;
    }
    return false;
  }

  /**
   * A renderer started listening to a per-node relayed event. Settles once the
   * stream carrying it is open, so a read that follows cannot precede it.
   */
  addRelayedListen(event: IpcSender | undefined, name: unknown): Promise<void> {
    const context = this.forEvent(event);
    if (
      typeof name !== "string" ||
      (name !== PUSH_STREAM_STATE_EVENT && !relayedNodeEventNodeId(name))
    )
      throw new Error("Expected a per-node relayed event");
    let listens = this.relayedListens.get(context.contents.id);
    if (!listens) {
      listens = new Set();
      this.relayedListens.set(context.contents.id, listens);
    }
    if (listens.size >= MAX_NODE_EVENT_WATCHES && !listens.has(name))
      throw new Error("Too many per-node relayed events");
    listens.add(name);
    this.syncRelayedEvents();
    const connectionId = this.relayConnection(context);
    return connectionId === null || name === PUSH_STREAM_STATE_EVENT
      ? Promise.resolve()
      : (this.options.connections()?.relayedEventReady(connectionId, name) ?? Promise.resolve());
  }

  removeRelayedListen(event: IpcSender | undefined, name: unknown): void {
    if (typeof name !== "string") return;
    const context = this.forEvent(event);
    if (this.relayedListens.get(context.contents.id)?.delete(name)) {
      this.syncRelayedEvents();
    }
  }

  /**
   * A window's document is new: nothing the previous one listened to still
   * stands. Like `resetNodeListens`, it may arrive before the window is
   * registered, with nothing recorded yet.
   */
  resetRelayedListens(event: IpcSender | undefined): void {
    const senderId = event?.sender?.id;
    if (senderId === undefined) return;
    const listens = this.relayedListens.get(senderId);
    if (!listens?.size) return;
    listens.clear();
    this.syncRelayedEvents();
  }

  /** A window closed, or is new: it listens to nothing. */
  dropRelayedListens(webContentsId: number): void {
    if (this.relayedListens.delete(webContentsId)) this.syncRelayedEvents();
    if (this.nodeListens.delete(webContentsId)) this.syncNodeTerminalOutput();
  }

  /**
   * Tell each connection what its windows listen to now. Also what follows a
   * window moving to another connection: the listens are the renderer's, and
   * the stream that carries them is whichever its scope is bound to.
   */
  syncRelayedEvents(): void {
    const connections = this.options.connections();
    if (!connections) return;
    for (const [id, stream] of Array.from(this.pushStreams)) {
      const context = this.contexts.get(id);
      const connectionId = context && this.relayConnection(context);
      const client = connectionId ? connections.pushStreamClient?.(connectionId) : null;
      if (
        connectionId === stream.connectionId &&
        client === stream.client &&
        this.relayedListens.get(id)?.has(PUSH_STREAM_STATE_EVENT)
      )
        continue;
      stream.stop();
      this.pushStreams.delete(id);
      if (context)
        emitToContents(context.contents, PUSH_STREAM_STATE_EVENT, { state: "disconnected" });
    }
    const wanted = new Map<string, Set<string>>();
    for (const context of this.renderers()) {
      const listens = this.relayedListens.get(context.contents.id);
      if (!listens?.size) continue;
      const connectionId = this.relayConnection(context);
      if (connectionId === null) continue;
      const events = wanted.get(connectionId) ?? new Set<string>();
      for (const name of listens) {
        if (name !== PUSH_STREAM_STATE_EVENT) events.add(name);
      }
      if (events.size > 0) wanted.set(connectionId, events);
      const id = context.contents.id;
      if (listens.has(PUSH_STREAM_STATE_EVENT) && !this.pushStreams.has(id)) {
        const client = connections.pushStreamClient?.(connectionId);
        if (client) {
          const stop = client.listenPush((event, payload) =>
            emitToContents(context.contents, event, payload),
          );
          this.pushStreams.set(id, { connectionId, client, stop });
        }
      }
    }
    for (const connectionId of Array.from(this.appliedRelayedEvents.keys())) {
      if (wanted.has(connectionId)) continue;
      this.appliedRelayedEvents.delete(connectionId);
      connections.setRelayedEvents(connectionId, []);
    }
    for (const [connectionId, events] of wanted) {
      const sorted = [...events].sort();
      const key = sorted.join(",");
      if (this.appliedRelayedEvents.get(connectionId) === key) continue;
      this.appliedRelayedEvents.set(connectionId, key);
      connections.setRelayedEvents(connectionId, sorted);
    }
  }

  /**
   * The connection whose relay feeds a window's listens. None for a window on
   * the direct gateway transport, which has these events from its own stream,
   * or for a scope that has just been released.
   */
  private relayConnection(context: T): string | null {
    let connectionId: string | undefined;
    try {
      connectionId = this.options.connections()?.getConnectionId(context.scope);
    } catch {
      return null;
    }
    if (!connectionId) return null;
    return connectionId === LOCAL_CONNECTION_ID && context.localGatewayTransport
      ? null
      : connectionId;
  }

  private listensTo(context: T, event: string): boolean {
    return (
      !isPerNodeRelayedEvent(event) ||
      this.relayedListens.get(context.contents.id)?.has(event) === true
    );
  }

  private sendToConnection(
    connectionId: string,
    event: string,
    payload: unknown,
    skipDirectTransport: boolean,
  ): void {
    const connections = this.options.connections();
    if (!connections) return;
    for (const context of this.renderers()) {
      if (
        connections.getConnectionId(context.scope) === connectionId &&
        !(skipDirectTransport && context.localGatewayTransport) &&
        this.listensTo(context, event)
      ) {
        emitToContents(context.contents, event, payload);
      }
    }
    // A node scope's own stream: only what the window's document listens
    // to crosses IPC. Per-node relayed events are a command-node channel; a
    // node scope never asks for them.
    const nodes = this.nodeConnections.get(connectionId);
    if (!nodes || isPerNodeRelayedEvent(event)) return;
    for (const { contents, nodeId } of nodes) {
      if (contents.isDestroyed() || !this.nodeListensTo(contents, nodeId, event)) continue;
      contents.send(NODE_EVENT_CHANNEL, nodeId, event, payload);
    }
  }

  /** End a window's previews when its connection changed; see `rebindWindowPreviews`. */
  followConnection(context: T): void {
    const connections = this.options.connections();
    if (!connections) return;
    this.syncRelayedEvents();
    rebindWindowPreviews(context, connections.getConnectionId(context.scope), (connectionId) =>
      this.options.createPreviews(context, connectionId, connectionId),
    );
  }

  /** Retitle the requesting window. */
  updateWindowTitle(event: IpcSender | undefined): void {
    const senderId = event?.sender?.id;
    const context = senderId === undefined ? undefined : this.contexts.get(senderId);
    if (context) this.options.setConnectionTitle(context);
  }

  /** Move the requesting window to another connection, and its previews with it. */
  async useConnection(
    connectionId: string,
    event: IpcSender | undefined,
  ): Promise<ReturnType<ConnectionManager["getList"]>> {
    const context = this.forEvent(event);
    const connections = this.options.connections();
    if (!connections) throw new Error("Connections are not initialized");
    const list = await editDesktopConnection(
      context,
      { kind: "use", connectionId },
      connections,
      async () => {
        this.options.releaseNodeScopes?.(context);
      },
    );
    this.followConnection(context);
    this.updateWindowTitle(event);
    this.options.publishConnectionLists();
    return list;
  }
}

/** Lifecycle callbacks of main's connection owners. */
export function createDesktopRelayedLifecycle(
  windows: Pick<DesktopWindowContexts<DesktopWindowContextRecord>, "syncRelayedEvents">,
  publish: () => void,
) {
  return {
    onStateChange(): void {
      windows.syncRelayedEvents();
      publish();
    },
  };
}
