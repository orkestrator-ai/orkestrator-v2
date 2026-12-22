/**
 * Terminal input, and the output of the terminals a window shows, for a leaf
 * workspace, from Electron main, over the gateway's terminal WebSocket
 * (`docs/architecture/remote-gateway.md`, "Compression and terminal
 * transport" and "Leaf terminals from the desktop").
 *
 * Same wire protocol as the browser's `TerminalWebSocketClient`: one socket
 * per workspace connection, one channel per terminal, binary input frames
 * sent without waiting for the previous one's result, cumulative
 * `input-results` answers. A channel carries output only while a window
 * shows that terminal (`setOutput`); every other channel is input-only
 * (`subscribe` with `output: false`; an older server ignores the field, so
 * output on such a channel is discarded). Main reads no snapshot itself: the
 * renderer does, and `onOutputRoute` says when an output channel came back
 * without a continuous cursor, so the router can ask the renderer to.
 *
 * `send` returns `null` whenever this socket cannot carry a write right now
 * (not connected yet, the channel still subscribing, the upgrade refused, a
 * retired socket still holding this terminal's input), and the input
 * sequencer then sends it over HTTP, after every earlier socket write is
 * answered. A write the socket did take that ends without a result (the
 * socket closed, a timeout, a refusal) is rejected, which fences the
 * terminal exactly as a lost HTTP write does: input is never sent twice.
 *
 * Every timer here (operation deadlines, the heartbeat) belongs to a socket
 * and stops when it closes; `dispose` closes them all.
 */
import { createLogger } from "@orkestrator/protocol/logger";
import {
  connectPreviewWebSocket,
  PreviewWebSocketHandshakeError,
} from "@orkestrator/protocol/node/preview-websocket";
import type { TerminalInputRequest } from "@orkestrator/protocol/terminal-input-batcher";
import {
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  parseTerminalWebSocketServerControlFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES,
  TERMINAL_WEBSOCKET_CLOSE,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_MAX_CONTROL_BYTES,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION,
  TERMINAL_WEBSOCKET_PATH,
  TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER,
  TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH,
  type TerminalWebSocketClientControlFrame,
  type TerminalWebSocketServerControlFrame,
  type TerminalWebSocketFeature,
} from "@orkestrator/protocol/terminal-websocket";

const log = createLogger("backend.client");

/** The part of a connected WebSocket this client uses (`PreviewWebSocket`). */
export interface TerminalInputConnection {
  readonly isOpen: boolean;
  send(data: Buffer | string, binary?: boolean): boolean;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): unknown;
  on(event: "close", listener: (code: number, reason: string) => void): unknown;
  start(): unknown;
}

export interface TerminalInputConnectRequest {
  url: string;
  protocol: string;
  headers: Array<[string, string]>;
  signal: AbortSignal;
}

/** Where the socket goes: the workspace client's current route and credential. */
export interface TerminalInputSocketTarget {
  baseUrl: string;
  token: string;
  /** Leaf grant for the workspace relay, separate from its command-node bearer. */
  relayGrant?: string;
  /** The client's credential generation, reported back with a refusal. */
  generation: number;
}

/** One output frame of a shown terminal, in the shape of a `terminal-output-<id>` event. */
export interface TerminalOutputFrame {
  text: string;
  generation: number;
  revision: number;
}

/**
 * Where a shown terminal's output channel stands:
 * - `ready`: subscribed. `continuous` when the leaf resumed from the last
 *   frame this socket delivered (`delta` or `current`), so nothing was missed.
 * - `lost`: it was ready and dropped (socket closed, desync); it is being
 *   subscribed again.
 * - `unavailable`: this socket cannot carry it now (upgrade refused, channel
 *   refused, the terminal closed); output must come another way.
 */
export type TerminalOutputRouteState = "ready" | "lost" | "unavailable";

export interface TerminalInputSocketOptions {
  connect?: (request: TerminalInputConnectRequest) => Promise<TerminalInputConnection>;
  /** The leaf refused this socket's credential (close 4003). */
  onCredentialRefused?: (generation: number) => void;
  /** Output of a terminal whose output is wanted (`setOutput`). Never awaited. */
  onOutput?: (sessionId: string, frame: TerminalOutputFrame) => void;
  /** A wanted terminal's output channel changed state; see `TerminalOutputRouteState`. */
  onOutputRoute?: (
    sessionId: string,
    state: TerminalOutputRouteState,
    detail?: { continuous: boolean },
  ) => void;
  operationTimeoutMs?: number;
  /** Quiet interval before a `ping`; two unanswered pings replace the socket. `0` disables. */
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  /** How long HTTP carries input after the upgrade was refused, before trying again. */
  fallbackRetryMs?: number;
  subscribeRetryDelayMs?: number;
  maxSubscribeRetryDelayMs?: number;
  connectTimeoutMs?: number;
  maxPendingOperations?: number;
  maxPendingOperationBytes?: number;
  /** Terminals remembered for resubscription on a new socket. */
  maxWantedSessions?: number;
  now?: () => number;
}

export const TERMINAL_INPUT_SOCKET_DEFAULTS = {
  operationTimeoutMs: 30_000,
  heartbeatIntervalMs: 10_000,
  reconnectDelayMs: 500,
  maxReconnectDelayMs: 30_000,
  fallbackRetryMs: 5 * 60_000,
  subscribeRetryDelayMs: 1_000,
  maxSubscribeRetryDelayMs: 30_000,
  connectTimeoutMs: 10_000,
  maxPendingOperations: 1_024,
  maxPendingOperationBytes: 2 * 1024 * 1024,
  maxWantedSessions: 256,
} as const;

/** Upgrade answers that mean this route does not offer the socket (an older leaf or relay). */
const REFUSED_UPGRADE_STATUSES = new Set([400, 403, 404, 405, 426, 501]);
const HEARTBEAT_MISSED_PINGS = 2;
const RELAY_PATH = /\/__orkestrator\/nodes\/[^/]+\/?$/;
const MAX_INPUT_CHUNK_BYTES =
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES - TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES;

/** `ws(s)://…/__orkestrator/terminal` for a workspace base URL, relay prefix kept. */
export function terminalInputSocketUrl(baseUrl: string): string {
  const socketPath = isRelayedBaseUrl(baseUrl)
    ? TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH
    : TERMINAL_WEBSOCKET_PATH;
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${socketPath}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** A base URL through a command node's relay, which authenticates the upgrade by header. */
export function isRelayedBaseUrl(baseUrl: string): boolean {
  return RELAY_PATH.test(new URL(baseUrl).pathname);
}

/** Splits UTF-8 bytes into chunks of at most `max` bytes without cutting a character. */
export function splitUtf8(bytes: Uint8Array, max: number): Uint8Array[] {
  if (bytes.byteLength <= max) return [bytes];
  const chunks: Uint8Array[] = [];
  let start = 0;
  while (start < bytes.byteLength) {
    let end = Math.min(bytes.byteLength, start + max);
    if (end < bytes.byteLength) {
      // Step back over continuation bytes to the start of the cut character.
      let cut = end;
      while (cut > start && (bytes[cut]! & 0xc0) === 0x80) cut -= 1;
      if (cut > start) end = cut;
    }
    chunks.push(bytes.subarray(start, end));
    start = end;
  }
  return chunks;
}

type Channel = {
  sessionId: string;
  state: "subscribing" | "ready" | "unavailable";
  /** Subscribed for output (a shown terminal); otherwise input-only. */
  output: boolean;
  channelId: number | null;
  generation: number;
  subscribeTimer: ReturnType<typeof setTimeout> | null;
  pendingOperations: number;
  pendingBytes: number;
  /** Earliest time an unavailable channel is asked for again. */
  retryAt: number;
  attempts: number;
  /** The terminal closed: unsubscribe once its last write is answered. */
  closing: boolean;
};

type Operation = {
  link: Link;
  channel: Channel;
  channelId: number;
  bytes: number;
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type Link = {
  target: TerminalInputSocketTarget;
  route: "direct" | "relay";
  state: "connecting" | "authenticating" | "ready" | "closed";
  connection: TerminalInputConnection | null;
  abort: AbortController;
  openedAt: number;
  retired: boolean;
  preservesBom: boolean;
  channels: Map<string, Channel>;
  byRequest: Map<number, Channel>;
  operations: Map<number, Operation>;
  operationBytes: number;
  heartbeat: ReturnType<typeof setInterval> | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  lastHeardAt: number;
  unansweredPings: number;
  /** Set once the socket was refused: no reconnect backoff is charged. */
  refused: boolean;
};

/** Content-free counters for tests and diagnostics. */
export interface TerminalInputSocketStats {
  sockets: number;
  readySockets: number;
  channels: number;
  readyChannels: number;
  pendingOperations: number;
  pendingOperationBytes: number;
  framesSent: number;
  resultFrames: number;
  /** Ready channels that carry output. */
  outputChannels: number;
  outputFrames: number;
  discardedOutputFrames: number;
  fallbackActive: boolean;
}

export class TerminalInputSocket {
  private target: TerminalInputSocketTarget | null = null;
  private link: Link | null = null;
  private readonly retired = new Set<Link>();
  /** Terminals that used the socket, most recent last, subscribed again on a new socket. */
  private readonly wanted = new Set<string>();
  /** Recently detached IDs cannot be warmed by an earlier queued write or read. */
  private readonly forgotten = new Set<string>();
  /** Terminals a window shows: their channels carry output. */
  private readonly outputWanted = new Set<string>();
  /** The last output frame delivered per shown terminal, resumed from on a new channel. */
  private readonly outputCursors = new Map<string, { generation: number; revision: number }>();
  private outputRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private outputRetryAt = 0;
  private readonly outputDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private readonly connect: (
    request: TerminalInputConnectRequest,
  ) => Promise<TerminalInputConnection>;
  private readonly now: () => number;
  private readonly settings: Required<
    Omit<
      TerminalInputSocketOptions,
      "connect" | "onCredentialRefused" | "onOutput" | "onOutputRoute" | "now"
    >
  >;
  private operationId = 0;
  private requestId = 0;
  private fallbackUntil = 0;
  private nextConnectAt = 0;
  private reconnectFailures = 0;
  private framesSent = 0;
  private resultFrames = 0;
  private outputFrames = 0;
  private discardedOutputFrames = 0;
  private disposed = false;

  constructor(private readonly options: TerminalInputSocketOptions = {}) {
    this.now = options.now ?? Date.now;
    this.settings = {
      operationTimeoutMs:
        options.operationTimeoutMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.operationTimeoutMs,
      heartbeatIntervalMs:
        options.heartbeatIntervalMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.heartbeatIntervalMs,
      reconnectDelayMs: options.reconnectDelayMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.reconnectDelayMs,
      maxReconnectDelayMs:
        options.maxReconnectDelayMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.maxReconnectDelayMs,
      fallbackRetryMs: options.fallbackRetryMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.fallbackRetryMs,
      subscribeRetryDelayMs:
        options.subscribeRetryDelayMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.subscribeRetryDelayMs,
      maxSubscribeRetryDelayMs:
        options.maxSubscribeRetryDelayMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.maxSubscribeRetryDelayMs,
      connectTimeoutMs: options.connectTimeoutMs ?? TERMINAL_INPUT_SOCKET_DEFAULTS.connectTimeoutMs,
      maxPendingOperations:
        options.maxPendingOperations ?? TERMINAL_INPUT_SOCKET_DEFAULTS.maxPendingOperations,
      maxPendingOperationBytes:
        options.maxPendingOperationBytes ?? TERMINAL_INPUT_SOCKET_DEFAULTS.maxPendingOperationBytes,
      maxWantedSessions:
        options.maxWantedSessions ?? TERMINAL_INPUT_SOCKET_DEFAULTS.maxWantedSessions,
    };
    this.connect =
      options.connect ??
      ((request) =>
        connectPreviewWebSocket({
          url: request.url,
          protocol: request.protocol,
          headers: request.headers,
          signal: request.signal,
          maxPayload: TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
          // Terminal output from another machine shrinks several times over.
          inflate: true,
          connectTimeoutMs: this.settings.connectTimeoutMs,
          handshakeTimeoutMs: this.settings.connectTimeoutMs,
        }).then((socket) => {
          // Keystrokes are tiny writes: Nagle would hold each one back for
          // the previous one's TCP acknowledgement, a round trip.
          (socket.socket as { setNoDelay?: (noDelay: boolean) => void }).setNoDelay?.(true);
          return socket;
        }));
  }

  /** The sequencer uses the pipelined path while this is true; `send` may still decline. */
  active(): boolean {
    return !this.disposed;
  }

  /**
   * Point at a route and credential. A socket on another route or credential
   * is retired: it takes no new input and closes once its writes are
   * answered, while new input waits for them (see `send`). The next socket
   * opens on demand.
   */
  retarget(target: TerminalInputSocketTarget): void {
    if (this.disposed) return;
    const current = this.target;
    this.target = { ...target };
    if (
      current &&
      current.baseUrl === target.baseUrl &&
      current.token === target.token &&
      current.relayGrant === target.relayGrant
    ) {
      if (this.link) this.link.target.generation = target.generation;
      return;
    }
    // A new route or credential: an earlier refusal or backoff no longer
    // applies, including while the retired socket closes.
    this.fallbackUntil = 0;
    this.nextConnectAt = 0;
    this.reconnectFailures = 0;
    this.clearOutputRetry();
    this.retireCurrent();
    this.ensureOutput();
  }

  /** Nothing may reach the route until `retarget`; the current socket is retired. */
  suspend(): void {
    this.target = null;
    this.clearOutputRetry();
    this.retireCurrent();
  }

  /**
   * Whether this terminal's channel carries output: a window shows it. A
   * wanted terminal gets a channel at once (and keeps one: a dropped channel
   * is subscribed again, from the last frame delivered); an existing channel
   * of the other kind is replaced once its writes are answered.
   */
  setOutput(sessionId: string, wanted: boolean): void {
    if (this.disposed) return;
    if (!wanted) {
      if (!this.outputWanted.delete(sessionId)) return;
      this.outputCursors.delete(sessionId);
      for (const link of [this.link, ...this.retired]) {
        if (link?.channels.get(sessionId)?.output) this.releaseChannel(link, sessionId);
      }
      this.ensureOutput();
      return;
    }
    if (this.outputWanted.has(sessionId)) return;
    this.outputWanted.add(sessionId);
    this.outputCursors.delete(sessionId);
    if (this.forgotten.has(sessionId)) {
      this.options.onOutputRoute?.(sessionId, "unavailable");
      return;
    }
    this.want(sessionId);
    const link = this.link;
    const channel = link?.channels.get(sessionId);
    // An input-only channel cannot start carrying output: replace it.
    if (link && channel && !channel.output) this.releaseChannel(link, sessionId);
    this.ensureOutput();
  }

  /**
   * Opens the socket and this terminal's channel ahead of its first keystroke
   * (a terminal mounting, resizing or starting). Never sends input. A channel
   * refused earlier is asked for again after its retry delay, or at once with
   * `restarted` (the terminal just started, so the refusal is stale).
   */
  prepare(sessionId: string, options: { restarted?: boolean } = {}): void {
    if (this.disposed || !this.target) return;
    if (options.restarted) this.forgotten.delete(sessionId);
    if (this.forgotten.has(sessionId)) return;
    this.want(sessionId);
    const link = this.ensureLink();
    if (!link || link.state !== "ready") return;
    if (options.restarted) {
      this.releaseChannel(link, sessionId);
    }
    const channel = link.channels.get(sessionId);
    if (!channel || (channel.state === "unavailable" && this.now() >= channel.retryAt)) {
      this.subscribe(link, sessionId);
    }
  }

  /** The terminal closed: its channel goes once its last write is answered. */
  forget(sessionId: string): void {
    this.wanted.delete(sessionId);
    this.forgotten.delete(sessionId);
    this.forgotten.add(sessionId);
    if (this.forgotten.size > this.settings.maxWantedSessions) {
      const oldest = this.forgotten.values().next().value;
      if (oldest !== undefined) this.forgotten.delete(oldest);
    }
    for (const link of [this.link, ...this.retired]) {
      if (link) this.releaseChannel(link, sessionId);
    }
    if (this.outputWanted.has(sessionId)) {
      this.outputCursors.delete(sessionId);
      this.options.onOutputRoute?.(sessionId, "unavailable");
      this.ensureOutput();
    }
  }

  /** Lets HTTP keep batching while the socket or the terminal channel recovers. */
  readyForInput(request: TerminalInputRequest): boolean {
    this.prepare(request.sessionId);
    const link = this.link;
    const channel = link?.channels.get(request.sessionId);
    return Boolean(link?.connection?.isOpen && channel?.state === "ready" && !channel.closing);
  }

  /**
   * Sends one write and returns its result, or `null` when HTTP must carry
   * it. The frames are written before this returns, so writes keep their
   * order without waiting for one another.
   */
  send(request: TerminalInputRequest): Promise<void> | null {
    if (this.disposed || !this.target || this.forgotten.has(request.sessionId)) return null;
    // Both terminal command families use the same runtime terminal registry,
    // session IDs, snapshots and byte writer on the leaf.
    this.want(request.sessionId);
    const link = this.ensureLink();
    // A retired socket's input for this terminal must land first; a new socket
    // (or route) is not ordered with it, but HTTP waits for its answers.
    for (const retired of this.retired) {
      if (retired.channels.get(request.sessionId)?.pendingOperations) return null;
    }
    if (!link || link.state !== "ready" || !link.connection?.isOpen) return null;
    const channel = link.channels.get(request.sessionId);
    if (!channel || channel.closing) {
      if (!channel) this.subscribe(link, request.sessionId);
      return null;
    }
    if (channel.state === "unavailable") {
      if (this.now() >= channel.retryAt) this.subscribe(link, request.sessionId);
      return null;
    }
    if (channel.state !== "ready" || channel.channelId === null) return null;

    const bytes = new TextEncoder().encode(request.data);
    const chunks = splitUtf8(bytes, MAX_INPUT_CHUNK_BYTES);
    if (
      channel.pendingOperations + chunks.length >
        TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION ||
      channel.pendingBytes + bytes.byteLength >
        TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION ||
      link.operations.size + chunks.length > this.settings.maxPendingOperations ||
      link.operationBytes + bytes.byteLength > this.settings.maxPendingOperationBytes ||
      (!link.preservesBom &&
        chunks.some((chunk) => chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf))
    ) {
      return null;
    }
    const completions: Promise<void>[] = [];
    for (const chunk of chunks) {
      const operationId = ++this.operationId;
      completions.push(this.register(link, channel, operationId, chunk.byteLength));
      const written = link.connection.send(
        Buffer.from(
          encodeTerminalBinaryFrame({
            type: TERMINAL_BINARY_FRAME_TYPE.input,
            channelId: channel.channelId,
            generation: channel.generation,
            revision: operationId,
            bytes: chunk,
          }),
        ),
        true,
      );
      if (!written && !link.connection.isOpen) {
        // Unknown how much reached the gateway: fail what this write registered.
        this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.internalError, "Terminal input send failed");
        break;
      }
      this.framesSent += 1;
    }
    // A failure in one chunk does not settle the other frames already sent.
    return Promise.allSettled(completions).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
  }

  getStats(): TerminalInputSocketStats {
    const links = [this.link, ...this.retired].filter((link): link is Link => link !== null);
    let channels = 0;
    let readyChannels = 0;
    let outputChannels = 0;
    let pendingOperations = 0;
    let pendingOperationBytes = 0;
    for (const link of links) {
      channels += link.channels.size;
      for (const channel of link.channels.values()) {
        if (channel.state === "ready") readyChannels += 1;
        if (channel.state === "ready" && channel.output) outputChannels += 1;
      }
      pendingOperations += link.operations.size;
      pendingOperationBytes += link.operationBytes;
    }
    return {
      sockets: links.length,
      readySockets: links.filter((link) => link.state === "ready").length,
      channels,
      readyChannels,
      pendingOperations,
      pendingOperationBytes,
      framesSent: this.framesSent,
      resultFrames: this.resultFrames,
      outputChannels,
      outputFrames: this.outputFrames,
      discardedOutputFrames: this.discardedOutputFrames,
      fallbackActive: this.now() < this.fallbackUntil,
    };
  }

  /** Closes every socket and fails the input still awaiting a result. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.target = null;
    this.clearOutputRetry();
    this.outputWanted.clear();
    this.outputCursors.clear();
    for (const link of [this.link, ...this.retired]) {
      if (link) this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.normal, "Terminal input closed");
    }
    this.link = null;
    this.retired.clear();
    this.wanted.clear();
    this.forgotten.clear();
  }

  private want(sessionId: string): void {
    this.wanted.delete(sessionId);
    this.wanted.add(sessionId);
    while (this.wanted.size > this.settings.maxWantedSessions) {
      let oldest: string | undefined;
      // A shown terminal keeps its channel; evict the oldest input-only one.
      for (const candidate of this.wanted) {
        if (!this.outputWanted.has(candidate)) {
          oldest = candidate;
          break;
        }
      }
      if (oldest === undefined) break;
      this.wanted.delete(oldest);
      if (this.link) this.releaseChannel(this.link, oldest);
    }
  }

  private releaseChannel(link: Link, sessionId: string): void {
    const channel = link.channels.get(sessionId);
    if (!channel) return;
    channel.closing = true;
    this.releaseIfIdle(link, channel);
  }

  private retireCurrent(): void {
    const link = this.link;
    if (!link) return;
    for (const channel of link.channels.values()) {
      if (channel.output && channel.state === "ready" && !channel.closing) {
        this.outputDropped(link, channel.sessionId);
      }
    }
    this.link = null;
    link.retired = true;
    if (link.state === "closed") return;
    if (link.operations.size === 0) {
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.normal, "Terminal route changed");
      return;
    }
    this.retired.add(link);
  }

  /**
   * Why no socket can open now: `refused` (the route refused the upgrade
   * recently, or cannot offer one), `backoff` (waiting to reconnect), or
   * `suspended` (no target). Null when one can.
   */
  private linkBlocked(): "refused" | "backoff" | "suspended" | null {
    const target = this.target;
    if (!target) return "suspended";
    const now = this.now();
    if (now < this.fallbackUntil) return "refused";
    try {
      if (isRelayedBaseUrl(target.baseUrl) && !target.relayGrant) return "refused";
      terminalInputSocketUrl(target.baseUrl);
    } catch {
      return "refused";
    }
    return now < this.nextConnectAt ? "backoff" : null;
  }

  private ensureLink(): Link | null {
    if (this.link) return this.link;
    const target = this.target;
    if (!target || this.linkBlocked() !== null) return null;
    const now = this.now();
    const route: Link["route"] = isRelayedBaseUrl(target.baseUrl) ? "relay" : "direct";
    const url = terminalInputSocketUrl(target.baseUrl);
    const link: Link = {
      target: { ...target },
      route,
      state: "connecting",
      connection: null,
      abort: new AbortController(),
      openedAt: now,
      retired: false,
      preservesBom: false,
      channels: new Map(),
      byRequest: new Map(),
      operations: new Map(),
      operationBytes: 0,
      heartbeat: null,
      authTimer: null,
      lastHeardAt: now,
      unansweredPings: 0,
      refused: false,
    };
    this.link = link;
    void this.open(link, url);
    return link;
  }

  /**
   * Opens the socket and a channel for every shown terminal that lacks one.
   * When no socket can open, shown terminals are reported `unavailable` (a
   * refused route) or retried once the reconnect backoff has passed.
   */
  private ensureOutput(): void {
    this.clearOutputRetry();
    if (this.disposed || !this.target || this.outputWanted.size === 0) return;
    const link = this.ensureLink();
    if (!link) {
      const blocked = this.linkBlocked();
      if (blocked === "refused") {
        for (const sessionId of this.outputWanted) {
          this.options.onOutputRoute?.(sessionId, "unavailable");
        }
        // Try the socket again once the refusal has had its time.
        if (this.now() < this.fallbackUntil) this.scheduleOutputRetry(this.fallbackUntil);
      } else if (blocked === "backoff") {
        this.scheduleOutputRetry(this.nextConnectAt);
      }
      return;
    }
    if (link.state !== "ready") return; // `onReady` subscribes every wanted terminal.
    for (const sessionId of this.outputWanted) {
      if (this.forgotten.has(sessionId)) continue;
      const channel = link.channels.get(sessionId);
      if (!channel || (channel.state === "unavailable" && this.now() >= channel.retryAt)) {
        this.subscribe(link, sessionId);
      } else if (channel.state === "unavailable") {
        this.scheduleOutputRetry(channel.retryAt);
      }
    }
  }

  private scheduleOutputRetry(at: number): void {
    if (this.disposed || (this.outputRetryTimer && this.outputRetryAt <= at)) return;
    this.clearOutputRetry();
    this.outputRetryAt = at;
    this.outputRetryTimer = setTimeout(
      () => {
        this.outputRetryTimer = null;
        this.ensureOutput();
      },
      Math.max(0, at - this.now()),
    );
    this.outputRetryTimer.unref?.();
  }

  private clearOutputRetry(): void {
    if (this.outputRetryTimer) clearTimeout(this.outputRetryTimer);
    this.outputRetryTimer = null;
  }

  private async open(link: Link, url: string): Promise<void> {
    // A relay authenticates the upgrade itself and refuses a grant there; a
    // leaf refuses an origin-less upgrade that authenticates by header, so
    // the direct route authenticates in band instead.
    const headers: Array<[string, string]> =
      link.route === "relay"
        ? [
            ["authorization", `Bearer ${link.target.token}`],
            [TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER, link.target.relayGrant!],
          ]
        : [];
    let connection: TerminalInputConnection;
    try {
      connection = await this.connect({
        url,
        protocol: TERMINAL_WEBSOCKET_SUBPROTOCOL,
        headers,
        signal: link.abort.signal,
      });
    } catch (error) {
      if (link.state === "closed") return;
      const status = error instanceof PreviewWebSocketHandshakeError ? error.status : null;
      if (status === 401 && link.route === "relay") {
        this.closeLink(
          link,
          TERMINAL_WEBSOCKET_CLOSE.authenticationRequired,
          "Terminal grant refused",
        );
        return;
      }
      if (status !== null && REFUSED_UPGRADE_STATUSES.has(status)) {
        link.refused = true;
        if (this.link === link) this.fallbackUntil = this.now() + this.settings.fallbackRetryMs;
        log.info("terminal-socket.fallback", { route: link.route, status });
      }
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.internalError, "Terminal socket unavailable");
      return;
    }
    if (link.state === "closed") {
      connection.terminate();
      return;
    }
    link.connection = connection;
    connection.on("message", (data, isBinary) => this.onMessage(link, data, isBinary));
    connection.on("close", (code) => this.closeLink(link, code, ""));
    // Before `start`, which may deliver a `ready` that arrived with the
    // handshake (a relayed upgrade is authenticated already).
    link.state = "authenticating";
    link.authTimer = setTimeout(() => {
      this.closeLink(
        link,
        TERMINAL_WEBSOCKET_CLOSE.internalError,
        "Terminal socket did not become ready",
      );
    }, this.settings.connectTimeoutMs);
    link.authTimer.unref?.();
    if (link.route === "direct") {
      this.sendControl(link, {
        type: "authenticate",
        version: TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
        token: link.target.token,
      });
    }
    connection.start();
  }

  private onMessage(link: Link, data: Buffer, isBinary: boolean): void {
    if (link.state === "closed") return;
    link.lastHeardAt = this.now();
    link.unansweredPings = 0;
    if (isBinary) {
      this.onBinary(link, data);
      return;
    }
    let frame: TerminalWebSocketServerControlFrame;
    try {
      if (data.byteLength > TERMINAL_WEBSOCKET_MAX_CONTROL_BYTES) throw new Error("too large");
      frame = parseTerminalWebSocketServerControlFrame(data.toString("utf8"));
    } catch {
      log.warn("terminal-socket.protocol-error", { route: link.route });
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.protocolError, "Malformed terminal frame");
      return;
    }
    switch (frame.type) {
      case "ready":
        this.onReady(link, frame.features ?? []);
        return;
      case "subscribed": {
        const channel = link.byRequest.get(frame.requestId);
        if (!channel) return;
        link.byRequest.delete(frame.requestId);
        clearTimeout(channel.subscribeTimer ?? undefined);
        channel.subscribeTimer = null;
        channel.state = "ready";
        channel.channelId = frame.channelId;
        // The server pins this generation to the channel; input must carry it.
        channel.generation = frame.targetGeneration;
        channel.attempts = 0;
        if (channel.output && !channel.closing && this.link === link) {
          // Resumed from this socket's last frame: the leaf replays the rest.
          this.options.onOutputRoute?.(channel.sessionId, "ready", {
            continuous: frame.recovery !== "snapshot-required",
          });
        }
        this.releaseIfIdle(link, channel);
        return;
      }
      case "input-results":
        this.resultFrames += 1;
        for (const [operationId, operation] of Array.from(link.operations)) {
          if (operation.channelId !== frame.channelId) continue;
          if (operationId > frame.throughOperationId) break;
          this.settle(operationId, operation);
        }
        return;
      case "operation-result": {
        if (frame.operation !== "input") return;
        this.resultFrames += 1;
        const operation = link.operations.get(frame.operationId);
        if (!operation || operation.channelId !== frame.channelId) return;
        this.settle(
          frame.operationId,
          operation,
          frame.ok ? undefined : new Error(`Terminal input was refused: ${frame.message}`),
        );
        return;
      }
      case "error":
        this.onError(link, frame);
        return;
      case "unsubscribed":
        for (const [sessionId, channel] of Array.from(link.channels)) {
          if (channel.channelId !== frame.channelId) continue;
          link.channels.delete(sessionId);
          if (channel.output && channel.state === "ready" && !channel.closing) {
            // The leaf ended a shown terminal's channel on its own.
            this.outputDropped(link, sessionId);
            this.resubscribeOutput(link, sessionId);
          }
        }
        return;
      case "desync": {
        // Replay itself may exceed the leaf's channel queue. Start a live
        // channel without replay and let the renderer recover from a snapshot.
        if (link !== this.link) return;
        const channel = this.channelById(link, frame.channelId);
        if (!channel?.output || channel.closing) return;
        log.info("terminal-socket.output-desync", { route: link.route, reason: frame.reason });
        this.outputCursors.delete(channel.sessionId);
        this.outputDropped(link, channel.sessionId);
        channel.closing = true;
        this.releaseIfIdle(link, channel);
        return;
      }
      case "pong":
      case "lifecycle":
        // Liveness only; the renderer follows the terminal's lifecycle itself.
        return;
    }
  }

  private onReady(link: Link, features: TerminalWebSocketFeature[]): void {
    if (link.state !== "authenticating") return;
    clearTimeout(link.authTimer ?? undefined);
    link.authTimer = null;
    link.state = "ready";
    link.preservesBom = features.includes("input-preserves-bom");
    if (this.link === link) this.reconnectFailures = 0;
    log.info("terminal-socket.opened", {
      route: link.route,
      durationMs: Math.max(0, Math.round(this.now() - link.openedAt)),
    });
    if (features.includes("ping") && this.settings.heartbeatIntervalMs > 0) {
      link.heartbeat = setInterval(() => this.heartbeat(link), this.settings.heartbeatIntervalMs);
      link.heartbeat.unref?.();
    }
    if (link.retired) return;
    for (const sessionId of this.wanted) this.subscribe(link, sessionId);
  }

  private heartbeat(link: Link): void {
    if (link.state !== "ready") return;
    if (this.now() - link.lastHeardAt < this.settings.heartbeatIntervalMs) return;
    if (link.unansweredPings >= HEARTBEAT_MISSED_PINGS) {
      // Silent for two intervals after being asked: the link is dead.
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.internalError, "Terminal socket stopped");
      return;
    }
    link.unansweredPings += 1;
    this.sendControl(link, { type: "ping", nonce: link.unansweredPings });
  }

  private onError(
    link: Link,
    frame: Extract<TerminalWebSocketServerControlFrame, { type: "error" }>,
  ): void {
    if (frame.requestId !== undefined) {
      const channel = link.byRequest.get(frame.requestId);
      if (!channel) return;
      link.byRequest.delete(frame.requestId);
      clearTimeout(channel.subscribeTimer ?? undefined);
      channel.subscribeTimer = null;
      channel.state = "unavailable";
      channel.attempts += 1;
      channel.retryAt =
        this.now() +
        Math.min(
          this.settings.maxSubscribeRetryDelayMs,
          this.settings.subscribeRetryDelayMs * 2 ** Math.min(channel.attempts - 1, 16),
        );
      if (channel.output && !channel.closing && this.link === link) {
        this.options.onOutputRoute?.(channel.sessionId, "unavailable");
        this.scheduleOutputRetry(channel.retryAt);
      }
      this.releaseIfIdle(link, channel);
      return;
    }
    if (frame.fatal || frame.code === "authentication-required") {
      // The server closes the socket next; its close code decides the rest.
      return;
    }
  }

  private subscribe(link: Link, sessionId: string): void {
    if (link.state !== "ready" || link.retired) return;
    let channel = link.channels.get(sessionId);
    if (channel?.state === "subscribing" || channel?.state === "ready") return;
    if (!channel && link.channels.size >= this.settings.maxWantedSessions) return;
    const requestId = ++this.requestId;
    const output = this.outputWanted.has(sessionId);
    if (!channel) {
      channel = {
        sessionId,
        state: "subscribing",
        output,
        channelId: null,
        generation: 0,
        subscribeTimer: null,
        pendingOperations: 0,
        pendingBytes: 0,
        retryAt: 0,
        attempts: 0,
        closing: false,
      };
      link.channels.set(sessionId, channel);
    } else {
      channel.state = "subscribing";
      channel.output = output;
    }
    link.byRequest.set(requestId, channel);
    channel.subscribeTimer = setTimeout(() => {
      // The gateway may have allocated the channel without returning its ID.
      // Retire the link to release it without interrupting other writes.
      if (this.link === link) this.retireCurrent();
    }, this.settings.connectTimeoutMs);
    channel.subscribeTimer.unref?.();
    const cursor = output ? this.outputCursors.get(sessionId) : undefined;
    this.sendControl(
      link,
      !output
        ? { type: "subscribe", requestId, sessionId, output: false }
        : cursor
          ? {
              type: "subscribe",
              requestId,
              sessionId,
              knownGeneration: cursor.generation,
              knownRevision: cursor.revision,
            }
          : { type: "subscribe", requestId, sessionId },
    );
  }

  /** Output of a shown terminal, delivered in order; anything else is discarded. */
  private onBinary(link: Link, data: Buffer): void {
    if (link !== this.link) {
      this.discardedOutputFrames += 1;
      return;
    }
    let frame: ReturnType<typeof decodeTerminalBinaryFrame>;
    try {
      frame = decodeTerminalBinaryFrame(data);
      if (frame.type !== TERMINAL_BINARY_FRAME_TYPE.output) throw new Error("not output");
    } catch {
      log.warn("terminal-socket.protocol-error", { route: link.route });
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.protocolError, "Malformed terminal frame");
      return;
    }
    const channel = this.channelById(link, frame.channelId);
    if (
      !channel?.output ||
      channel.state !== "ready" ||
      channel.closing ||
      !this.outputWanted.has(channel.sessionId)
    ) {
      // An input-only channel on a server that predates them, or a channel
      // being replaced.
      this.discardedOutputFrames += 1;
      return;
    }
    this.outputFrames += 1;
    this.outputCursors.set(channel.sessionId, {
      generation: frame.generation,
      revision: frame.revision,
    });
    this.options.onOutput?.(channel.sessionId, {
      text: this.outputDecoder.decode(frame.bytes),
      generation: frame.generation,
      revision: frame.revision,
    });
  }

  private channelById(link: Link, channelId: number): Channel | undefined {
    for (const channel of link.channels.values()) {
      if (channel.channelId === channelId) return channel;
    }
    return undefined;
  }

  /**
   * A shown terminal's channel on the current link stopped carrying output.
   */
  private outputDropped(link: Link, sessionId: string): void {
    if (link !== this.link || !this.outputWanted.has(sessionId)) return;
    this.options.onOutputRoute?.(sessionId, "lost");
  }

  /** A shown terminal always has a channel on the current socket. */
  private resubscribeOutput(link: Link, sessionId: string): void {
    if (
      link !== this.link ||
      link.retired ||
      !this.outputWanted.has(sessionId) ||
      this.forgotten.has(sessionId)
    )
      return;
    this.subscribe(link, sessionId);
  }

  private register(
    link: Link,
    channel: Channel,
    operationId: number,
    bytes: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // An unanswered write is ambiguous; nothing later may be trusted on
        // this socket either.
        if (!link.operations.has(operationId)) return;
        this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.internalError, "Terminal input timed out");
      }, this.settings.operationTimeoutMs);
      timer.unref?.();
      link.operations.set(operationId, {
        link,
        channel,
        channelId: channel.channelId!,
        bytes,
        resolve,
        reject,
        timer,
      });
      link.operationBytes += bytes;
      channel.pendingOperations += 1;
      channel.pendingBytes += bytes;
    });
  }

  private settle(operationId: number, operation: Operation, error?: Error): void {
    const link = operation.link;
    if (!link.operations.delete(operationId)) return;
    link.operationBytes -= operation.bytes;
    operation.channel.pendingOperations -= 1;
    operation.channel.pendingBytes -= operation.bytes;
    clearTimeout(operation.timer);
    if (error) operation.reject(error);
    else operation.resolve();
    this.releaseIfIdle(link, operation.channel);
    if (link.retired && link.operations.size === 0 && link.state !== "closed") {
      this.closeLink(link, TERMINAL_WEBSOCKET_CLOSE.normal, "Terminal route changed");
    }
  }

  /** Unsubscribes a closed terminal's channel once nothing on it awaits a result. */
  private releaseIfIdle(link: Link, channel: Channel): void {
    if (link.channels.get(channel.sessionId) !== channel) return;
    if (!channel.closing || channel.state === "subscribing") return;
    if (channel.pendingOperations > 0) return;
    link.channels.delete(channel.sessionId);
    if (channel.state === "ready" && channel.channelId !== null && link.state === "ready") {
      this.sendControl(link, { type: "unsubscribe", channelId: channel.channelId });
    }
    // Replaced (a desync, a change of kind, a restart): the new channel is
    // asked for after the unsubscribe, which the leaf handles first.
    this.resubscribeOutput(link, channel.sessionId);
  }

  private sendControl(link: Link, frame: TerminalWebSocketClientControlFrame): void {
    const connection = link.connection;
    if (!connection?.isOpen) return;
    connection.send(JSON.stringify(frame), false);
  }

  private closeLink(link: Link, code: number, reason: string): void {
    if (link.state === "closed") return;
    const wasCurrent = this.link === link;
    link.state = "closed";
    link.abort.abort();
    clearTimeout(link.authTimer ?? undefined);
    if (link.heartbeat) clearInterval(link.heartbeat);
    link.heartbeat = null;
    const pending = link.operations.size;
    const failure = new Error("The terminal socket closed before the input was acknowledged");
    for (const [operationId, operation] of Array.from(link.operations)) {
      link.operations.delete(operationId);
      clearTimeout(operation.timer);
      operation.reject(failure);
    }
    link.operationBytes = 0;
    for (const channel of link.byRequest.values()) {
      clearTimeout(channel.subscribeTimer ?? undefined);
    }
    const shown = Array.from(link.channels.values()).filter(
      (channel) => channel.output && channel.state === "ready" && !channel.closing,
    );
    link.channels.clear();
    link.byRequest.clear();
    if (link.connection?.isOpen) {
      if (code === TERMINAL_WEBSOCKET_CLOSE.normal) link.connection.close(code, reason);
      else link.connection.terminate();
    }
    this.retired.delete(link);
    if (wasCurrent) {
      if (!this.disposed) {
        for (const channel of shown) this.outputDropped(link, channel.sessionId);
      }
      this.link = null;
      if (!link.refused) {
        this.reconnectFailures += 1;
        const delay = Math.min(
          this.settings.maxReconnectDelayMs,
          this.settings.reconnectDelayMs * 2 ** Math.min(this.reconnectFailures - 1, 16),
        );
        this.nextConnectAt = this.now() + delay;
      }
    }
    if (link.connection) log.info("terminal-socket.closed", { route: link.route, code, pending });
    if (!this.disposed) {
      // Shown terminals need the socket back without waiting for a keystroke;
      // a refused credential waits for the next one (`retarget`).
      if (this.link === null && code !== TERMINAL_WEBSOCKET_CLOSE.authenticationRequired) {
        this.ensureOutput();
      }
    }
    if (code === TERMINAL_WEBSOCKET_CLOSE.authenticationRequired && !this.disposed) {
      // The leaf revoked or no longer accepts this credential; the client
      // opens a new grant, as for a refused HTTP request.
      this.options.onCredentialRefused?.(link.target.generation);
    }
  }
}
