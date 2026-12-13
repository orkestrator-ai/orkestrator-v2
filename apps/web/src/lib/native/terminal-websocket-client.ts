import {
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  parseTerminalWebSocketServerControlFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES,
  TERMINAL_WEBSOCKET_CHANNEL_SOFT_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_PATH,
  TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  type TerminalWebSocketClientControlFrame,
} from "@orkestrator/protocol/terminal-websocket";
import {
  ReconnectBackoff,
  reconnectDelayMs,
  type ReconnectBackoffPolicy,
} from "@orkestrator/protocol/reconnect-backoff";

export type TerminalSocketPayload = {
  bytes?: Uint8Array;
  desynced?: boolean;
  generation: number;
  revision: number;
};

type Snapshot = { generation: number; revision: number };
type TerminalCallback = (payload: TerminalSocketPayload) => unknown;

type DesiredChannel = {
  sizeClientId?: string;
  sessionId: string;
  callbacks: Map<TerminalCallback, number>;
  ready: Promise<void>;
  resolveReady: () => void;
  readyResolved: boolean;
  channelId: number | null;
  pendingRequestId: number | null;
  generation: number | null;
  revision: number | null;
  receivedRevision: number | null;
  awaitingSnapshot: boolean;
  requiresResubscribe: boolean;
  buffered: TerminalSocketPayload[];
  bufferedBytes: number;
  usable: boolean;
  unavailableNotified: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** Consecutive failed subscription attempts, used to back off the retry. */
  subscribeAttempts: number;
  applicationTail: Promise<void>;
  applicationEpoch: number;
  pendingOutputFrames: number;
  pendingOutputBytes: number;
  pendingAcknowledgement: { generation: number; revision: number } | null;
  acknowledgementTimer: ReturnType<typeof setTimeout> | null;
  /** `refreshOutput` asked for a resubscription once pending operations settle. */
  outputRefreshPending: boolean;
};

type PendingOperation = {
  channel: DesiredChannel;
  operation: "input" | "resize";
  bytes: number;
  timeout: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export type TerminalWebSocketClientOptions = {
  url: string;
  token?: string;
  /** First socket reconnect delay; consecutive failures back off from it. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  /** How long a ready socket must stay up before its loss counts as a first failure. */
  reconnectHealthyAfterMs?: number;
  /** First retry delay after a denied subscription; repeated denials back off. */
  subscriptionRetryDelayMs?: number;
  maxSubscriptionRetryDelayMs?: number;
  /** Jitter source for both ladders; uniform in [0, 1). */
  reconnectRandom?: () => number;
  /** Clock that decides whether a dropped socket had stayed up long enough. */
  reconnectNow?: () => number;
  maxPendingOutputFrames?: number;
  maxPendingOutputBytes?: number;
  maxAwaitingSnapshotFrames?: number;
  maxAwaitingSnapshotBytes?: number;
  maxPendingOperations?: number;
  maxPendingOperationBytes?: number;
  operationTimeoutMs?: number;
  /** Maximum time to coalesce cumulative terminal-output acknowledgements. */
  acknowledgementDelayMs?: number;
  /** How long a foreground liveness probe waits for its pong before replacing the socket. */
  foregroundProbeTimeoutMs?: number;
  /**
   * Interval of the visible-page heartbeat. Each quiet interval sends a ping;
   * two unanswered pings replace the socket. `0` disables it.
   */
  heartbeatIntervalMs?: number;
  createSocket?: (url: string, protocols: string | string[]) => WebSocket;
  onFallbackRequired(): void;
  onSocketReady(): void;
  onChannelReady?(sessionId: string): void;
  onChannelUnavailable?(sessionId: string): void;
};

const DEFAULT_MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_AWAITING_SNAPSHOT_FRAMES = 1_024;
const DEFAULT_MAX_PENDING_OPERATIONS = 1_024;
const DEFAULT_MAX_PENDING_OPERATION_BYTES = 2 * 1024 * 1024;
const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;
/**
 * Acknowledgements are advisory: the server only uses one to reset an error
 * counter, which any valid channel frame also resets. Its back-pressure reads
 * the socket's buffer, not these.
 */
export const DEFAULT_TERMINAL_ACKNOWLEDGEMENT_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 10_000;
/** Matches the gateway's event streams: longer than its 25 s keepalive. */
const DEFAULT_RECONNECT_HEALTHY_AFTER_MS = 30_000;
/**
 * Long enough for a pong over a slow remote link, short enough that a socket a
 * mobile WebView kept OPEN but dead is replaced soon after the page returns.
 */
export const DEFAULT_FOREGROUND_PROBE_TIMEOUT_MS = 2_500;
/**
 * While the page stays visible, a socket heard from nothing for one interval is
 * pinged, and one that leaves two pings unanswered is replaced: a stall is
 * noticed within two to three intervals (20 to 30 s), before the 30 s operation
 * timeout and without waiting for the user to type. A busy socket sends no
 * pings, since any inbound frame proves it live.
 */
export const DEFAULT_TERMINAL_HEARTBEAT_INTERVAL_MS = 10_000;
/** Unanswered heartbeat pings after which the socket is replaced. */
export const TERMINAL_HEARTBEAT_MISSED_PINGS = 2;

type LivenessProbe = {
  socket: WebSocket;
  nonce: number;
  timer: ReturnType<typeof setTimeout>;
};

type Heartbeat = {
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  /** Pings sent since the socket was last heard from. */
  unanswered: number;
  /** Monotonic deadline for the next quiet-interval probe. */
  nextProbeAt: number;
};

export class TerminalWebSocketClient {
  private readonly desired = new Map<string, DesiredChannel>();
  private readonly channels = new Map<number, DesiredChannel>();
  private readonly pendingRequests = new Map<number, DesiredChannel>();
  private readonly pendingOperations = new Map<number, PendingOperation>();
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * A backend restart drops every tab's terminal socket at once. Consecutive
   * failures back off with equal jitter so those tabs do not reconnect in
   * lock-step; the first retry is never slower than `reconnectDelayMs`, and
   * only a socket that stayed ready for `reconnectHealthyAfterMs` resets it.
   */
  private readonly socketBackoff: ReconnectBackoff;
  private readonly subscriptionRetryPolicy: ReconnectBackoffPolicy;
  private readonly random: () => number;
  private requestId = 0;
  private operationId = 0;
  private pendingOperationBytes = 0;
  private serverReady = false;
  private livenessProbe: LivenessProbe | null = null;
  private heartbeat: Heartbeat | null = null;
  private pingNonce = 0;
  private disposed = false;
  private token: string | undefined;

  constructor(private readonly options: TerminalWebSocketClientOptions) {
    this.token = options.token;
    this.random = options.reconnectRandom ?? Math.random;
    const reconnectDelay = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.socketBackoff = new ReconnectBackoff(
      {
        initialDelayMs: reconnectDelay,
        maxDelayMs:
          options.maxReconnectDelayMs ?? Math.max(reconnectDelay, DEFAULT_MAX_RECONNECT_DELAY_MS),
        healthyAfterMs: options.reconnectHealthyAfterMs ?? DEFAULT_RECONNECT_HEALTHY_AFTER_MS,
      },
      { random: this.random, now: options.reconnectNow },
    );
    const subscriptionDelay = options.subscriptionRetryDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.subscriptionRetryPolicy = {
      initialDelayMs: subscriptionDelay,
      maxDelayMs:
        options.maxSubscriptionRetryDelayMs ??
        Math.max(subscriptionDelay, DEFAULT_MAX_RECONNECT_DELAY_MS),
      // A subscription's ladder resets when the server accepts it.
      healthyAfterMs: 0,
    };
    document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  subscribe(sessionId: string, callback: TerminalCallback, sizeClientId?: string): () => void {
    let channel = this.desired.get(sessionId);
    if (!channel) {
      let resolveReady = () => {};
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      channel = {
        sessionId,
        sizeClientId,
        callbacks: new Map(),
        ready,
        resolveReady,
        readyResolved: false,
        channelId: null,
        pendingRequestId: null,
        generation: null,
        revision: null,
        receivedRevision: null,
        awaitingSnapshot: false,
        requiresResubscribe: false,
        buffered: [],
        bufferedBytes: 0,
        usable: false,
        unavailableNotified: false,
        retryTimer: null,
        subscribeAttempts: 0,
        applicationTail: Promise.resolve(),
        applicationEpoch: 0,
        pendingOutputFrames: 0,
        pendingOutputBytes: 0,
        pendingAcknowledgement: null,
        acknowledgementTimer: null,
        outputRefreshPending: false,
      };
      this.desired.set(sessionId, channel);
      this.ensureSocket();
      if (this.socket?.readyState === WebSocket.OPEN) this.sendSubscribe(channel);
    }
    channel.callbacks.set(callback, (channel.callbacks.get(callback) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const count = channel!.callbacks.get(callback) ?? 0;
      if (count <= 1) channel!.callbacks.delete(callback);
      else channel!.callbacks.set(callback, count - 1);
      if (channel!.callbacks.size > 0 || this.desired.get(sessionId) !== channel) return;
      this.removeChannel(channel!);
      if (this.desired.size === 0) this.closeIdleSocket();
    };
  }

  ready(sessionId: string): Promise<void> {
    return this.desired.get(sessionId)?.ready ?? Promise.resolve();
  }

  /**
   * Sends one input payload and returns a promise for its backend
   * acknowledgement, or `null` when this channel cannot carry it and the caller
   * should fall back to HTTP.
   *
   * The send itself is synchronous. Callers therefore preserve frame order
   * without waiting for the previous acknowledgement — making each keystroke
   * wait a full round trip is not a usable terminal on a high-latency link.
   */
  enqueueInput(sessionId: string, data: string): Promise<void> | null {
    const channel = this.usableChannel(sessionId);
    if (!channel || channel.generation === null) return null;
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;

    const bytes = new TextEncoder().encode(data);
    const maxPayload = TERMINAL_WEBSOCKET_MAX_BINARY_BYTES - TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES;
    const chunks = this.splitUtf8(bytes, maxPayload);
    // A refused write says nothing about channel health, so it neither tears
    // the channel down nor throws: HTTP carries this payload instead.
    if (!this.hasOperationCapacity(chunks.length, bytes.byteLength)) return null;
    const completions: Promise<void>[] = [];
    try {
      for (const chunk of chunks) {
        const operationId = this.nextOperationId();
        const completion = this.registerOperation(operationId, channel, "input", chunk.byteLength);
        completions.push(completion);
        socket.send(
          encodeTerminalBinaryFrame({
            type: TERMINAL_BINARY_FRAME_TYPE.input,
            channelId: channel.channelId!,
            generation: channel.generation,
            revision: operationId,
            bytes: chunk,
          }),
        );
      }
    } catch (error) {
      const sendError = this.asError(error, "Terminal input could not be sent");
      this.rejectChannelOperations(channel, sendError);
      this.markUnavailable(channel);
      socket.close(1011, "Terminal input send failed");
      return Promise.allSettled(completions).then(() => {
        throw sendError;
      });
    }
    return Promise.all(completions).then(() => undefined);
  }

  async sendInput(sessionId: string, data: string): Promise<boolean> {
    const completion = this.enqueueInput(sessionId, data);
    if (!completion) return false;
    await completion;
    return true;
  }

  /**
   * `clientId` names this window for size ownership (`terminal-size-client.ts`);
   * an older server ignores it.
   */
  async resize(sessionId: string, cols: number, rows: number, clientId?: string): Promise<boolean> {
    const channel = this.usableChannel(sessionId);
    if (!channel) return false;
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (!this.hasOperationCapacity(1, 0)) return false;
    const operationId = this.nextOperationId();
    const completion = this.registerOperation(operationId, channel, "resize", 0);
    try {
      this.send({
        type: "resize",
        channelId: channel.channelId!,
        operationId,
        cols,
        rows,
        ...(clientId === undefined ? {} : { clientId }),
      });
    } catch (error) {
      const sendError = this.asError(error, "Terminal resize could not be sent");
      this.rejectOperation(operationId, sendError);
      this.markUnavailable(channel);
      socket.close(1011, "Terminal resize send failed");
      await completion.catch(() => undefined);
      throw sendError;
    }
    await completion;
    return true;
  }

  /**
   * Replaces one session's output subscription on the open socket. A consumer
   * calls this once a snapshot proved output went missing while its input was
   * still being acknowledged, so the socket itself is answering.
   *
   * Input already sent on the channel keeps its acknowledgements: tearing the
   * channel down would reject them and fence the terminal's input queue. The
   * channel stops taking new input at once (the input sequencer then sends it
   * over HTTP, behind those acknowledgements), and only once every operation on
   * it has settled is it unsubscribed and subscribed again from its applied
   * cursor. The server answers with an exact replay, or asks for a snapshot,
   * which reaches the consumer as a desync.
   *
   * Returns false when this client carries no channel for the session.
   */
  refreshOutput(sessionId: string): boolean {
    const channel = this.desired.get(sessionId);
    if (this.disposed || !channel) return false;
    // A subscription or a snapshot recovery is already on its way.
    if (channel.channelId === null || channel.awaitingSnapshot) return true;
    channel.outputRefreshPending = true;
    // Not `markUnavailable`: the socket is fine, so no compatibility stream is
    // started and no other terminal pays for a rebuilt shared stream.
    channel.usable = false;
    this.refreshOutputWhenSettled(channel);
    return true;
  }

  private refreshOutputWhenSettled(channel: DesiredChannel): void {
    if (!channel.outputRefreshPending) return;
    if (this.disposed || this.desired.get(channel.sessionId) !== channel) {
      channel.outputRefreshPending = false;
      return;
    }
    for (const pending of this.pendingOperations.values()) {
      if (pending.channel === channel) return;
    }
    channel.outputRefreshPending = false;
    // A reconnect or a recovery cleared the subscription and is renewing it.
    if (channel.channelId === null) return;
    this.flushAcknowledgement(channel);
    try {
      this.send({ type: "unsubscribe", channelId: channel.channelId });
    } catch {
      // Socket close reconciliation will finish cleanup.
    }
    this.channels.delete(channel.channelId);
    channel.channelId = null;
    // Frames the old subscription already queued still apply and advance the
    // cursor the new subscription resumes from.
    void channel.applicationTail.then(() => this.scheduleSubscribe(channel, 0));
  }

  observeSnapshot(sessionId: string, snapshot: Snapshot): void {
    const channel = this.desired.get(sessionId);
    if (!channel) return;
    // A snapshot computed before output this channel has already applied must
    // not rewind the cursor. Adopting it would make the next live frame look
    // non-contiguous and desynchronize a perfectly healthy channel.
    const stale =
      channel.generation === snapshot.generation &&
      channel.revision !== null &&
      snapshot.revision < channel.revision;
    // The server pins a channel's generation at subscribe time and never
    // advances it. A snapshot carrying a new one is therefore the first this
    // client has heard of the restart: adopting it without resubscribing would
    // make the next input frame disagree with the server about the generation.
    const generationChanged =
      channel.generation !== null && channel.generation !== snapshot.generation;
    if (!stale) {
      channel.generation = snapshot.generation;
      channel.revision = snapshot.revision;
      channel.receivedRevision = snapshot.revision;
    }
    channel.awaitingSnapshot = false;
    if (generationChanged) channel.requiresResubscribe = true;
    if (channel.requiresResubscribe) {
      if (channel.channelId !== null) this.unsubscribeForRecovery(channel);
      else channel.requiresResubscribe = false;
      this.scheduleSubscribe(channel, 0);
      return;
    }
    // Run after the caller awaiting the HTTP snapshot has applied it to xterm.
    setTimeout(() => {
      if (this.desired.get(sessionId) !== channel || channel.awaitingSnapshot) return;
      this.flushBuffered(channel);
      void channel.applicationTail.then(() => {
        if (this.desired.get(sessionId) === channel && !channel.awaitingSnapshot) {
          this.markReady(channel);
        }
      });
    }, 0);
  }

  observeSnapshotFailure(sessionId: string): void {
    const channel = this.desired.get(sessionId);
    if (!channel) return;
    channel.awaitingSnapshot = true;
    channel.requiresResubscribe = false;
    this.clearBuffered(channel);
    this.markUnavailable(channel);
    this.unsubscribeForRecovery(channel);
    this.scheduleSubscribe(channel);
  }

  updateToken(token: string): void {
    this.token = token;
    if (!this.socket || this.desired.size === 0) return;
    this.socket.close(1000, "Gateway credential changed");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.clearLivenessProbe();
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const channel of this.desired.values()) {
      if (channel.retryTimer) clearTimeout(channel.retryTimer);
      this.flushAcknowledgement(channel);
      this.resolveReady(channel);
    }
    this.rejectAllOperations(new Error("Terminal WebSocket client was disposed"));
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "Gateway adapter disposed");
    this.channels.clear();
    this.pendingRequests.clear();
    this.desired.clear();
  }

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState !== "visible") {
      // Hidden pages send nothing; the return to the page probes afresh.
      this.stopHeartbeat();
      return;
    }
    if (this.desired.size === 0) return;
    // OPEN and an earlier ready frame cannot prove this transport is still live:
    // a mobile WebView can keep a dead socket OPEN while backgrounded, and the
    // main event stream has its own connection that may keep heartbeating while
    // this one silently stalls. A ready socket is asked directly, and kept only
    // if the answer comes back. Anything else is replaced at once and every
    // desired channel reconciles.
    const socket = this.socket;
    if (socket && this.serverReady && socket.readyState === WebSocket.OPEN) {
      if (this.livenessProbe?.socket !== socket) this.probeLiveness(socket);
      this.startHeartbeat();
      return;
    }
    this.replaceSocketForForeground();
  };

  /**
   * The visible-page heartbeat (#2052). Runs only while channels
   * are desired, the page is visible and the current socket is ready; every
   * other state stops it, and `dispose` cancels it.
   */
  private startHeartbeat(): void {
    const socket = this.socket;
    const interval = this.options.heartbeatIntervalMs ?? DEFAULT_TERMINAL_HEARTBEAT_INTERVAL_MS;
    if (!this.heartbeatEligible(socket) || interval <= 0) {
      this.stopHeartbeat();
      return;
    }
    if (this.heartbeat?.socket === socket) return;
    this.stopHeartbeat();
    this.heartbeat = {
      socket: socket!,
      timer: setTimeout(() => this.heartbeatTick(), interval),
      unanswered: 0,
      nextProbeAt: performance.now() + interval,
    };
  }

  private heartbeatEligible(socket: WebSocket | null): boolean {
    return (
      !this.disposed &&
      socket !== null &&
      socket === this.socket &&
      this.desired.size > 0 &&
      this.serverReady &&
      socket.readyState === WebSocket.OPEN &&
      document.visibilityState === "visible"
    );
  }

  private heartbeatTick(): void {
    const heartbeat = this.heartbeat;
    if (!heartbeat) return;
    if (!this.heartbeatEligible(heartbeat.socket)) {
      this.stopHeartbeat();
      return;
    }
    const interval = this.options.heartbeatIntervalMs ?? DEFAULT_TERMINAL_HEARTBEAT_INTERVAL_MS;
    const remaining = heartbeat.nextProbeAt - performance.now();
    if (remaining > 0) {
      heartbeat.timer = setTimeout(() => this.heartbeatTick(), remaining);
      return;
    }
    if (heartbeat.unanswered >= TERMINAL_HEARTBEAT_MISSED_PINGS) {
      this.replaceSocketForForeground();
      return;
    } else {
      heartbeat.unanswered += 1;
      try {
        this.send({ type: "ping", nonce: ++this.pingNonce });
      } catch {
        this.replaceSocketForForeground();
        return;
      }
    }
    heartbeat.nextProbeAt = performance.now() + interval;
    heartbeat.timer = setTimeout(() => this.heartbeatTick(), interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat.timer);
    this.heartbeat = null;
  }

  private probeLiveness(socket: WebSocket): void {
    this.clearLivenessProbe();
    const nonce = ++this.pingNonce;
    const timer = setTimeout(() => {
      if (this.livenessProbe?.timer !== timer) return;
      this.livenessProbe = null;
      if (this.disposed || this.socket !== socket) return;
      // Hidden again before the answer: replacing now would cut background
      // work for nothing, and the next return to the page probes afresh.
      if (document.visibilityState !== "visible") return;
      this.replaceSocketForForeground();
    }, this.options.foregroundProbeTimeoutMs ?? DEFAULT_FOREGROUND_PROBE_TIMEOUT_MS);
    this.livenessProbe = { socket, nonce, timer };
    try {
      this.send({ type: "ping", nonce });
    } catch {
      this.replaceSocketForForeground();
    }
  }

  private clearLivenessProbe(): void {
    if (this.livenessProbe) clearTimeout(this.livenessProbe.timer);
    this.livenessProbe = null;
  }

  private replaceSocketForForeground(): void {
    this.clearLivenessProbe();
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const oldSocket = this.socket;
    this.socket = null;
    // A deliberate replacement, not a failure: the ladder is kept.
    this.socketBackoff.disconnected();
    oldSocket?.close(1000, "Foreground reconciliation");
    this.resetChannelsForReconnect(new Error("Terminal WebSocket is reconnecting"));
    this.ensureSocket();
  }

  /**
   * The link went silent, which a socket does not notice by itself: drop it, so
   * the HTTP fallback and the reconnect ladder take over.
   */
  dropConnection(): void {
    const socket = this.socket;
    if (!socket) return;
    this.stopHeartbeat();
    this.socket = null;
    this.serverReady = false;
    socket.close(1000, "Link went silent");
    this.resetChannelsForReconnect(
      new Error("Terminal WebSocket closed before the operation completed"),
    );
    this.fallbackAndReconnect();
  }

  /** The link is back: an attempt made while it was silent will never be answered. */
  reconnectIfNotReady(): void {
    if (!this.serverReady) this.dropConnection();
  }

  private ensureSocket(): void {
    if (this.disposed || this.desired.size === 0 || this.socket || this.reconnectTimer) return;
    const createSocket =
      this.options.createSocket ?? ((url, protocols) => new WebSocket(url, protocols));
    let socket: WebSocket;
    try {
      socket = createSocket(this.options.url, [TERMINAL_WEBSOCKET_SUBPROTOCOL]);
    } catch {
      this.fallbackAndReconnect();
      return;
    }
    this.socket = socket;
    this.serverReady = false;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (this.socket !== socket) return;
      if (this.token) {
        this.send({
          type: "authenticate",
          version: TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
          token: this.token,
        });
      }
    };
    socket.onmessage = (message) => this.onMessage(socket, message);
    socket.onerror = () => {};
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.stopHeartbeat();
      this.socket = null;
      this.serverReady = false;
      this.resetChannelsForReconnect(
        new Error("Terminal WebSocket closed before the operation completed"),
      );
      this.fallbackAndReconnect();
    };
  }

  private onMessage(socket: WebSocket, message: MessageEvent): void {
    if (socket !== this.socket) return;
    if (this.heartbeat?.socket === socket) {
      this.heartbeat.unanswered = 0;
      this.heartbeat.nextProbeAt =
        performance.now() +
        (this.options.heartbeatIntervalMs ?? DEFAULT_TERMINAL_HEARTBEAT_INTERVAL_MS);
    }
    if (typeof message.data === "string") {
      let frame;
      try {
        frame = parseTerminalWebSocketServerControlFrame(message.data);
      } catch {
        socket.close(4004, "Malformed server control frame");
        return;
      }
      switch (frame.type) {
        case "ready":
          this.serverReady = true;
          this.socketBackoff.connected();
          this.options.onSocketReady();
          for (const channel of this.desired.values()) this.sendSubscribe(channel);
          this.startHeartbeat();
          break;
        case "subscribed": {
          const channel = this.pendingRequests.get(frame.requestId);
          this.pendingRequests.delete(frame.requestId);
          if (!channel || this.desired.get(channel.sessionId) !== channel) {
            this.send({ type: "unsubscribe", channelId: frame.channelId });
            return;
          }
          if (
            channel.pendingRequestId !== frame.requestId ||
            frame.sessionId !== channel.sessionId
          ) {
            socket.close(4004, "Mismatched subscription response");
            return;
          }
          channel.pendingRequestId = null;
          channel.channelId = frame.channelId;
          channel.generation = frame.targetGeneration;
          channel.subscribeAttempts = 0;
          this.channels.set(frame.channelId, channel);
          if (frame.recovery === "snapshot-required") {
            channel.revision = null;
            channel.receivedRevision = null;
            channel.awaitingSnapshot = true;
            channel.requiresResubscribe = false;
            this.clearBuffered(channel);
            this.markUnavailable(channel);
            void this.emit(channel, {
              desynced: true,
              generation: frame.targetGeneration,
              revision: frame.targetRevision,
            }).catch(() => undefined);
          } else {
            channel.generation = frame.baseGeneration;
            channel.revision = frame.baseRevision;
            channel.receivedRevision = frame.baseRevision;
            channel.awaitingSnapshot = false;
            channel.requiresResubscribe = false;
            this.markReady(channel);
          }
          this.resolveReady(channel);
          break;
        }
        case "desync": {
          const channel = this.channels.get(frame.channelId);
          if (!channel) return;
          channel.applicationEpoch += 1;
          channel.awaitingSnapshot = true;
          channel.requiresResubscribe = true;
          channel.revision = null;
          channel.receivedRevision = null;
          this.clearBuffered(channel);
          this.markUnavailable(channel);
          void this.emit(channel, {
            desynced: true,
            generation: frame.generation,
            revision: frame.revision,
          }).catch(() => undefined);
          break;
        }
        case "unsubscribed":
          this.channels.delete(frame.channelId);
          break;
        case "input-results": {
          const channel = this.channels.get(frame.channelId);
          if (channel) this.resolveInputThrough(channel, frame.throughOperationId);
          break;
        }
        case "operation-result": {
          const pending = this.pendingOperations.get(frame.operationId);
          if (!pending) return;
          // Input that succeeded is settled only by `input-results`; this
          // frame answers failures and resizes.
          if (
            pending.channel.channelId !== frame.channelId ||
            pending.operation !== frame.operation ||
            (frame.ok && frame.operation === "input")
          ) {
            socket.close(4004, "Mismatched operation response");
            return;
          }
          if (frame.ok) this.resolveOperation(frame.operationId);
          else
            this.rejectOperation(
              frame.operationId,
              new Error(frame.message || `Terminal ${frame.operation} failed`),
            );
          break;
        }
        case "error":
          if (frame.requestId !== undefined) {
            const channel = this.pendingRequests.get(frame.requestId);
            this.pendingRequests.delete(frame.requestId);
            if (channel && channel.pendingRequestId === frame.requestId) {
              channel.pendingRequestId = null;
              this.resolveReady(channel);
              this.markUnavailable(channel);
              this.scheduleSubscribe(channel);
            }
          }
          if (frame.channelId !== undefined) {
            const channel = this.channels.get(frame.channelId);
            if (channel) {
              this.rejectChannelOperations(channel, new Error(frame.message));
              this.markUnavailable(channel);
              this.unsubscribeForRecovery(channel);
              this.scheduleSubscribe(channel);
            }
          }
          if (frame.fatal) socket.close(4004, frame.code);
          break;
        case "pong":
          if (this.livenessProbe?.socket === socket && this.livenessProbe.nonce === frame.nonce) {
            this.clearLivenessProbe();
          }
          break;
        case "lifecycle":
          break;
      }
      return;
    }
    void this.readBinaryData(message.data)
      .then((data) => {
        if (socket !== this.socket) return;
        let frame;
        try {
          frame = decodeTerminalBinaryFrame(data);
        } catch {
          socket.close(4004, "Malformed server binary frame");
          return;
        }
        if (frame.type !== TERMINAL_BINARY_FRAME_TYPE.output) {
          socket.close(4004, "Server sent an input frame");
          return;
        }
        const channel = this.channels.get(frame.channelId);
        if (!channel) return;
        const payload: TerminalSocketPayload = {
          bytes: frame.bytes,
          generation: frame.generation,
          revision: frame.revision,
        };
        if (channel.awaitingSnapshot) {
          this.bufferAwaitingSnapshot(channel, payload);
          return;
        }
        this.enqueueOutput(channel, payload);
      })
      .catch(() => {
        if (socket === this.socket) socket.close(4004, "Unsupported server binary payload");
      });
  }

  private recoverOutputChannel(channel: DesiredChannel): void {
    if (this.desired.get(channel.sessionId) !== channel) return;
    channel.applicationEpoch += 1;
    channel.awaitingSnapshot = true;
    channel.requiresResubscribe = true;
    channel.revision = null;
    channel.receivedRevision = null;
    this.clearAcknowledgement(channel);
    this.clearBuffered(channel);
    this.markUnavailable(channel);
    this.unsubscribeForRecovery(channel);
    // A cursorless subscription explicitly requests snapshot recovery. Wait
    // for the bounded old tail to retire before admitting another batch.
    void channel.applicationTail.then(() => this.scheduleSubscribe(channel));
  }

  private enqueueOutput(channel: DesiredChannel, payload: TerminalSocketPayload): void {
    const bytes = payload.bytes?.byteLength ?? 0;
    if (
      channel.pendingOutputFrames >=
        (this.options.maxPendingOutputFrames ?? DEFAULT_MAX_AWAITING_SNAPSHOT_FRAMES) ||
      channel.pendingOutputBytes + bytes >
        (this.options.maxPendingOutputBytes ?? DEFAULT_MAX_PENDING_OUTPUT_BYTES)
    ) {
      this.recoverOutputChannel(channel);
      return;
    }
    const epoch = channel.applicationEpoch;
    channel.pendingOutputFrames += 1;
    channel.pendingOutputBytes += bytes;
    channel.applicationTail = channel.applicationTail
      .then(() => this.applyOutput(channel, payload, epoch))
      .catch(() => {
        if (channel.applicationEpoch === epoch) this.recoverOutputChannel(channel);
      })
      .finally(() => {
        channel.pendingOutputFrames -= 1;
        channel.pendingOutputBytes -= bytes;
      });
  }

  private async applyOutput(
    channel: DesiredChannel,
    payload: TerminalSocketPayload,
    epoch: number,
  ): Promise<void> {
    if (
      payload.bytes === undefined ||
      channel.awaitingSnapshot ||
      epoch !== channel.applicationEpoch ||
      this.desired.get(channel.sessionId) !== channel
    )
      return;
    if (channel.generation !== payload.generation) {
      channel.applicationEpoch += 1;
      channel.awaitingSnapshot = true;
      channel.requiresResubscribe = true;
      channel.revision = null;
      channel.receivedRevision = null;
      this.clearBuffered(channel);
      this.bufferAwaitingSnapshot(channel, payload);
      this.markUnavailable(channel);
      void this.emit(channel, {
        desynced: true,
        generation: payload.generation,
        revision: payload.revision,
      }).catch(() => undefined);
      return;
    }
    const receivedRevision = channel.receivedRevision ?? channel.revision ?? 0;
    if (payload.revision <= receivedRevision) return;
    if (payload.revision !== receivedRevision + 1) {
      channel.applicationEpoch += 1;
      channel.awaitingSnapshot = true;
      channel.requiresResubscribe = true;
      channel.revision = null;
      channel.receivedRevision = null;
      this.clearBuffered(channel);
      this.bufferAwaitingSnapshot(channel, payload);
      this.markUnavailable(channel);
      void this.emit(channel, {
        desynced: true,
        generation: payload.generation,
        revision: payload.revision,
      }).catch(() => undefined);
      return;
    }
    channel.receivedRevision = payload.revision;
    await this.emit(channel, payload);
    if (
      this.desired.get(channel.sessionId) !== channel ||
      channel.awaitingSnapshot ||
      epoch !== channel.applicationEpoch ||
      channel.generation !== payload.generation
    )
      return;
    channel.revision = payload.revision;
    this.scheduleAcknowledgement(channel, payload.generation, payload.revision);
  }

  private flushBuffered(channel: DesiredChannel): void {
    const buffered = channel.buffered.splice(0).sort((a, b) => a.revision - b.revision);
    channel.bufferedBytes = 0;
    for (const payload of buffered) {
      this.enqueueOutput(channel, payload);
      if (channel.awaitingSnapshot) return;
    }
  }

  private bufferAwaitingSnapshot(channel: DesiredChannel, payload: TerminalSocketPayload): void {
    const payloadBytes = payload.bytes?.byteLength ?? 0;
    const maxFrames =
      this.options.maxAwaitingSnapshotFrames ?? DEFAULT_MAX_AWAITING_SNAPSHOT_FRAMES;
    const maxBytes =
      this.options.maxAwaitingSnapshotBytes ?? TERMINAL_WEBSOCKET_CHANNEL_SOFT_BUFFER_BYTES;
    if (channel.buffered.length >= maxFrames || channel.bufferedBytes + payloadBytes > maxBytes) {
      this.clearBuffered(channel);
      channel.requiresResubscribe = true;
      this.markUnavailable(channel);
      return;
    }
    channel.buffered.push(payload);
    channel.bufferedBytes += payloadBytes;
  }

  private sendSubscribe(channel: DesiredChannel): void {
    if (
      channel.channelId !== null ||
      channel.pendingRequestId !== null ||
      this.socket?.readyState !== WebSocket.OPEN ||
      !this.serverReady ||
      this.desired.get(channel.sessionId) !== channel
    )
      return;
    if (channel.retryTimer) {
      clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
    }
    this.requestId += 1;
    const requestId = this.requestId;
    channel.pendingRequestId = requestId;
    this.pendingRequests.set(requestId, channel);
    const identity = channel.sizeClientId === undefined ? {} : { clientId: channel.sizeClientId };
    this.send(
      channel.generation === null || channel.revision === null
        ? {
            type: "subscribe",
            requestId,
            sessionId: channel.sessionId,
            ...identity,
          }
        : {
            type: "subscribe",
            requestId,
            sessionId: channel.sessionId,
            ...identity,
            knownGeneration: channel.generation,
            knownRevision: channel.revision,
          },
    );
  }

  private send(frame: TerminalWebSocketClientControlFrame): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error("Terminal WebSocket is not open");
    }
    socket.send(JSON.stringify(frame));
  }

  private async emit(channel: DesiredChannel, payload: TerminalSocketPayload): Promise<void> {
    await Promise.all(Array.from(channel.callbacks.keys(), (callback) => callback(payload)));
  }

  private resolveReady(channel: DesiredChannel): void {
    if (channel.readyResolved) return;
    channel.readyResolved = true;
    channel.resolveReady();
  }

  /**
   * Readiness retires this terminal's compatibility transport, so it must mean
   * "this channel can carry the terminal", not merely "a snapshot arrived". A
   * channel with no live subscription — after a reconnect, or between an
   * unsubscribe and its replacement — has no transport of its own, and
   * announcing it would strand the terminal with none at all.
   */
  private markReady(channel: DesiredChannel): void {
    if (
      channel.usable ||
      channel.channelId === null ||
      this.desired.get(channel.sessionId) !== channel
    )
      return;
    channel.usable = true;
    channel.unavailableNotified = false;
    this.options.onChannelReady?.(channel.sessionId);
  }

  private markUnavailable(channel: DesiredChannel): void {
    channel.usable = false;
    if (channel.unavailableNotified) return;
    channel.unavailableNotified = true;
    this.options.onChannelUnavailable?.(channel.sessionId);
  }

  private fallbackAndReconnect(): void {
    this.options.onFallbackRequired();
    if (this.disposed || this.desired.size === 0 || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureSocket();
    }, this.socketBackoff.nextDelayMs());
  }

  /**
   * A denied subscription costs the backend two command invocations per
   * attempt, so a session the server will never accept must not be retried at a
   * fixed interval forever, nor in lock-step with every other client it denied.
   * `delay` is only supplied for a recovery resubscribe the client itself
   * initiated, which is not a failed attempt.
   */
  private scheduleSubscribe(channel: DesiredChannel, delay?: number): void {
    if (this.disposed || this.desired.get(channel.sessionId) !== channel || channel.retryTimer)
      return;
    let wait = delay;
    if (wait === undefined) {
      wait = reconnectDelayMs(this.subscriptionRetryPolicy, channel.subscribeAttempts, this.random);
      channel.subscribeAttempts += 1;
    }
    channel.retryTimer = setTimeout(() => {
      channel.retryTimer = null;
      this.sendSubscribe(channel);
    }, wait);
  }

  private unsubscribeForRecovery(channel: DesiredChannel): void {
    this.flushAcknowledgement(channel);
    if (channel.channelId !== null) {
      try {
        this.send({ type: "unsubscribe", channelId: channel.channelId });
      } catch {
        // Socket close reconciliation will finish cleanup.
      }
      this.channels.delete(channel.channelId);
      channel.channelId = null;
    }
    channel.requiresResubscribe = false;
    this.clearBuffered(channel);
    this.rejectChannelOperations(channel, new Error("Terminal channel is recovering"));
  }

  private removeChannel(channel: DesiredChannel): void {
    channel.outputRefreshPending = false;
    this.flushAcknowledgement(channel);
    this.desired.delete(channel.sessionId);
    if (channel.retryTimer) clearTimeout(channel.retryTimer);
    channel.retryTimer = null;
    if (channel.pendingRequestId !== null) {
      this.pendingRequests.delete(channel.pendingRequestId);
      channel.pendingRequestId = null;
    }
    if (channel.channelId !== null) {
      try {
        this.send({ type: "unsubscribe", channelId: channel.channelId });
      } catch {
        // The channel is already locally removed; close recovery has nothing left to do.
      }
      this.channels.delete(channel.channelId);
      channel.channelId = null;
    }
    this.rejectChannelOperations(channel, new Error("Terminal channel was unsubscribed"));
    this.resolveReady(channel);
  }

  private resetChannelsForReconnect(error: Error): void {
    this.channels.clear();
    this.pendingRequests.clear();
    this.rejectAllOperations(error);
    for (const channel of this.desired.values()) {
      // The new socket subscribes every channel afresh.
      channel.outputRefreshPending = false;
      this.clearAcknowledgement(channel);
      channel.applicationEpoch += 1;
      if (channel.retryTimer) clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
      channel.channelId = null;
      channel.pendingRequestId = null;
      // Once per drop. Each failed attempt during an outage ends here too, and
      // every announcement costs each terminal a snapshot and a session read
      // that cannot succeed. The new subscription says what recovery it needs.
      const alreadyAnnounced = channel.awaitingSnapshot;
      channel.awaitingSnapshot = true;
      channel.requiresResubscribe = false;
      channel.receivedRevision = channel.revision;
      this.clearBuffered(channel);
      this.markUnavailable(channel);
      if (alreadyAnnounced) continue;
      void this.emit(channel, {
        desynced: true,
        generation: channel.generation ?? 0,
        revision: channel.revision ?? 0,
      }).catch(() => undefined);
    }
  }

  private usableChannel(sessionId: string): DesiredChannel | null {
    const channel = this.desired.get(sessionId);
    if (!channel || !channel.usable || channel.channelId === null) return null;
    return channel;
  }

  private clearBuffered(channel: DesiredChannel): void {
    channel.buffered = [];
    channel.bufferedBytes = 0;
  }

  private scheduleAcknowledgement(
    channel: DesiredChannel,
    generation: number,
    revision: number,
  ): void {
    channel.pendingAcknowledgement = { generation, revision };
    if (channel.acknowledgementTimer) return;
    const delay = Math.max(
      0,
      this.options.acknowledgementDelayMs ?? DEFAULT_TERMINAL_ACKNOWLEDGEMENT_DELAY_MS,
    );
    if (delay === 0) {
      this.flushAcknowledgement(channel);
      return;
    }
    channel.acknowledgementTimer = setTimeout(() => this.flushAcknowledgement(channel), delay);
  }

  private flushAcknowledgement(channel: DesiredChannel): void {
    if (channel.acknowledgementTimer) clearTimeout(channel.acknowledgementTimer);
    channel.acknowledgementTimer = null;
    const acknowledgement = channel.pendingAcknowledgement;
    channel.pendingAcknowledgement = null;
    if (
      !acknowledgement ||
      channel.channelId === null ||
      this.desired.get(channel.sessionId) !== channel ||
      this.socket?.readyState !== WebSocket.OPEN
    )
      return;
    try {
      this.send({
        type: "ack",
        channelId: channel.channelId,
        generation: acknowledgement.generation,
        revision: acknowledgement.revision,
      });
    } catch {
      // ACKs are cumulative and advisory. A concurrent socket close will
      // reconcile from the authoritative snapshot after reconnect.
    }
  }

  private clearAcknowledgement(channel: DesiredChannel): void {
    if (channel.acknowledgementTimer) clearTimeout(channel.acknowledgementTimer);
    channel.acknowledgementTimer = null;
    channel.pendingAcknowledgement = null;
  }

  private splitUtf8(bytes: Uint8Array, maxPayload: number): Uint8Array[] {
    if (bytes.byteLength === 0) return [bytes];
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < bytes.byteLength) {
      let end = Math.min(bytes.byteLength, offset + maxPayload);
      if (end < bytes.byteLength) {
        while (end > offset && (bytes[end]! & 0xc0) === 0x80) end -= 1;
      }
      if (end === offset) end = Math.min(bytes.byteLength, offset + maxPayload);
      chunks.push(bytes.subarray(offset, end));
      offset = end;
    }
    return chunks;
  }

  private hasOperationCapacity(count: number, bytes: number): boolean {
    const maxCount = this.options.maxPendingOperations ?? DEFAULT_MAX_PENDING_OPERATIONS;
    const maxBytes = this.options.maxPendingOperationBytes ?? DEFAULT_MAX_PENDING_OPERATION_BYTES;
    return (
      this.pendingOperations.size + count <= maxCount &&
      this.pendingOperationBytes + bytes <= maxBytes
    );
  }

  private nextOperationId(): number {
    this.operationId = this.operationId >= Number.MAX_SAFE_INTEGER ? 1 : this.operationId + 1;
    while (this.pendingOperations.has(this.operationId)) {
      this.operationId = this.operationId >= Number.MAX_SAFE_INTEGER ? 1 : this.operationId + 1;
    }
    return this.operationId;
  }

  private registerOperation(
    operationId: number,
    channel: DesiredChannel,
    operation: PendingOperation["operation"],
    bytes: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = this.takeOperation(operationId);
        if (!pending) return;
        pending.reject(new Error(`Terminal ${operation} acknowledgement timed out`));
        this.markUnavailable(channel);
        this.socket?.close(4008, "Terminal operation acknowledgement timed out");
      }, this.options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS);
      this.pendingOperations.set(operationId, {
        channel,
        operation,
        bytes,
        timeout,
        resolve,
        reject,
      });
      this.pendingOperationBytes += bytes;
    });
  }

  private resolveOperation(operationId: number): void {
    const pending = this.takeOperation(operationId);
    pending?.resolve();
  }

  private resolveInputThrough(channel: DesiredChannel, throughOperationId: number): void {
    for (const [operationId, pending] of this.pendingOperations) {
      if (
        pending.channel === channel &&
        pending.operation === "input" &&
        operationId <= throughOperationId
      ) {
        this.resolveOperation(operationId);
      }
    }
  }

  private rejectOperation(operationId: number, error: Error): void {
    const pending = this.takeOperation(operationId);
    pending?.reject(error);
  }

  private takeOperation(operationId: number): PendingOperation | undefined {
    const pending = this.pendingOperations.get(operationId);
    if (!pending) return undefined;
    this.pendingOperations.delete(operationId);
    this.pendingOperationBytes -= pending.bytes;
    clearTimeout(pending.timeout);
    if (pending.channel.outputRefreshPending) {
      // After the caller has settled this operation and any others it is
      // settling in the same pass.
      const channel = pending.channel;
      queueMicrotask(() => this.refreshOutputWhenSettled(channel));
    }
    return pending;
  }

  private rejectChannelOperations(channel: DesiredChannel, error: Error): void {
    for (const [operationId, pending] of this.pendingOperations) {
      if (pending.channel === channel) this.rejectOperation(operationId, error);
    }
  }

  private rejectAllOperations(error: Error): void {
    for (const operationId of Array.from(this.pendingOperations.keys()))
      this.rejectOperation(operationId, error);
  }

  private asError(error: unknown, fallback: string): Error {
    return error instanceof Error ? error : new Error(fallback);
  }

  private closeIdleSocket(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // A later subscription starts a fresh connection, not the tail of an outage.
    this.socketBackoff.reset();
    this.rejectAllOperations(new Error("Terminal WebSocket closed because it is idle"));
    const socket = this.socket;
    this.socket = null;
    this.serverReady = false;
    socket?.close(1000, "No terminal subscriptions");
    this.channels.clear();
    this.pendingRequests.clear();
  }

  private async readBinaryData(data: unknown): Promise<ArrayBuffer | Uint8Array> {
    if (data instanceof ArrayBuffer || data instanceof Uint8Array) return data;
    if (data instanceof Blob) return data.arrayBuffer();
    throw new TypeError("Unsupported WebSocket binary payload");
  }
}

export function terminalWebSocketUrl(baseUrl?: string): string {
  const httpUrl = baseUrl
    ? // A leaf workspace relayed through its command node keeps the relay prefix.
      /\/__orkestrator\/nodes\/[^/]+\/?$/.test(new URL(baseUrl).pathname)
      ? new URL(`${baseUrl.replace(/\/+$/, "")}${TERMINAL_WEBSOCKET_PATH}`)
      : new URL(TERMINAL_WEBSOCKET_PATH, `${baseUrl}/`)
    : new URL(TERMINAL_WEBSOCKET_PATH, window.location.href);
  httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return httpUrl.toString();
}
