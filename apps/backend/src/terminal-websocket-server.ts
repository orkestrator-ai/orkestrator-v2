import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  parseTerminalWebSocketClientControlFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_CHANNEL_HARD_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_CHANNEL_SOFT_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_CLOSE,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_MAX_CONTROL_BYTES,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION,
  TERMINAL_WEBSOCKET_PATH,
  TERMINAL_WEBSOCKET_SOCKET_HARD_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_SOCKET_SOFT_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
  TerminalWebSocketControlFrameError,
  type TerminalWebSocketServerControlFrame,
} from "@orkestrator/protocol/terminal-websocket";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("gateway.terminal");

type BackendInvoker = {
  invoke(command: string, args: Record<string, unknown>): Promise<unknown> | unknown;
};

type TerminalSnapshot = {
  mode?: "full" | "delta";
  output: string;
  revision: number;
  generation: number;
  deltas?: Array<{ revision: number; text: string }>;
};

type TerminalEvent = {
  generation: number;
  revision: number;
  bytes: Uint8Array;
};

export const TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_SESSIONS = 4_096;
export const TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS = 4_096;
export const TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES = 8 * 1024 * 1024;
/**
 * Size-ownership client ids remembered per socket, so a dropped connection
 * can give up what its client owned. A normal client sends one; ids past the
 * bound still resize, and their ownership lapses with its lease instead.
 */
export const TERMINAL_WEBSOCKET_MAX_SIZE_CLIENT_IDS = 8;

/**
 * Channel frames stop moving to the socket once it holds this much. The backlog
 * then stays in the per-channel queues, where the channel soft limit desyncs only
 * the channel that built it. With no watermark a flood moves through its queue
 * into the socket, and the next frame on any quiet channel trips the socket soft
 * limit instead.
 */
export const TERMINAL_WEBSOCKET_FLUSH_LOW_WATERMARK_BYTES = 256 * 1024;

/**
 * Messages from this size are deflated on a socket that negotiated it. A
 * keystroke's echo and most control frames are smaller and go out as they are.
 */
export const TERMINAL_WEBSOCKET_COMPRESSION_THRESHOLD_BYTES = 1024;
/**
 * Sockets that may negotiate compression at once. Without context takeover a
 * socket holds no window between messages (at most about 20 KiB more than an
 * uncompressed one, measured under Bun 1.4 and 1.5), so this only bounds what an
 * unexpected runtime change could cost. Past it a new socket is uncompressed.
 */
export const TERMINAL_WEBSOCKET_MAX_COMPRESSED_SOCKETS = 32;

/**
 * Whether the client offers `permessage-deflate` on terms this server takes.
 * An offer that demands a small server window is declined: under Bun that
 * window stays allocated for the socket's whole life (about 150 KiB).
 */
function offersCompression(request: IncomingMessage): boolean {
  const offers = String(request.headers["sec-websocket-extensions"] ?? "").toLowerCase();
  return (
    offers.split(",").some((offer) => offer.split(";")[0]!.trim() === "permessage-deflate") &&
    !offers.includes("server_max_window_bits")
  );
}

type QueuedFrame = { data: string | Uint8Array; bytes: number; outputBytes?: number };

/** Header bytes charged to a buffered event when projecting queue growth. */
const FRAME_OVERHEAD_BYTES = 16;

type Channel = {
  id: number;
  sessionId: string;
  generation: number;
  revision: number;
  inputSequence: number;
  queue: QueuedFrame[];
  queuedBytes: number;
  desynced: boolean;
  reconciling: boolean;
  /**
   * False for an input-only channel (`subscribe` with `output: false`): no
   * output, replay or desync is ever queued for it. Input is unaffected.
   */
  output: boolean;
  bufferedLive: TerminalEvent[];
  /** Running total of `bufferedLive`; re-summing it per event is quadratic. */
  bufferedLiveBytes: number;
  pendingDesync: {
    reason: "revision-gap" | "generation-changed" | "slow-consumer";
    generation: number;
    revision: number;
  } | null;
};

type OperationSequence = {
  tail: Promise<void>;
  count: number;
  bytes: number;
};

type SocketState = {
  ws: WebSocket;
  /** Gives back this socket's place among the compressed ones; idempotent. */
  releaseCompression: () => void;
  authenticated: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  credentialExpiryTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeRevocation: (() => void) | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  channels: Map<number, Channel>;
  sessions: Map<string, Channel>;
  controlQueue: QueuedFrame[];
  queuedBytes: number;
  nextChannelId: number;
  roundRobinCursor: number;
  flushScheduled: boolean;
  /** Sends whose callback has not fired. Those callbacks are what end a pause. */
  inFlightSends: number;
  /** Channel backlog is waiting on the socket; a send callback will resume it. */
  flushPaused: boolean;
  /**
   * Newest input that succeeded per channel since the last flush. It holds one
   * entry per channel with a completed operation, so the pending-operation
   * bounds bound it too.
   */
  pendingInputResults: Map<number, number>;
  invalidChannelFrames: number;
  pendingOperations: number;
  /** Client ids this socket's resizes named (`terminals/size-ownership.ts`). */
  sizeClientIds: Set<string>;
};

export type TerminalWebSocketServerOptions = {
  backend: BackendInvoker;
  tokenMatches(request: IncomingMessage, suppliedToken?: string): boolean;
  credentialExpiresAt?(request: IncomingMessage, suppliedToken?: string): number | null;
  onCredentialRevoked?(
    request: IncomingMessage,
    suppliedToken: string | undefined,
    close: () => void,
  ): () => void;
  originAllowed(request: IncomingMessage): boolean;
  authTimeoutMs?: number;
  maxSockets?: number;
  maxChannelsPerSocket?: number;
  maxChannels?: number;
  maxCompressedSockets?: number;
  metrics?: {
    recordTerminalWebSocketCompression(change: "opened" | "closed" | "declined"): void;
    recordTerminalWebSocketOpened(): void;
    recordTerminalWebSocketClosed(): void;
    recordTerminalWebSocketFramedBytes(receivedBytes: number, sentBytes: number): void;
    recordTerminalWebSocketRejected(): void;
    recordTerminalWebSocketChannelOpened(): void;
    recordTerminalWebSocketChannelClosed(): void;
    recordTerminalWebSocketReceived(bytes: number, acknowledgement: boolean): void;
    recordTerminalWebSocketSent(bytes: number, outputBytes?: number): void;
    recordTerminalWebSocketDesync(): void;
    recordTerminalWebSocketQueuedBytes(bytes: number): void;
  };
};

export const TERMINAL_WEBSOCKET_MAX_SOCKETS = 64;
export const TERMINAL_WEBSOCKET_MAX_CHANNELS_PER_SOCKET = 256;
export const TERMINAL_WEBSOCKET_MAX_CHANNELS = 4_096;

function webSocketFrameBytes(payloadBytes: number, masked: boolean): number {
  const maskBytes = masked ? 4 : 0;
  if (payloadBytes < 126) return payloadBytes + 2 + maskBytes;
  if (payloadBytes <= 0xffff) return payloadBytes + 4 + maskBytes;
  return payloadBytes + 10 + maskBytes;
}

function rawDataBytes(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const sharedEncoder = new TextEncoder();
// Neither decode streams, so neither decoder carries anything between messages.
const controlFrameDecoder = new TextDecoder("utf-8", { fatal: true });
const inputDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

function terminalEvent(payload: unknown): TerminalEvent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const value = payload as { text?: unknown; generation?: unknown; revision?: unknown };
  if (
    typeof value.text !== "string" ||
    !Number.isSafeInteger(value.generation) ||
    (value.generation as number) < 0 ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0
  )
    return null;
  return {
    generation: value.generation as number,
    revision: value.revision as number,
    bytes: sharedEncoder.encode(value.text),
  };
}

/**
 * A backend command that could not reach its terminal process reports the
 * refusal in band rather than throwing. Acknowledging it as delivered would
 * tell the user a keystroke landed in a shell that is no longer running.
 */
function operationRefusal(result: unknown): string | null {
  if (
    result &&
    typeof result === "object" &&
    (result as { delivered?: unknown }).delivered === false
  ) {
    return "Terminal session is not running";
  }
  return null;
}

function validSnapshot(value: unknown): value is TerminalSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<TerminalSnapshot>;
  return (
    typeof snapshot.output === "string" &&
    Number.isSafeInteger(snapshot.revision) &&
    snapshot.revision! >= 0 &&
    Number.isSafeInteger(snapshot.generation) &&
    snapshot.generation! >= 0
  );
}

function webSocketServer(compressed: boolean): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    // Bounds the inflated size of a deflated message too.
    maxPayload: TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(TERMINAL_WEBSOCKET_SUBPROTOCOL) ? TERMINAL_WEBSOCKET_SUBPROTOCOL : false,
    perMessageDeflate: compressed && {
      threshold: TERMINAL_WEBSOCKET_COMPRESSION_THRESHOLD_BYTES,
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
    },
  });
}

export class TerminalWebSocketGateway {
  private readonly server = webSocketServer(false);
  /** Takes only upgrades that hold a compression slot; every other rule is the same. */
  private readonly compressedServer = webSocketServer(true);
  private compressedSockets = 0;
  private readonly sockets = new Set<SocketState>();
  private readonly upgradeSockets = new Set<Duplex>();
  private readonly sessionOperations = new Map<string, OperationSequence>();
  /** Sockets with queued operations; a disconnected one has already left `sockets`. */
  private readonly operationSockets = new Set<SocketState>();
  private pendingOperationCount = 0;
  private pendingOperationBytes = 0;
  private channelCount = 0;
  private readonly encoder = new TextEncoder();
  private readonly authTimeoutMs: number;
  private readonly maxSockets: number;
  private readonly maxChannelsPerSocket: number;
  private readonly maxChannels: number;
  private readonly maxCompressedSockets: number;
  private pendingHttpDrains = 0;

  constructor(private readonly options: TerminalWebSocketServerOptions) {
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.maxSockets = options.maxSockets ?? TERMINAL_WEBSOCKET_MAX_SOCKETS;
    this.maxChannelsPerSocket =
      options.maxChannelsPerSocket ?? TERMINAL_WEBSOCKET_MAX_CHANNELS_PER_SOCKET;
    this.maxChannels = options.maxChannels ?? TERMINAL_WEBSOCKET_MAX_CHANNELS;
    this.maxCompressedSockets =
      options.maxCompressedSockets ?? TERMINAL_WEBSOCKET_MAX_COMPRESSED_SOCKETS;
  }

  /** A compression slot for this upgrade, or null when it must stay uncompressed. */
  private takeCompression(request: IncomingMessage): (() => void) | null {
    if (!offersCompression(request)) return null;
    if (this.compressedSockets >= this.maxCompressedSockets) {
      this.options.metrics?.recordTerminalWebSocketCompression("declined");
      return null;
    }
    this.compressedSockets += 1;
    this.options.metrics?.recordTerminalWebSocketCompression("opened");
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.compressedSockets -= 1;
      this.options.metrics?.recordTerminalWebSocketCompression("closed");
    };
  }

  /** `compress` is the listener's setting; the client must also offer it. */
  handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    options: { compress?: boolean } = {},
  ): boolean {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://orkestrator.local");
    } catch {
      this.rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    if (url.pathname !== TERMINAL_WEBSOCKET_PATH) return false;
    // Browsers always send Origin. A non-browser/direct client may omit it, but
    // then it must authenticate in-band; accepting a cookie-authenticated
    // origin-less upgrade would bypass the browser CSWSH check.
    if (
      (request.headers.origin && !this.options.originAllowed(request)) ||
      (!request.headers.origin && this.options.tokenMatches(request))
    ) {
      this.rejectUpgrade(socket, 403, "Origin not allowed");
      return true;
    }
    const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((value) => value.trim());
    if (!protocols.includes(TERMINAL_WEBSOCKET_SUBPROTOCOL)) {
      this.rejectUpgrade(socket, 426, "Terminal WebSocket protocol required", {
        "Sec-WebSocket-Protocol": TERMINAL_WEBSOCKET_SUBPROTOCOL,
      });
      return true;
    }
    if (this.sockets.size + this.upgradeSockets.size >= this.maxSockets) {
      this.rejectUpgrade(socket, 503, "Terminal WebSocket capacity reached");
      return true;
    }
    this.upgradeSockets.add(socket);
    const compression = options.compress ? this.takeCompression(request) : null;
    const releaseCompression = compression ?? (() => {});
    socket.once("close", () => {
      this.upgradeSockets.delete(socket);
      releaseCompression();
    });
    try {
      const server = compression ? this.compressedServer : this.server;
      server.handleUpgrade(request, socket, head, (ws) => {
        this.upgradeSockets.delete(socket);
        this.accept(ws, request, releaseCompression);
      });
    } catch {
      this.upgradeSockets.delete(socket);
      releaseCompression();
      log.debug("upgrade-rejected");
      if (!socket.destroyed) this.rejectUpgrade(socket, 400, "Bad Request");
    }
    return true;
  }

  emit(event: string, payload: unknown): void {
    // Terminal output is the highest-volume event in the system and this runs
    // for every one of them. Decide there is nothing to do before paying for a
    // UTF-8 encode whose result would only be discarded — the transport is
    // opt-in, so no socket at all is the common case.
    if (this.sockets.size === 0 || !event.startsWith("terminal-output-")) return;
    const sessionId = event.slice("terminal-output-".length);
    let output: TerminalEvent | null = null;
    for (const state of this.sockets) {
      const channel = state.sessions.get(sessionId);
      if (!channel || !channel.output || channel.desynced || channel.pendingDesync) continue;
      output ??= terminalEvent(payload);
      if (!output) return;
      if (channel.reconciling) {
        const frameBytes = output.bytes.byteLength + FRAME_OVERHEAD_BYTES;
        const projected = channel.queuedBytes + channel.bufferedLiveBytes + frameBytes;
        if (projected > TERMINAL_WEBSOCKET_CHANNEL_SOFT_BUFFER_BYTES) {
          channel.bufferedLive = [];
          channel.bufferedLiveBytes = 0;
          // The client cannot interpret a channel-scoped frame until it has
          // received `subscribed`. Defer the desync until that mapping exists.
          channel.pendingDesync = {
            reason: "slow-consumer",
            generation: output.generation,
            revision: output.revision,
          };
        } else {
          channel.bufferedLive.push(output);
          channel.bufferedLiveBytes += frameBytes;
        }
        continue;
      }
      this.enqueueOutput(state, channel, output);
    }
  }

  close(): void {
    // Shutdown must not wait for a peer to answer the WebSocket close handshake;
    // the backend HTTP listener cannot finish closing while an upgraded socket
    // remains attached. Reconnect recovery is snapshot-authoritative anyway.
    this.revokeConnections();
    this.server.close();
    this.compressedServer.close();
  }

  /** Revoke every credential latched by an existing or in-flight upgrade. */
  revokeConnections(): void {
    // Queued operations check this flag when their turn comes. A plain disconnect
    // leaves it set on purpose so accepted input survives a reconnect; revocation
    // refuses the whole queue, including one a closed socket left behind. Nothing
    // can change the answer after this, so a queue need not keep watching.
    for (const state of this.operationSockets) {
      state.authenticated = false;
      this.releaseCredentialWatch(state);
    }
    for (const state of Array.from(this.sockets)) {
      state.authenticated = false;
      state.ws.terminate();
    }
    for (const socket of Array.from(this.upgradeSockets)) socket.destroy();
    this.upgradeSockets.clear();
  }

  private accept(ws: WebSocket, request: IncomingMessage, releaseCompression: () => void): void {
    const authenticated = this.options.tokenMatches(request);
    const state: SocketState = {
      ws,
      releaseCompression,
      authenticated,
      authTimer: null,
      credentialExpiryTimer: null,
      unsubscribeRevocation: null,
      closeTimer: null,
      channels: new Map(),
      sessions: new Map(),
      controlQueue: [],
      queuedBytes: 0,
      nextChannelId: 1,
      roundRobinCursor: 0,
      flushScheduled: false,
      inFlightSends: 0,
      flushPaused: false,
      pendingInputResults: new Map(),
      invalidChannelFrames: 0,
      pendingOperations: 0,
      sizeClientIds: new Set(),
    };
    this.sockets.add(state);
    this.options.metrics?.recordTerminalWebSocketOpened();
    ws.binaryType = "arraybuffer";
    ws.on("message", (data, isBinary) => this.onMessage(state, request, data, isBinary));
    ws.on("error", (error) =>
      log.debug("socket-error", () => ({ error: formatLogError(error, { stack: false }) })),
    );
    ws.once("close", () => this.dispose(state));
    if (authenticated) {
      this.ready(state);
      this.scheduleCredentialExpiry(state, request);
    } else {
      state.authTimer = setTimeout(() => {
        this.closeSocket(
          state,
          TERMINAL_WEBSOCKET_CLOSE.authenticationRequired,
          "Authentication required",
        );
      }, this.authTimeoutMs);
      state.authTimer.unref?.();
    }
  }

  private onMessage(
    state: SocketState,
    request: IncomingMessage,
    data: RawData,
    isBinary: boolean,
  ): void {
    if (state.ws.readyState !== WebSocket.OPEN) return;
    const bytes = rawDataBytes(data);
    // Client messages are masked. The protocol client sends each bounded
    // application message as one WebSocket frame, so this includes its exact
    // frame header without relying on runtime-specific socket counters. Both
    // directions count the message before compression, which the runtime
    // applies out of sight; the wire carries less on a compressed socket.
    this.options.metrics?.recordTerminalWebSocketFramedBytes(
      webSocketFrameBytes(bytes.byteLength, true),
      0,
    );
    if (isBinary) {
      this.options.metrics?.recordTerminalWebSocketReceived(bytes.byteLength, false);
      if (!state.authenticated) {
        this.fatal(
          state,
          "authentication-required",
          "Authenticate before sending terminal data",
          TERMINAL_WEBSOCKET_CLOSE.authenticationRequired,
        );
        return;
      }
      this.onBinary(state, bytes);
      return;
    }
    if (bytes.byteLength > TERMINAL_WEBSOCKET_MAX_CONTROL_BYTES) {
      this.options.metrics?.recordTerminalWebSocketReceived(bytes.byteLength, false);
      this.fatal(
        state,
        "frame-too-large",
        "Terminal control frame is too large",
        TERMINAL_WEBSOCKET_CLOSE.messageTooLarge,
      );
      return;
    }
    let frame;
    try {
      frame = parseTerminalWebSocketClientControlFrame(controlFrameDecoder.decode(bytes));
    } catch (error) {
      this.options.metrics?.recordTerminalWebSocketReceived(bytes.byteLength, false);
      const code =
        error instanceof TerminalWebSocketControlFrameError ? error.code : "malformed-frame";
      const closeCode =
        code === "unsupported-version"
          ? TERMINAL_WEBSOCKET_CLOSE.unsupportedVersion
          : code === "frame-too-large"
            ? TERMINAL_WEBSOCKET_CLOSE.messageTooLarge
            : TERMINAL_WEBSOCKET_CLOSE.protocolError;
      this.fatal(state, code, "Invalid terminal control frame", closeCode);
      return;
    }
    this.options.metrics?.recordTerminalWebSocketReceived(bytes.byteLength, frame.type === "ack");
    if (!state.authenticated) {
      if (frame.type !== "authenticate" || !this.options.tokenMatches(request, frame.token)) {
        this.fatal(
          state,
          "authentication-required",
          "Authentication required",
          TERMINAL_WEBSOCKET_CLOSE.authenticationRequired,
        );
        return;
      }
      state.authenticated = true;
      if (state.authTimer) clearTimeout(state.authTimer);
      state.authTimer = null;
      this.ready(state);
      this.scheduleCredentialExpiry(state, request, frame.token);
      return;
    }
    if (frame.type === "authenticate") {
      this.fatal(
        state,
        "malformed-frame",
        "Socket is already authenticated",
        TERMINAL_WEBSOCKET_CLOSE.protocolError,
      );
      return;
    }
    switch (frame.type) {
      case "subscribe":
        void this.subscribe(state, frame);
        break;
      case "unsubscribe":
        this.unsubscribe(state, frame.channelId);
        break;
      case "resize": {
        const channel = this.channel(state, frame.channelId);
        if (!channel) {
          this.operationResult(
            state,
            frame.channelId,
            frame.operationId,
            "resize",
            false,
            "Unknown terminal channel",
          );
          break;
        }
        if (
          frame.clientId !== undefined &&
          state.sizeClientIds.size < TERMINAL_WEBSOCKET_MAX_SIZE_CLIENT_IDS
        ) {
          state.sizeClientIds.add(frame.clientId);
        }
        this.enqueueOperation({
          state,
          channelId: channel.id,
          sessionId: channel.sessionId,
          operationId: frame.operationId,
          operation: "resize",
          bytes: 16,
          invoke: () => {
            // Input already accepted by the gateway must drain. A queued
            // geometry update has no meaning once its view has unsubscribed.
            if (state.channels.get(channel.id) !== channel) return { delivered: false };
            return this.options.backend.invoke("terminal_resize", {
              sessionId: channel.sessionId,
              cols: frame.cols,
              rows: frame.rows,
              ...(frame.clientId === undefined ? {} : { clientId: frame.clientId }),
            });
          },
        });
        break;
      }
      case "ping":
        // Through the bounded control queue like every other frame: the
        // answer only arrives once this socket's outbound path is draining.
        this.sendControl(state, { type: "pong", nonce: frame.nonce });
        break;
      case "ack": {
        const channel = this.channel(state, frame.channelId);
        if (
          channel &&
          frame.generation === channel.generation &&
          frame.revision <= channel.revision
        ) {
          state.invalidChannelFrames = 0;
        }
        break;
      }
    }
  }

  private onBinary(state: SocketState, bytes: Uint8Array): void {
    let frame;
    try {
      frame = decodeTerminalBinaryFrame(bytes);
    } catch {
      this.fatal(
        state,
        "malformed-frame",
        "Invalid terminal binary frame",
        TERMINAL_WEBSOCKET_CLOSE.protocolError,
      );
      return;
    }
    if (frame.type !== TERMINAL_BINARY_FRAME_TYPE.input) {
      this.fatal(
        state,
        "malformed-frame",
        "Clients may only send input frames",
        TERMINAL_WEBSOCKET_CLOSE.protocolError,
      );
      return;
    }
    const channel = this.channel(state, frame.channelId);
    if (!channel) {
      this.operationResult(
        state,
        frame.channelId,
        frame.revision,
        "input",
        false,
        "Unknown terminal channel",
      );
      return;
    }
    // Neither of these is a protocol violation, so neither may close the socket:
    // that would tear down every *other* terminal multiplexed onto it. A client
    // legitimately adopts a newer generation from an authoritative snapshot
    // before this channel has heard about the restart, and a stale sequence is
    // at worst a duplicate. Both are answered per channel.
    if (frame.generation !== channel.generation) {
      this.operationResult(
        state,
        channel.id,
        frame.revision,
        "input",
        false,
        "Terminal generation changed",
      );
      this.desync(state, channel, "generation-changed", frame.generation, channel.revision);
      return;
    }
    if (frame.revision <= channel.inputSequence) {
      this.operationResult(
        state,
        channel.id,
        frame.revision,
        "input",
        false,
        "Terminal input sequence is not increasing",
      );
      return;
    }
    channel.inputSequence = frame.revision;
    const data = inputDecoder.decode(frame.bytes);
    this.enqueueOperation({
      state,
      channelId: channel.id,
      sessionId: channel.sessionId,
      operationId: frame.revision,
      operation: "input",
      bytes: frame.bytes.byteLength,
      invoke: () =>
        this.options.backend.invoke("terminal_write", {
          sessionId: channel.sessionId,
          data,
        }),
    });
  }

  private async subscribe(
    state: SocketState,
    frame: Extract<
      ReturnType<typeof parseTerminalWebSocketClientControlFrame>,
      { type: "subscribe" }
    >,
  ): Promise<void> {
    if (state.sessions.has(frame.sessionId)) {
      this.sendControl(state, {
        type: "error",
        code: "subscription-denied",
        message: "Terminal is already subscribed",
        requestId: frame.requestId,
      });
      return;
    }
    if (state.channels.size >= this.maxChannelsPerSocket || this.channelCount >= this.maxChannels) {
      this.sendControl(state, {
        type: "error",
        code: "subscription-denied",
        message: "Terminal WebSocket channel capacity reached",
        requestId: frame.requestId,
      });
      return;
    }
    const channelId = this.allocateChannelId(state);
    if (channelId === null) {
      this.sendControl(state, {
        type: "error",
        code: "internal-error",
        message: "No terminal channels available",
        requestId: frame.requestId,
      });
      return;
    }
    const channel: Channel = {
      id: channelId,
      sessionId: frame.sessionId,
      generation: 0,
      revision: 0,
      inputSequence: 0,
      queue: [],
      queuedBytes: 0,
      desynced: false,
      reconciling: true,
      output: frame.output !== false,
      bufferedLive: [],
      bufferedLiveBytes: 0,
      pendingDesync: null,
    };
    // Register before reading the snapshot so concurrent terminal output is
    // buffered and can never fall between reconciliation and live delivery.
    state.channels.set(channel.id, channel);
    state.sessions.set(channel.sessionId, channel);
    this.channelCount += 1;
    this.options.metrics?.recordTerminalWebSocketChannelOpened();
    if (frame.clientId && state.sizeClientIds.size < TERMINAL_WEBSOCKET_MAX_SIZE_CLIENT_IDS) {
      state.sizeClientIds.add(frame.clientId);
    }
    try {
      const [statusValue, snapshotValue] = await Promise.all([
        this.options.backend.invoke("get_terminal_session", { sessionId: frame.sessionId }),
        this.options.backend.invoke("get_terminal_output_snapshot", {
          sessionId: frame.sessionId,
          ...("knownGeneration" in frame
            ? { sinceGeneration: frame.knownGeneration, sinceRevision: frame.knownRevision }
            : {}),
        }),
      ]);
      if (!validSnapshot(snapshotValue)) throw new Error("Invalid terminal snapshot");
      const running = Boolean(
        statusValue &&
        typeof statusValue === "object" &&
        (statusValue as { running?: unknown }).running,
      );
      // Remembered but not-yet-started sessions have generation 1. Unknown ids
      // have neither a running process nor retained/configured generation.
      if (!running && snapshotValue.generation === 0) {
        this.retireChannel(state, channel);
        this.sendControl(state, {
          type: "error",
          code: "subscription-denied",
          message: "Terminal session is unavailable",
          requestId: frame.requestId,
        });
        return;
      }
      if (state.channels.get(channel.id) !== channel) return;
      const hasCursor = frame.knownGeneration !== undefined && frame.knownRevision !== undefined;
      const knownGeneration = frame.knownGeneration ?? 0;
      const knownRevision = frame.knownRevision ?? 0;
      channel.generation = snapshotValue.generation;
      channel.revision = hasCursor ? knownRevision : 0;
      const cursorMatches = hasCursor && knownGeneration === snapshotValue.generation;
      const recovery =
        !cursorMatches || snapshotValue.mode !== "delta"
          ? "snapshot-required"
          : knownRevision === snapshotValue.revision
            ? "current"
            : "delta";
      this.sendControl(
        state,
        recovery === "snapshot-required"
          ? {
              type: "subscribed",
              requestId: frame.requestId,
              sessionId: frame.sessionId,
              channelId: channel.id,
              baseGeneration: null,
              baseRevision: null,
              targetGeneration: snapshotValue.generation,
              targetRevision: snapshotValue.revision,
              recovery,
            }
          : {
              type: "subscribed",
              requestId: frame.requestId,
              sessionId: frame.sessionId,
              channelId: channel.id,
              baseGeneration: knownGeneration,
              baseRevision: knownRevision,
              targetGeneration: snapshotValue.generation,
              targetRevision: snapshotValue.revision,
              recovery,
            },
      );
      if (recovery === "delta" && channel.output) {
        const deltas = snapshotValue.deltas ?? [
          { revision: snapshotValue.revision, text: snapshotValue.output },
        ];
        for (const delta of deltas) {
          if (delta.revision <= channel.revision) continue;
          this.enqueueOutput(state, channel, {
            generation: snapshotValue.generation,
            revision: delta.revision,
            bytes: this.encoder.encode(delta.text),
          });
        }
      } else if (recovery === "current") {
        channel.revision = snapshotValue.revision;
      } else {
        // The client is fetching this exact authoritative boundary. Live output
        // begins after it; retaining the pre-request cursor here would report a
        // false gap whenever the snapshot already contained output.
        channel.revision = snapshotValue.revision;
      }
      channel.reconciling = false;
      const pendingDesync = channel.pendingDesync;
      channel.pendingDesync = null;
      if (pendingDesync) {
        this.desync(
          state,
          channel,
          pendingDesync.reason,
          pendingDesync.generation,
          pendingDesync.revision,
        );
        return;
      }
      const buffered = channel.bufferedLive.splice(0).sort((a, b) => a.revision - b.revision);
      channel.bufferedLiveBytes = 0;
      for (const output of buffered) {
        if (output.generation === channel.generation && output.revision <= snapshotValue.revision)
          continue;
        this.enqueueOutput(state, channel, output);
      }
      this.sendControl(state, {
        type: "lifecycle",
        channelId: channel.id,
        state: running ? "running" : "exited",
        generation: snapshotValue.generation,
        revision: snapshotValue.revision,
      });
    } catch (error) {
      this.retireChannel(state, channel);
      log.warn("subscription-failed", { error: formatLogError(error) });
      this.sendControl(state, {
        type: "error",
        code: "terminal-unavailable",
        message: "Terminal session is unavailable",
        requestId: frame.requestId,
      });
    }
  }

  private enqueueOutput(state: SocketState, channel: Channel, output: TerminalEvent): void {
    if (!channel.output || channel.desynced || state.ws.readyState !== WebSocket.OPEN) return;
    if (output.generation !== channel.generation) {
      this.desync(state, channel, "generation-changed", output.generation, output.revision);
      return;
    }
    if (output.revision <= channel.revision) return;
    if (output.revision !== channel.revision + 1) {
      this.desync(state, channel, "revision-gap", output.generation, output.revision);
      return;
    }
    if (output.bytes.byteLength + 16 > TERMINAL_WEBSOCKET_MAX_BINARY_BYTES) {
      this.desync(state, channel, "slow-consumer", output.generation, output.revision);
      return;
    }
    const data = encodeTerminalBinaryFrame({
      type: TERMINAL_BINARY_FRAME_TYPE.output,
      channelId: channel.id,
      generation: output.generation,
      revision: output.revision,
      bytes: output.bytes,
    });
    const queued: QueuedFrame = {
      data,
      bytes: data.byteLength,
      outputBytes: output.bytes.byteLength,
    };
    const channelProjected = channel.queuedBytes + queued.bytes;
    const socketProjected = state.queuedBytes + state.ws.bufferedAmount + queued.bytes;
    if (
      channelProjected > TERMINAL_WEBSOCKET_CHANNEL_HARD_BUFFER_BYTES ||
      socketProjected > TERMINAL_WEBSOCKET_SOCKET_HARD_BUFFER_BYTES
    ) {
      this.closeSocket(
        state,
        TERMINAL_WEBSOCKET_CLOSE.slowConsumer,
        "Terminal socket exceeded its hard buffer limit",
      );
      return;
    }
    if (
      channelProjected > TERMINAL_WEBSOCKET_CHANNEL_SOFT_BUFFER_BYTES ||
      socketProjected > TERMINAL_WEBSOCKET_SOCKET_SOFT_BUFFER_BYTES
    ) {
      this.desync(state, channel, "slow-consumer", output.generation, output.revision);
      return;
    }
    channel.queue.push(queued);
    channel.queuedBytes += queued.bytes;
    state.queuedBytes += queued.bytes;
    this.options.metrics?.recordTerminalWebSocketQueuedBytes(
      state.queuedBytes + state.ws.bufferedAmount,
    );
    channel.revision = output.revision;
    if (!state.flushPaused) this.scheduleFlush(state);
  }

  private desync(
    state: SocketState,
    channel: Channel,
    reason: "revision-gap" | "generation-changed" | "slow-consumer",
    generation: number,
    revision: number,
  ): void {
    if (channel.desynced) return;
    channel.desynced = true;
    this.options.metrics?.recordTerminalWebSocketDesync();
    for (const queued of channel.queue) state.queuedBytes -= queued.bytes;
    channel.queue = [];
    channel.queuedBytes = 0;
    channel.bufferedLive = [];
    channel.bufferedLiveBytes = 0;
    this.sendControl(state, {
      type: "desync",
      channelId: channel.id,
      generation,
      revision,
      reason,
    });
  }

  private ready(state: SocketState): void {
    this.sendControl(state, {
      type: "ready",
      version: TERMINAL_WEBSOCKET_PROTOCOL_VERSION,
      socketId: randomBytes(12).toString("hex"),
      features: ["ping", "input-preserves-bom"],
    });
  }

  /** Accepted writes can still be draining after the client loses the socket. */
  drainAcceptedOperations(sessionId: string): Promise<void> | undefined {
    const tail = this.sessionOperations.get(sessionId)?.tail;
    if (!tail) return undefined;
    if (this.pendingHttpDrains >= TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS) {
      throw new Error("Terminal operation queue is full");
    }
    this.pendingHttpDrains += 1;
    return tail.finally(() => {
      this.pendingHttpDrains -= 1;
    });
  }

  private sendControl(state: SocketState, frame: TerminalWebSocketServerControlFrame): void {
    // Results collected so far go ahead of this frame, so a client still sees
    // every control frame in the order it would have without the coalescing.
    this.queueInputResults(state);
    this.queueControl(state, frame);
  }

  private queueInputResults(state: SocketState): void {
    if (state.pendingInputResults.size === 0) return;
    const results = Array.from(state.pendingInputResults);
    state.pendingInputResults.clear();
    for (const [channelId, throughOperationId] of results) {
      this.queueControl(state, { type: "input-results", channelId, throughOperationId });
    }
  }

  private queueControl(state: SocketState, frame: TerminalWebSocketServerControlFrame): void {
    if (state.ws.readyState !== WebSocket.OPEN) return;
    const data = JSON.stringify(frame);
    const queued: QueuedFrame = { data, bytes: Buffer.byteLength(data) };
    const projected = state.queuedBytes + state.ws.bufferedAmount + queued.bytes;
    if (projected > TERMINAL_WEBSOCKET_SOCKET_HARD_BUFFER_BYTES) {
      this.closeSocket(
        state,
        TERMINAL_WEBSOCKET_CLOSE.slowConsumer,
        "Terminal socket exceeded its hard buffer limit",
      );
      return;
    }
    state.controlQueue.push(queued);
    state.queuedBytes += queued.bytes;
    this.options.metrics?.recordTerminalWebSocketQueuedBytes(
      state.queuedBytes + state.ws.bufferedAmount,
    );
    this.scheduleFlush(state);
  }

  private scheduleFlush(state: SocketState): void {
    if (state.flushScheduled || state.ws.readyState !== WebSocket.OPEN) return;
    state.flushScheduled = true;
    setImmediate(() => this.flush(state));
  }

  /**
   * Whether channel frames must wait for the socket. Only true with a send in
   * flight: its callback is the only thing that resumes a pause, so anything
   * else in `bufferedAmount` must not be able to strand the backlog.
   */
  private socketBackedUp(state: SocketState): boolean {
    return (
      state.inFlightSends > 0 &&
      state.ws.bufferedAmount >= TERMINAL_WEBSOCKET_FLUSH_LOW_WATERMARK_BYTES
    );
  }

  private send(state: SocketState, frame: QueuedFrame): void {
    this.options.metrics?.recordTerminalWebSocketSent(frame.bytes, frame.outputBytes);
    this.options.metrics?.recordTerminalWebSocketFramedBytes(
      0,
      webSocketFrameBytes(frame.bytes, false),
    );
    state.inFlightSends += 1;
    state.ws.send(frame.data, { binary: typeof frame.data !== "string" }, (error) => {
      state.inFlightSends -= 1;
      if (error) {
        state.ws.terminate();
        return;
      }
      if (state.flushPaused && !this.socketBackedUp(state)) {
        state.flushPaused = false;
        this.scheduleFlush(state);
      }
    });
  }

  private flush(state: SocketState): void {
    // While the flag is still set, so these go out in this pass with no extra one.
    this.queueInputResults(state);
    state.flushScheduled = false;
    if (state.ws.readyState !== WebSocket.OPEN) return;
    let budget = 64 * 1024;
    // Control frames ignore the watermark: a keystroke's result or a desync notice
    // must not wait behind another terminal's output. Their own hard limit is in
    // `queueControl`.
    while (state.controlQueue.length > 0 && budget > 0) {
      const frame = state.controlQueue.shift()!;
      state.queuedBytes -= frame.bytes;
      budget -= frame.bytes;
      this.send(state, frame);
    }
    const channels = [...state.channels.values()];
    if (channels.length > 0 && !this.socketBackedUp(state)) {
      for (let offset = 0; offset < channels.length && budget > 0; offset += 1) {
        const index = (state.roundRobinCursor + offset) % channels.length;
        const channel = channels[index]!;
        let channelBudget = 16 * 1024;
        while (
          channel.queue.length > 0 &&
          channelBudget > 0 &&
          budget > 0 &&
          !this.socketBackedUp(state)
        ) {
          const frame = channel.queue.shift()!;
          channel.queuedBytes -= frame.bytes;
          state.queuedBytes -= frame.bytes;
          channelBudget -= frame.bytes;
          budget -= frame.bytes;
          this.send(state, frame);
        }
      }
      state.roundRobinCursor = (state.roundRobinCursor + 1) % channels.length;
    }
    const channelBacklog = channels.some((channel) => channel.queue.length > 0);
    state.flushPaused = channelBacklog && this.socketBackedUp(state);
    if (state.controlQueue.length > 0 || (channelBacklog && !state.flushPaused)) {
      this.scheduleFlush(state);
    }
  }

  private channel(state: SocketState, channelId: number): Channel | null {
    const channel = state.channels.get(channelId);
    if (channel) {
      state.invalidChannelFrames = 0;
      return channel;
    }
    state.invalidChannelFrames += 1;
    this.sendControl(state, {
      type: "error",
      code: "unknown-channel",
      message: "Unknown terminal channel",
      channelId,
    });
    if (state.invalidChannelFrames >= 3)
      this.closeSocket(
        state,
        TERMINAL_WEBSOCKET_CLOSE.policyViolation,
        "Repeated unknown terminal channel",
      );
    return null;
  }

  private unsubscribe(state: SocketState, channelId: number): void {
    const channel = this.channel(state, channelId);
    if (!channel) return;
    this.retireChannel(state, channel);
    this.sendControl(state, { type: "unsubscribed", channelId });
  }

  private retireChannel(state: SocketState, channel: Channel): void {
    if (state.channels.get(channel.id) !== channel) return;
    state.channels.delete(channel.id);
    state.sessions.delete(channel.sessionId);
    this.channelCount = Math.max(0, this.channelCount - 1);
    this.options.metrics?.recordTerminalWebSocketChannelClosed();
    for (const queued of channel.queue) state.queuedBytes -= queued.bytes;
    channel.queue = [];
    channel.queuedBytes = 0;
    channel.bufferedLive = [];
    channel.bufferedLiveBytes = 0;
    channel.pendingDesync = null;
  }

  private enqueueOperation(options: {
    state: SocketState;
    channelId: number;
    sessionId: string;
    operationId: number;
    operation: "input" | "resize";
    bytes: number;
    invoke: () => Promise<unknown> | unknown;
  }): void {
    // The ordering tail is gateway-owned rather than socket-owned. A reconnect
    // can therefore create a new channel while an accepted write from the old
    // socket is still completing without allowing the new write to overtake it.
    const existing = this.sessionOperations.get(options.sessionId);
    const sequence = existing ?? { tail: Promise.resolve(), count: 0, bytes: 0 };
    const saturated =
      (!existing &&
        this.sessionOperations.size >= TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_SESSIONS) ||
      sequence.count >= TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION ||
      sequence.bytes + options.bytes > TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION ||
      this.pendingOperationCount >= TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS ||
      this.pendingOperationBytes + options.bytes > TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES;
    if (saturated) {
      this.operationResult(
        options.state,
        options.channelId,
        options.operationId,
        options.operation,
        false,
        "Terminal operation queue is full",
      );
      return;
    }
    sequence.count += 1;
    sequence.bytes += options.bytes;
    this.pendingOperationCount += 1;
    this.pendingOperationBytes += options.bytes;
    options.state.pendingOperations += 1;
    this.operationSockets.add(options.state);
    const previous = sequence.tail;
    const next = previous
      .then(() => {
        if (!options.state.authenticated) throw new Error("Terminal credential revoked");
        return options.invoke();
      })
      .then(
        (result) => {
          const refusal = operationRefusal(result);
          this.operationResult(
            options.state,
            options.channelId,
            options.operationId,
            options.operation,
            !refusal,
            refusal ?? undefined,
          );
        },
        () => {
          log.warn("operation-failed");
          this.operationResult(
            options.state,
            options.channelId,
            options.operationId,
            options.operation,
            false,
            "Terminal operation failed",
          );
        },
      )
      .then(() => undefined);
    sequence.tail = next;
    this.sessionOperations.set(options.sessionId, sequence);
    void next.finally(() => {
      sequence.count -= 1;
      sequence.bytes -= options.bytes;
      this.pendingOperationCount -= 1;
      this.pendingOperationBytes -= options.bytes;
      options.state.pendingOperations -= 1;
      if (options.state.pendingOperations === 0) {
        this.operationSockets.delete(options.state);
        if (!this.sockets.has(options.state)) {
          this.releaseCredentialWatch(options.state);
          this.releaseSizeOwnership(options.state);
        }
      }
      if (this.sessionOperations.get(options.sessionId) === sequence && sequence.count === 0) {
        this.sessionOperations.delete(options.sessionId);
      }
    });
  }

  private operationResult(
    state: SocketState,
    channelId: number,
    operationId: number,
    operation: "input" | "resize",
    ok: boolean,
    message?: string,
  ): void {
    if (ok && operation === "input") {
      if (state.ws.readyState !== WebSocket.OPEN) return;
      // Input that succeeded is answered by the cumulative `input-results`
      // frame of the next flush, which this schedules with no wait of its own.
      state.pendingInputResults.set(channelId, operationId);
      this.scheduleFlush(state);
      return;
    }
    this.sendControl(
      state,
      ok
        ? {
            type: "operation-result",
            channelId,
            operationId,
            operation,
            ok: true,
          }
        : {
            type: "operation-result",
            channelId,
            operationId,
            operation,
            ok: false,
            message: message ?? "Terminal operation failed",
          },
    );
  }

  private allocateChannelId(state: SocketState): number | null {
    for (let attempts = 0; attempts < 0xffff; attempts += 1) {
      const candidate = state.nextChannelId;
      state.nextChannelId = candidate === 0xffff ? 1 : candidate + 1;
      if (!state.channels.has(candidate)) return candidate;
    }
    return null;
  }

  private fatal(
    state: SocketState,
    code: "authentication-required" | "unsupported-version" | "malformed-frame" | "frame-too-large",
    message: string,
    closeCode: number,
  ): void {
    if (state.ws.readyState !== WebSocket.OPEN) return;
    try {
      const data = JSON.stringify({
        type: "error",
        code,
        message,
        fatal: true,
      } satisfies TerminalWebSocketServerControlFrame);
      const bytes = Buffer.byteLength(data);
      this.options.metrics?.recordTerminalWebSocketSent(bytes);
      this.options.metrics?.recordTerminalWebSocketFramedBytes(
        0,
        webSocketFrameBytes(bytes, false),
      );
      state.ws.send(data);
      this.closeSocket(state, closeCode, message);
    } catch {
      state.ws.terminate();
    }
  }

  private closeSocket(state: SocketState, code: number, reason: string): void {
    if (state.ws.readyState === WebSocket.OPEN) {
      state.ws.close(code, reason.slice(0, 123));
      // A non-reading peer cannot complete the close handshake. Bound that
      // case too: the socket gets a brief chance to receive the close reason,
      // then the transport is forcibly released.
      if (!state.closeTimer) {
        state.closeTimer = setTimeout(() => {
          state.closeTimer = null;
          if (state.ws.readyState !== WebSocket.CLOSED) state.ws.terminate();
        }, 250);
        state.closeTimer.unref?.();
      }
    } else if (state.ws.readyState !== WebSocket.CLOSED) state.ws.terminate();
  }

  private dispose(state: SocketState): void {
    // A queue outlives its socket and is still refused if the credential that
    // admitted it lapses, so the watch is released when the last operation settles.
    // Each socket kept this way holds an operation, so the operation bounds bound it.
    if (state.pendingOperations === 0) this.releaseCredentialWatch(state);
    this.sockets.delete(state);
    state.releaseCompression();
    // After the queue, like the credential watch: a resize still queued would
    // otherwise renew the lease this release shortens.
    if (state.pendingOperations === 0) this.releaseSizeOwnership(state);
    if (state.authTimer) clearTimeout(state.authTimer);
    if (state.closeTimer) clearTimeout(state.closeTimer);
    state.authTimer = null;
    state.closeTimer = null;
    const channelCount = state.channels.size;
    state.channels.clear();
    state.sessions.clear();
    state.controlQueue = [];
    state.pendingInputResults.clear();
    state.queuedBytes = 0;
    this.channelCount = Math.max(0, this.channelCount - channelCount);
    for (let index = 0; index < channelCount; index += 1) {
      this.options.metrics?.recordTerminalWebSocketChannelClosed();
    }
    this.options.metrics?.recordTerminalWebSocketClosed();
  }

  /**
   * A dropped connection keeps what its client owned only for the backend's
   * disconnect grace period, so another client's next resize can take a
   * terminal over once this one is really gone. A client id that another
   * live socket still uses (a reconnect that overtook this close) keeps it.
   */
  private releaseSizeOwnership(state: SocketState): void {
    const clientIds = Array.from(state.sizeClientIds);
    state.sizeClientIds.clear();
    for (const clientId of clientIds) {
      let stillConnected = false;
      for (const other of this.sockets) {
        if (other.sizeClientIds.has(clientId)) stillConnected = true;
      }
      if (stillConnected) continue;
      void Promise.resolve()
        .then(() =>
          this.options.backend.invoke("release_terminal_size", { clientId, disconnected: true }),
        )
        .catch((error: unknown) =>
          log.debug("size-release-failed", () => ({
            error: formatLogError(error, { stack: false }),
          })),
        );
    }
  }

  private releaseCredentialWatch(state: SocketState): void {
    state.unsubscribeRevocation?.();
    state.unsubscribeRevocation = null;
    if (state.credentialExpiryTimer) clearTimeout(state.credentialExpiryTimer);
    state.credentialExpiryTimer = null;
  }

  /** Permanent: `onMessage` drops every frame once the close starts, so nothing can re-authenticate. */
  private credentialLapsed(state: SocketState): void {
    // Authentication reads can synchronously publish revocation before their
    // caller also reports the lapse. Preserve the first graceful close.
    if (!state.authenticated) return;
    state.authenticated = false;
    this.releaseCredentialWatch(state);
    // Does nothing to a socket that has already closed and left its queue behind.
    this.closeSocket(
      state,
      TERMINAL_WEBSOCKET_CLOSE.authenticationRequired,
      "Authentication expired",
    );
  }

  private scheduleCredentialExpiry(
    state: SocketState,
    request: IncomingMessage,
    suppliedToken?: string,
  ): void {
    this.releaseCredentialWatch(state);
    state.unsubscribeRevocation =
      this.options.onCredentialRevoked?.(request, suppliedToken, () =>
        this.credentialLapsed(state),
      ) ?? null;
    // Reading a grant's deadline can find it expired and remove it, which runs the
    // subscription above before this returns.
    const expiresAt = this.options.credentialExpiresAt?.(request, suppliedToken) ?? null;
    if (expiresAt === null || !state.authenticated) return;
    state.credentialExpiryTimer = setTimeout(
      () => {
        state.credentialExpiryTimer = null;
        if (!this.options.tokenMatches(request, suppliedToken)) {
          this.credentialLapsed(state);
          return;
        }
        // Still valid at its deadline (renewed or refreshed): keep watching, whether
        // or not the socket is still open.
        this.scheduleCredentialExpiry(state, request, suppliedToken);
      },
      Math.max(1, expiresAt - Date.now()),
    );
    state.credentialExpiryTimer.unref?.();
  }

  private rejectUpgrade(
    socket: Duplex,
    status: number,
    message: string,
    headers: Record<string, string> = {},
  ): void {
    this.options.metrics?.recordTerminalWebSocketRejected();
    const body = `${message}\n`;
    const headerLines = Object.entries(headers)
      .map(([key, value]) => `${key}: ${value}\r\n`)
      .join("");
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${headerLines}\r\n${body}`,
    );
  }
}
