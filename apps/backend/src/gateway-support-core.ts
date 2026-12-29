import type { CommandInvocation } from "./core/commands/index.js";
import { Base64FileReadSizeHistogram } from "./gateway-file-read-sizes.js";
import type { DatabaseStats } from "@orkestrator/protocol/backend-diagnostics";
import type { CommandAccess } from "@orkestrator/protocol/contract/command";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Transform } from "node:stream";
import { promisify } from "node:util";
import {
  brotliCompress,
  constants as zlibConstants,
  createBrotliDecompress,
  createGzip,
  createUnzip,
  gunzip,
  gzip,
  type Gzip,
} from "node:zlib";
import { RELAYED_NODE_EVENT, RELAYED_NODE_EVENT_PREFIX } from "@orkestrator/protocol/node-events";
import type { GatewayTokenSettings, WebClientStatus } from "@orkestrator/protocol/web-client";
import type {
  HostMaintenanceSnapshot,
  HostUpdaterReport,
} from "@orkestrator/protocol/host-maintenance";
import {
  GatewayTokenValidationError,
  getGatewayTokenValidationError,
  normalizeGatewayToken,
} from "@orkestrator/protocol/gateway-token";

export type BackendInvoker = {
  /**
   * Runs a command. `invocation` carries the invoke envelope's `domain`,
   * `version` and `critical` (plan item 1003), only when the body had them,
   * and always the call's `signal`, which aborts when the client goes away.
   */
  invoke(
    command: string,
    args: Record<string, unknown>,
    invocation?: CommandInvocation,
  ): Promise<unknown> | unknown;
  /**
   * Whether `command` is in the registry. Metric labels are gated on this so a
   * rejected, network-supplied name can never be retained — testing the error
   * message instead would leak any name rejected for some other reason first,
   * such as during shutdown.
   */
  hasCommand?(command: string): boolean;
  /**
   * The `access` a registered command's definition declares, `undefined` for
   * a command without one. A client grant and the relay run only `workspace`
   * commands (plan item 7012); a backend without this refuses every command
   * to them.
   */
  commandAccess?(command: string): CommandAccess | undefined;
  /**
   * Whether a registered command may run inside a batched invoke: its
   * definition is an eligible local read
   * (`isBatchableCommandDef`). A backend without this runs no batch entry.
   */
  commandBatchable?(command: string): boolean;
  /** The database figures `/metrics` reports; absent from a backend with no database. */
  databaseStats?(): DatabaseStats;
  /** Lets the backend's diagnostics read the same snapshot `/metrics` answers. */
  attachGatewayMetrics?(source: () => unknown): void;
  /**
   * The push event layer (`core/push/`). Absent from a backend without it: its
   * streams then advertise no push and clients keep polling.
   */
  readonly push?: import("./core/push/index.js").PushGatewayPort;
};

export type NetworkInterfaceMap = NodeJS.Dict<NetworkInterfaceInfo[]>;
export type ListenerKind = "control" | "browser";
export type GatewayRouteKey =
  | "login"
  | "agent-test-bootstrap"
  | "agent-test-session"
  | "session"
  | "logout"
  | "status"
  | "hello"
  | "gateway-settings"
  | "web-client-access"
  | "host-updater"
  | "invoke"
  | "events"
  | "metrics"
  | "client-metrics"
  | "proxy-loopback"
  | "media"
  | "media-relay"
  | "static";

export const GATEWAY_COMPRESSION_MODES = ["off", "body", "on"] as const;
export type GatewayCompressionMode = (typeof GATEWAY_COMPRESSION_MODES)[number];

export interface GatewayStartInfo {
  bindAddress: string;
  port: number;
  url: string;
  token: string;
  authFile: string;
  /** The loopback control listener, when one is serving (then also `url`). */
  controlUrl?: string;
  browserUrl?: string;
  browserError?: string;
  /** The loopback client gateway (`--loopback-client-port`), when serving. */
  loopbackClientUrl?: string;
  loopbackClientError?: string;
}

/**
 * The safe identity metadata the `/__orkestrator/hello` handshake reports.
 * Never paths, the auth file, the token or the process ID.
 */
export interface BackendHelloIdentity {
  installationId: string;
  generation: string;
  appVersion: string;
  /** Absent or `null` when this build has no commit to report. */
  buildCommit?: string | null;
  profile: import("@orkestrator/protocol/backend-profile").BackendProfile;
  /** Command-node role; absent from embedded gateways without command nodes. */
  nodeMode?: "standalone" | "command" | "leaf";
  /**
   * The contract domain ranges the command registry accepts
   * (`CommandRegistry.helloDomains`). Absent means none are defined, which the
   * hello still advertises as an empty `domains` object.
   */
  domains?: Readonly<Record<string, { readonly min: number; readonly max: number }>>;
}

/** Command-node hooks: attached controllers' portal origins and their last contact. */
export interface GatewayNodeHooks {
  pairShellController?(publicKey: unknown): void;
  isPortalOriginAllowed(origin: string): boolean;
  noteControllerContact(controllerId: string): void;
  /**
   * Whether this command node is attached here, as `list_controllers` would
   * answer; the hello reports it to a caller that names itself.
   */
  controllerAttached?(controllerId: string): boolean;
  /**
   * Portable worker only. With `controllerId`, a token is recorded as that
   * command node's and a removal clears only a login it transferred
   * (resolving false when it left another's). Without, a removal is
   * unconditional (a fresh pairing).
   */
  applyWorkerGitHub?(
    token: string | null,
    containers: boolean,
    controllerId?: string,
  ): Promise<boolean>;
  /** A command node's transferred login is present on this worker. Never the token. */
  workerGitHubPresent?(): Promise<boolean>;
  /** Expiry (ms) of a live client grant this token proves, else `null`. */
  authenticateGrant?(token: string): number | null;
  /**
   * Calls `listener` once when the client grant this token proves is removed and
   * returns the unsubscribe; `null` when the token proves no grant held here.
   */
  onGrantRevoked?(token: string, listener: () => void): (() => void) | null;
  /** The data route of file transfers between machines; false when not its address. */
  serveTransfer?(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  /** Media capabilities minted on this node and aliases issued for leaves. */
  mediaServer?():
    | Pick<import("./core/transcript-artifacts/index.js").ArtifactContentServer, "serveMedia">
    | undefined;
  mediaRelay?(
    key: string,
  ): { nodeId: import("@orkestrator/protocol/federation").BackendId; capability: string } | null;
  /** Where `/__orkestrator/nodes/<id>/…` relays to; `null` while that node is not connected. */
  relayTarget?(nodeId: import("@orkestrator/protocol/federation").BackendId): {
    baseUrl: string;
    headers: Record<string, string>;
  } | null;
  /**
   * Whether `workspaceId` is a workspace open on this command node for
   * `nodeId` (`open_node_workspace`): the multiplexed relay stream carries
   * only nodes the client holds a workspace grant for (plan item 5005).
   */
  relayWorkspaceOpen?(
    workspaceId: string,
    nodeId: import("@orkestrator/protocol/federation").BackendId,
  ): boolean;
}

export interface OrkestratorGatewayOptions {
  desktopAuthority?: import("@orkestrator/protocol/node/bridge-authority").BridgeAuthority;
  backend: BackendInvoker;
  dataDir: string;
  /**
   * A portable worker's private runtime directory (its boot credential and
   * pending pairing code). Defaults to the supervisor's tmpfs; tests pass a
   * temporary directory.
   */
  portableRuntimeDir?: string;
  /** Where a portable worker notes on its volume that its token was redeemed. */
  portableStateDir?: string;
  rendererRoot: string;
  rendererDevServerUrl?: string;
  bindAddress?: string;
  fallbackBindAddress?: string;
  port?: number;
  /** Fail on an occupied requested browser port instead of attaching nearby. */
  strictPort?: boolean;
  /** Enables the loopback-only, single-use browser bootstrap used by agent tests. */
  agentTestMode?: boolean;
  /**
   * Development profile name, shown on the agent-test login page so an agent
   * that lands there can mint its own link instead of hunting for the token.
   */
  agentTestProfile?: string;
  controlBindAddress?: string;
  controlPort?: number;
  /**
   * Starts an additional loopback-only (127.0.0.1) client listener on this
   * port (0 = ephemeral): ordinary authenticated client routes, never the
   * control-only ones. It is the target an SSH forward may tunnel to.
   */
  loopbackClientPort?: number;
  /**
   * Identity for the authenticated hello handshake. Without it the gateway
   * fronts no backend identity and `/__orkestrator/hello` answers 404.
   */
  backendHello?: () => Promise<BackendHelloIdentity>;
  nodeHooks?: GatewayNodeHooks;
  /** Test seam: timings and bounds of the multiplexed relay stream (plan item 5005). */
  nodeEventMultiplexer?: Partial<
    Omit<
      import("./core/nodes/index.js").NodeEventMultiplexerOptions,
      "relayTarget" | "workspaceOpen"
    >
  >;
  env?: NodeJS.ProcessEnv;
  interfaces?: NetworkInterfaceMap;
  allowNonTailscaleBind?: boolean;
  allowedOrigins?: string[];
  compression?: GatewayCompressionMode;
  /**
   * Generate the web client's `.br`/`.gz` siblings into the data directory on
   * first remote use when the renderer root ships none
   * (`gateway-precompressed-cache.ts`). The backend turns it on; off by
   * default so a test gateway compresses on the fly as before.
   */
  precompressedSiblings?: boolean;
  keepaliveMs?: number;
  /** Optional traffic clock/scheduler, for deterministic burst attribution tests. */
  trafficSummary?: Pick<
    import("./gateway-traffic-summary.js").GatewayTrafficSummaryOptions,
    "now" | "schedule"
  >;
  proxyBodyIdleTimeoutMs?: number;
  /** Backend preview services; enables the desktop preview tunnel. */
  previews?: import("./core/previews/index.js").PreviewRuntime;
  eventReplay?: {
    frameCapacity?: number;
    maxBytes?: number;
    idleRetentionMs?: number;
    handshakeFrameCapacity?: number;
    handshakeMaxBytes?: number;
  };
  relayedEventReplay?: {
    frameCapacity?: number;
    maxBytes?: number;
    idleRetentionMs?: number;
  };
  /** Optional admission overrides, primarily for constrained deployments and boundary tests. */
  terminalWebSocket?: {
    maxSockets?: number;
    maxChannelsPerSocket?: number;
    maxChannels?: number;
    maxCompressedSockets?: number;
  };
  webClientControl?: {
    getStatus(): WebClientStatus;
    setEnabled(enabled: boolean): Promise<WebClientStatus>;
    resetServe(): Promise<WebClientStatus>;
  };
  /**
   * The host updater's side channel: the desktop app reads update jobs and
   * reports their progress here. Served only on the loopback control
   * listener, so no remote client can impersonate the executor.
   */
  hostUpdaterControl?: {
    /** Includes the restart impact the executor's `when-idle` waits on. */
    snapshot(): Promise<HostMaintenanceSnapshot>;
    report(report: HostUpdaterReport): HostMaintenanceSnapshot;
  };
}

/** The name issued over plain HTTP, where a `__Host-` cookie cannot be set. */
export const AUTH_COOKIE = "orkestrator_gateway_auth";
/** The name issued over HTTPS, and the only one read there (see `gateway-sessions.ts`). */
export const SECURE_AUTH_COOKIE = "__Host-orkestrator_gateway_auth";
export const GATEWAY_AUTH_COOKIE_NAMES: readonly string[] = [AUTH_COOKIE, SECURE_AUTH_COOKIE];
export const API_PREFIX = "/__orkestrator";
/**
 * Lifetime of a minted bootstrap code. It is generous enough that a slow agent
 * can mint a link, decide what to do, and open it, and short enough that a code
 * captured from a tool transcript is dead before anyone could reuse it. The
 * code is single-use regardless, so this only bounds the unused window.
 */
export const AGENT_TEST_BOOTSTRAP_TTL_MS = 120_000;
/**
 * Idle timeout for an exchanged agent-test browser session. Explicit keyboard
 * or pointer activity renews it; background API polling does not.
 */
export const AGENT_TEST_SESSION_IDLE_TTL_MS = 30 * 60_000;
/** Hard ceiling on a session regardless of activity. */
export const AGENT_TEST_SESSION_MAX_LIFETIME_MS = 12 * 60 * 60_000;
/**
 * Idle timeout for a browser signed in with the login form. Explicit keyboard
 * or pointer activity renews it; background API polling does not.
 */
export const GATEWAY_SESSION_IDLE_TTL_MS = 12 * 60 * 60_000;
/** Hard ceiling on a login-form session regardless of activity. */
export const GATEWAY_SESSION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60_000;
export const MAX_AGENT_TEST_BOOTSTRAPS = 16;
/** Browser sessions held at once (every login and agent-test link mints one). */
export const MAX_BROWSER_SESSIONS = 64;
export { DEFAULT_GATEWAY_PORT } from "./fixed-ports.js";
export const GATEWAY_PORT_FALLBACK_ATTEMPTS = 20;
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
/**
 * Command bodies carry durable snapshots — prompt queues, build pipelines and
 * agent handoffs — whose storage limit is 32 MB each. Every renderer command
 * travels this route, in local desktop mode too, so a cap below the storage
 * limit would make those limits unreachable and turn a legitimately large save
 * into an opaque transport failure. `readRequestBody` discards bytes past the
 * cap rather than buffering them, so a larger ceiling costs nothing until a
 * request actually approaches it.
 */
export const MAX_INVOKE_BODY_BYTES = 48 * 1024 * 1024;
/**
 * Tighter per-command caps, checked after the body is read and before the
 * command runs. The command name travels inside the JSON body, so the shared
 * cap above still bounds what is buffered; this only stops an oversized
 * request from reaching a command whose own contract is far smaller. The
 * slack covers the `{command, args}` envelope around the mutation.
 */
export const INVOKE_COMMAND_BODY_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  validate_mcp_mutation: 256 * 1024 + 4 * 1024,
  mutate_mcp_definition: 256 * 1024 + 4 * 1024,
  // One staged artifact asset: 10 MiB decoded, base64-encoded, plus envelope.
  transcript_artifact_stage_asset: Math.ceil((10 * 1024 * 1024) / 3) * 4 + 16 * 1024,
});
export const KEEPALIVE_MS = 25_000;
export const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const REVALIDATED_DOCUMENT_CACHE_CONTROL = "no-cache";
export const STATIC_FALLBACK_BROTLI_QUALITY = 4;
export const STATIC_FALLBACK_GZIP_LEVEL = 6;
export const DYNAMIC_BROTLI_QUALITY = 4;
export const DYNAMIC_GZIP_LEVEL = 6;
export const COMPRESSION_MIN_BYTES = 1024;
export const MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES = 48 * 1024 * 1024;
export const MAX_DYNAMIC_COMPRESSION_OUTPUT_OVERHEAD_BYTES = 64 * 1024;
export const MAX_CONCURRENT_DYNAMIC_COMPRESSIONS = 8;
/**
 * Streaming compressors live for the lifetime of an SSE request, unlike the
 * short body-compression jobs above. Bound them separately so a collection of
 * idle browser tabs cannot retain an unlimited number of zlib contexts.
 *
 * Each one uses an 8 KiB window, memory level 7 and 16 KiB output chunks
 * (`createStreamingGzip`): about 244 KiB resident per compressor on Bun 1.4,
 * against about 384 KiB at zlib's defaults with 64 KiB chunks
 * (`apps/backend/scripts/streaming-compressor-memory.ts`, network-bytes ticket
 * 3003). Twelve of them hold no more memory than the eight the pool allowed
 * before, so quiet streams fill it later, at a ratio about 1 % lower on build
 * output and 4 % lower on agent events.
 */
export const MAX_CONCURRENT_STREAMING_COMPRESSIONS = 12;
export const STREAMING_GZIP_WINDOW_BITS = 13;
export const STREAMING_GZIP_MEM_LEVEL = 7;
/**
 * zlib's own state for the pool at its ceiling (window, hash tables and one
 * output chunk per compressor), which must stay within what the previous pool
 * of eight held at zlib's defaults: 8 x (256 KiB + 64 KiB).
 */
export const STREAMING_COMPRESSION_STATE_BUDGET_BYTES = 8 * (256 + 64) * 1024;
export function streamingCompressorStateBytes(): number {
  return (
    (1 << (STREAMING_GZIP_WINDOW_BITS + 2)) +
    (1 << (STREAMING_GZIP_MEM_LEVEL + 9)) +
    SSE_COMPRESSION_CHUNK_BYTES
  );
}
export const MAX_DYNAMIC_PROXY_BUFFERED_SOURCE_BYTES = 64 * 1024 * 1024;
/**
 * Idle ceiling for a proxied body that already holds a compression-buffer
 * reservation. Nothing else in the gateway times a proxy out, so an upstream
 * that sends headers and then stalls would hold one of the shared slots until
 * the downstream client gave up. The timer is reset by every chunk, so it only
 * fires on genuine silence.
 */
export const BUFFERED_PROXY_BODY_IDLE_TIMEOUT_MS = 30_000;
export const SSE_COMPRESSION_CHUNK_BYTES = 16 * 1024;
/**
 * A sync-flushed gzip stream for one long-lived response, in the pool's memory
 * shape. `finishFlush` is for a direct event stream that never ends cleanly;
 * a proxied or relayed stream leaves it unset so a clean end writes the gzip
 * trailer a strict decoder needs.
 */
export function createStreamingGzip(options: { syncFinishFlush?: boolean } = {}): Gzip {
  return createGzip({
    level: DYNAMIC_GZIP_LEVEL,
    windowBits: STREAMING_GZIP_WINDOW_BITS,
    memLevel: STREAMING_GZIP_MEM_LEVEL,
    flush: zlibConstants.Z_SYNC_FLUSH,
    ...(options.syncFinishFlush ? { finishFlush: zlibConstants.Z_SYNC_FLUSH } : {}),
    chunkSize: SSE_COMPRESSION_CHUNK_BYTES,
  });
}
export const MAX_STATIC_FALLBACK_SOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_STATIC_FALLBACK_OUTPUT_BYTES = MAX_STATIC_FALLBACK_SOURCE_BYTES + 64 * 1024;
export const MAX_CONCURRENT_STATIC_FALLBACK_COMPRESSIONS = 4;
/**
 * Events whose payload is a raw byte stream rather than authoritative state.
 *
 * These are the only frames the gateway is allowed to drop under backpressure:
 * a terminal is a view of a stream the backend also keeps in
 * `get_terminal_output_buffer`, so a client that misses frames can resynchronize
 * from that snapshot. Every other event carries state the renderer cannot
 * reconstruct from a buffer and must never be dropped silently.
 */
export const DROPPABLE_EVENT_PREFIX = "terminal-output-";
/**
 * Above this many buffered bytes a client is too far behind to keep receiving
 * terminal output. Node buffers everything `write()` cannot flush, so without
 * this a laptop terminal flooding output would grow backend heap for as long as
 * a slow remote browser stayed connected.
 *
 * Push frames wait sooner, at about a second of the client's own drain rate
 * (`gateway-drain-rate.ts`), and never later than this. Terminal output keeps
 * this one limit: a desync reloads the whole terminal, up to 500 Ki characters, so
 * dropping a backlog smaller than that would cost a slow client more than
 * sending it (docs/architecture/remote-gateway.md, "Slow clients").
 */
export const SSE_CLIENT_SOFT_BUFFER_BYTES = 1024 * 1024;
/**
 * Above this a client is hopeless even for authoritative events. The connection
 * is destroyed rather than dropping them: on reconnect the client resumes from
 * its cursor and is either replayed what it missed or told to reconcile, which
 * is correct, whereas a silently skipped state event is not. Clients bound one
 * frame by the same amount (`MAX_GATEWAY_EVENT_FRAME_BYTES`).
 */
export const SSE_CLIENT_HARD_BUFFER_BYTES = 8 * 1024 * 1024;
/** Bounds events that arrive after subscription but before replay has drained. */
export const DEFAULT_GATEWAY_REPLAY_HANDSHAKE_FRAME_CAPACITY = 2_048;
export const DEFAULT_GATEWAY_REPLAY_HANDSHAKE_MAX_BYTES = 8 * 1024 * 1024;
// Shared with every client transport, which owns the other half of the contract.
export {
  GATEWAY_CONNECTED_EVENT,
  GATEWAY_CURSOR_EVENT,
  GATEWAY_RECONCILE_REQUIRED_EVENT,
} from "@orkestrator/protocol/gateway-event-stream";
export const CORS_ALLOWED_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
export const CORS_ALLOWED_HEADERS =
  "Authorization, Content-Type, Content-Encoding, X-Orkestrator-Codex-Token, X-Orkestrator-Claude-Token, X-Orkestrator-OpenCode-Token, X-Orkestrator-Acp-Token";
export const GATEWAY_METRIC_MAP_LIMIT = 128;
export const GATEWAY_METRIC_LABEL_BYTES = 96;
export const GATEWAY_METRIC_TOTAL_LABEL_BYTES = 8 * 1024;
/**
 * Command labels are an allowlist, not free text: anything the backend registry
 * rejects is recorded as `__unknown__`, so the only labels that can ever reach
 * this map are registered command names. The budget therefore has to clear the
 * whole registry — a limit below it silently folds legitimate commands into
 * `__overflow__` in invocation order, which makes the per-command byte and
 * timing breakdown both incomplete and different on every run.
 * `apps/backend/tests/gateway-support-extra.test.ts` pins these against the real registry.
 */
export const GATEWAY_COMMAND_METRIC_MAP_LIMIT = 1536;
export const GATEWAY_COMMAND_METRIC_TOTAL_LABEL_BYTES = 32 * 1024;
export const GATEWAY_METRIC_SAMPLE_LIMIT = 32;
export const MAX_CLIENT_METRICS_BODY_BYTES = 64 * 1024;
export const METRIC_OVERFLOW_KEY = "__overflow__";
export const METRIC_INVALID_KEY = "__invalid__";
export const METRIC_UNKNOWN_COMMAND_KEY = "__unknown__";
/**
 * Keepalive writes are not an event, but a client dropped while flushing one
 * still needs attributing somewhere. A reserved label keeps that out of the
 * bucket for a real event that happens to be named `events`.
 */
export const METRIC_KEEPALIVE_KEY = "__keepalive__";
export const METRIC_RESERVED_KEYS: readonly string[] = [
  METRIC_OVERFLOW_KEY,
  METRIC_INVALID_KEY,
  METRIC_UNKNOWN_COMMAND_KEY,
  METRIC_KEEPALIVE_KEY,
];

export class InvalidRequestBodyError extends Error {}
export class RequestBodyTooLargeError extends Error {}
/** A request body in a `content-encoding` the gateway does not decode (415). */
export class UnsupportedRequestEncodingError extends Error {}

export type StaticCompressionEncoding = "gzip" | "br";
export type StaticContentEncoding = "identity" | StaticCompressionEncoding;
export type CompressionEncoding = StaticCompressionEncoding;
export type ContentEncoding = StaticContentEncoding;
/**
 * Why the on-the-fly fallback did or did not produce a coded representation.
 *
 * `not-beneficial` means identity genuinely is the best representation of this
 * asset for this client. `declined` means the server refused to spend the
 * CPU/memory — the source is over the cap, the compression pool is saturated,
 * or a codec failed. The distinction matters only when the client refused
 * identity: `not-beneficial` is a real 406, `declined` is a transient
 * server-side limit that must not be reported as one.
 */
export type StaticCompressionOutcome =
  | { status: "compressed"; encoding: StaticCompressionEncoding; buffer: Buffer }
  | { status: "not-beneficial" }
  | { status: "declined" };

export type GatewayRouteMetrics = {
  requests: number;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  statusCodes: Record<string, number>;
  encodings: Record<string, number>;
};

export type GatewayCommandMetrics = {
  count: number;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  failures: number;
};

export type GatewayEventMetrics = {
  frames: number;
  /** Serialized SSE bytes before any content coding is applied. */
  serializedBytes: number;
  /** @deprecated Compatibility alias for `serializedBytes`. */
  wireBytes: number;
  droppedFrames: number;
  droppedClients: number;
};

export type GatewayStreamMetrics = {
  open: number;
  connecting: number;
  opened: number;
  closed: number;
  dropped: number;
  stalled: number;
  softDesyncs: number;
  keepalives: number;
  /** Direct event-stream bytes before content coding. */
  sourceBytes: number;
  /** Direct event-stream body bytes after content coding. */
  encodedBodyBytes: number;
};

/**
 * Handshake outcomes, so replay hit and reconciliation rates are observable.
 * Without these a ring that evicts every gap looks identical to one that never
 * has to, and the only symptom is clients quietly refetching everything.
 */
export type GatewayReplayMetrics = {
  fresh: number;
  caughtUp: number;
  replayed: number;
  replayedFrames: number;
  reconciled: number;
  reasons: Record<GatewayReconcileReason, number>;
};

/**
 * What a streaming compressor slot was asked for: a direct main event stream,
 * a direct terminal-only stream, a proxied event stream, a relayed leaf stream
 * (one leaf's event stream or the multiplexed node stream), or a proxied or
 * relayed body that declared no length.
 */
export const STREAMING_COMPRESSION_KINDS = [
  "events",
  "terminal",
  "proxied",
  "relayed",
  "unsized-body",
] as const;
export type StreamingCompressionKind = (typeof STREAMING_COMPRESSION_KINDS)[number];

export type GatewayCompressionMetrics = {
  configuredMode: GatewayCompressionMode;
  streamingActive: number;
  streamingPeakActive: number;
  streamingStarted: number;
  streamingDeclined: number;
  /**
   * Starts and refusals per kind, so a terminal or relayed stream that ran
   * uncompressed for lack of a slot is visible on its own. Counts only.
   */
  streamingByKind: Record<StreamingCompressionKind, { started: number; declined: number }>;
  streamingFailures: number;
  streamingSourceBytes: number;
  streamingEncodedBytes: number;
  /** Invoke bodies that arrived gzip-coded, their bytes on the wire and decoded. */
  codedRequestBodies: number;
  codedRequestWireBytes: number;
  codedRequestDecodedBytes: number;
};

export type GatewayTerminalWebSocketMetrics = {
  open: number;
  opened: number;
  closed: number;
  rejected: number;
  channelsOpen: number;
  channelsOpened: number;
  channelsClosed: number;
  receivedFrames: number;
  receivedPayloadBytes: number;
  sentFrames: number;
  sentPayloadBytes: number;
  outputFrames: number;
  outputPayloadBytes: number;
  acknowledgementFrames: number;
  acknowledgementPayloadBytes: number;
  desyncs: number;
  peakQueuedBytes: number;
  /** Message and frame-header bytes, before any compression. */
  framedReceivedBytes: number;
  framedSentBytes: number;
  /** Sockets that negotiated compression, and offers declined at the ceiling. */
  compressedOpen: number;
  compressedOpened: number;
  compressionDeclined: number;
};

export type GatewayClientBootReport = {
  recordedAt: string;
  platform: "desktop-browser" | "ios-wkwebview" | "ipad-wkwebview" | "iphone-wkwebview" | "unknown";
  navigationType: "navigate" | "reload" | "back_forward" | "prerender" | "unknown";
  httpVersion: string | null;
  nextHopProtocol: string | null;
  transferSize: number | null;
  encodedBodySize: number | null;
  decodedBodySize: number | null;
  resourceCount: number | null;
  resourceTransferSize: number | null;
  resourceEncodedBodySize: number | null;
  resourceDecodedBodySize: number | null;
  jsTransferSize: number | null;
  jsDecodedBodySize: number | null;
  cssTransferSize: number | null;
  cssDecodedBodySize: number | null;
  domContentLoadedMs: number | null;
  loadEventMs: number | null;
  firstPaintMs: number | null;
  firstContentfulPaintMs: number | null;
  eventStreamConnectedMs: number | null;
};

export type GatewayRouteSample = {
  recordedAt: string;
  route: GatewayRouteKey;
  listenerKind: ListenerKind;
  method: string;
  httpVersion: string;
  acceptEncoding: string | null;
  effectiveCompressionMode: GatewayCompressionMode;
  statusCode: number;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  contentEncoding: string | null;
  cacheControl: string | null;
  contentType: string | null;
};

export function isGatewayCompressionMode(value: string): value is GatewayCompressionMode {
  return GATEWAY_COMPRESSION_MODES.includes(value as GatewayCompressionMode);
}

export function parseGatewayCompressionMode(
  value: string | undefined,
  source = "gateway compression mode",
): GatewayCompressionMode | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (isGatewayCompressionMode(trimmed)) return trimmed;
  throw new Error(`Invalid ${source}: ${value}. Expected one of off, body, on.`);
}

export function resolveGatewayCompressionMode(
  explicit: GatewayCompressionMode | undefined,
  env: NodeJS.ProcessEnv = process.env,
): GatewayCompressionMode {
  return (
    explicit ??
    parseGatewayCompressionMode(
      env.ORKESTRATOR_GATEWAY_COMPRESSION,
      "ORKESTRATOR_GATEWAY_COMPRESSION",
    ) ??
    "on"
  );
}

export function compressionModeForListener(
  compression: GatewayCompressionMode,
  listenerKind: ListenerKind,
): GatewayCompressionMode {
  return listenerKind === "control" ? "off" : compression;
}

export function appendBoundedSample<T>(
  target: T[],
  sample: T,
  limit = GATEWAY_METRIC_SAMPLE_LIMIT,
): void {
  target.push(sample);
  if (target.length > limit) target.splice(0, target.length - limit);
}

/**
 * A `Map` whose key set is bounded by both entry count and total label bytes.
 *
 * The running byte total matters: recomputing it per miss made every emit for
 * an unseen label walk the whole key set, and `recordEvent` runs once per
 * connected client per frame.
 */
export class BoundedMetricMap<T> {
  private readonly map = new Map<string, T>();
  private labelBytes = 0;

  constructor(
    private readonly limit = GATEWAY_METRIC_MAP_LIMIT,
    private readonly totalLabelBytes = GATEWAY_METRIC_TOTAL_LABEL_BYTES,
  ) {}

  /**
   * Resolves the label this key will actually be recorded under.
   *
   * One slot and its bytes are reserved for overflow from the outset, so both
   * limits stay true after the first overflowing label instead of letting the
   * overflow bucket become an unaccounted (limit + 1)th entry.
   */
  resolveKey(key: string): string {
    if (this.map.has(key)) return key;
    const keyBytes = Buffer.byteLength(key);
    const overflowBytes = Buffer.byteLength(METRIC_OVERFLOW_KEY);
    if (
      this.map.size < this.limit - 1 &&
      keyBytes <= GATEWAY_METRIC_LABEL_BYTES &&
      this.labelBytes + keyBytes <= this.totalLabelBytes - overflowBytes
    ) {
      return key;
    }
    return METRIC_OVERFLOW_KEY;
  }

  get(key: string): T | undefined {
    return this.map.get(key);
  }

  set(key: string, value: T): void {
    if (!this.map.has(key)) this.labelBytes += Buffer.byteLength(key);
    this.map.set(key, value);
  }

  get size(): number {
    return this.map.size;
  }

  get usedLabelBytes(): number {
    return this.labelBytes;
  }

  entries(): IterableIterator<[string, T]> {
    return this.map.entries();
  }
}

export function normalizeMetricLabel(value: string): string {
  if (METRIC_RESERVED_KEYS.includes(value)) return value;
  const trimmed = value.trim();
  return Buffer.byteLength(trimmed) <= GATEWAY_METRIC_LABEL_BYTES &&
    /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(trimmed)
    ? trimmed
    : METRIC_INVALID_KEY;
}

/**
 * Truncates to a byte budget without emitting a replacement character.
 *
 * The cut is walked back to the start of the partial sequence rather than
 * decoding and stripping a trailing U+FFFD, because that cannot tell a decode
 * artifact from a U+FFFD the caller actually sent.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value);
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  // If the first dropped byte is a continuation byte (0b10xxxxxx) the cut fell
  // inside a sequence, so walk back to that sequence's lead byte and drop it
  // whole. A sequence split this way can never fit, so no refit check is
  // needed. At most 3 continuation bytes can precede a lead byte.
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

export function normalizeContentEncoding(
  value: string | null,
): "identity" | "gzip" | "br" | "deflate" | "other" {
  const encoding = value?.trim().toLowerCase() || "identity";
  if (
    encoding === "identity" ||
    encoding === "gzip" ||
    encoding === "br" ||
    encoding === "deflate"
  ) {
    return encoding;
  }
  return "other";
}

export function normalizeHttpMethod(value: string): string {
  const method = value.trim().toUpperCase();
  return method === "DELETE" ||
    method === "GET" ||
    method === "HEAD" ||
    method === "OPTIONS" ||
    method === "PATCH" ||
    method === "POST" ||
    method === "PUT"
    ? method
    : "OTHER";
}

export function normalizeHttpVersion(value: string): string {
  const version = value.trim();
  return version === "1.0" || version === "1.1" || version === "2.0" || version === "3.0"
    ? version
    : "other";
}

/**
 * `q=0` means "not acceptable" (RFC 9110 §12.5.3), so a token weighted that way
 * is a refusal and must not be recorded as support. This label exists to decide
 * whether compression can be turned on for a client, and counting a refusal as
 * support would err in exactly the direction that breaks one.
 */
export function normalizeAcceptEncoding(value: string | null): string | null {
  if (value === null) return null;
  const encodings = new Set<string>();
  for (const entry of value.toLowerCase().split(",")) {
    const [token, ...parameters] = entry.split(";");
    const encoding = token?.trim();
    if (!encoding) continue;
    const refused = parameters.some((parameter) => {
      const [name, weight] = parameter.split("=", 2);
      return name?.trim() === "q" && Number.parseFloat(weight ?? "") === 0;
    });
    if (refused) continue;
    if (
      encoding === "br" ||
      encoding === "gzip" ||
      encoding === "deflate" ||
      encoding === "identity"
    ) {
      encodings.add(encoding);
    } else {
      encodings.add("other");
    }
  }
  return encodings.size > 0 ? [...encodings].sort().join(",") : null;
}

export function normalizeCacheControl(value: string | null): string | null {
  if (value === null) return null;
  const allowed = new Set([
    "immutable",
    "max-age",
    "must-revalidate",
    "no-cache",
    "no-store",
    "no-transform",
    "private",
    "proxy-revalidate",
    "public",
    "s-maxage",
    "stale-if-error",
    "stale-while-revalidate",
  ]);
  const directives = new Set<string>();
  for (const entry of value.toLowerCase().split(",")) {
    const directive = entry.split("=", 1)[0]?.trim();
    if (directive && allowed.has(directive)) directives.add(directive);
    else if (directive) directives.add("other");
  }
  return directives.size > 0 ? [...directives].sort().join(",") : null;
}

export function normalizeContentType(value: string | null): string | null {
  if (value === null) return null;
  const mimeType = value.split(";", 1)[0]?.trim().toLowerCase();
  if (!mimeType) return null;
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("font/")) return "font";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  if (
    mimeType === "application/javascript" ||
    mimeType === "application/json" ||
    mimeType === "application/octet-stream" ||
    mimeType === "text/css" ||
    mimeType === "text/event-stream" ||
    mimeType === "text/html" ||
    mimeType === "text/javascript" ||
    mimeType === "text/plain"
  ) {
    return mimeType;
  }
  return "other";
}

export function normalizeNextHopProtocol(value: unknown): string | null {
  // `stringOrNull` yields null and the optional call then yields undefined, so
  // this must test falsiness rather than `=== null`: reporting an unavailable
  // protocol as "other" would make it indistinguishable from one we simply do
  // not recognise, which is the HTTP/2-vs-1.1 signal being measured. A
  // `WKWebView` with no navigation entry, and any cross-origin navigation
  // without `Timing-Allow-Origin`, both take this path.
  const protocol = stringOrNull(value, 24)?.toLowerCase();
  if (!protocol) return null;
  if (
    protocol === "h2" ||
    protocol === "h3" ||
    protocol === "http/1.0" ||
    protocol === "http/1.1" ||
    protocol === "http/2" ||
    protocol === "http/3" ||
    protocol === "quic"
  ) {
    return protocol;
  }
  return "other";
}

export function normalizeStatusMetricKey(statusCode: number): string {
  return Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
    ? String(statusCode)
    : "other";
}

export function numberOrNull(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? value
    : null;
}

export function stringOrNull(value: unknown, maxBytes = 64): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? truncateUtf8(trimmed, maxBytes) : null;
}

export function headerValueToString(value: number | string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "number") return String(value);
  return null;
}

export function parseContentLengthHeader(value: string | string[] | undefined): number {
  const candidate = Array.isArray(value) ? value[0] : value;
  const parsed = Number.parseInt(candidate ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function measureChunkBytes(
  chunk: string | Uint8Array | Buffer | undefined,
  encoding?: BufferEncoding | ((error?: Error | null) => void),
): number {
  if (chunk === undefined) return 0;
  if (typeof chunk === "string") {
    return Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : undefined);
  }
  return chunk.byteLength;
}

export function classifyGatewayRoute(pathname: string): GatewayRouteKey {
  if (pathname === `${API_PREFIX}/login`) return "login";
  // Renewing a session a browser already holds is not minting a credential, so
  // it gets its own bucket: conflating them would make routine per-tab activity
  // look like repeated bootstrap attempts.
  if (pathname === `${API_PREFIX}/agent-test/session`) return "agent-test-session";
  // Covers minting, the POST exchange, and the one-shot login link: all three
  // are the same bootstrap credential, and none may be served as static.
  if (pathname.startsWith(`${API_PREFIX}/agent-test/`)) return "agent-test-bootstrap";
  if (pathname === `${API_PREFIX}/session`) return "session";
  if (pathname === `${API_PREFIX}/logout`) return "logout";
  if (pathname === `${API_PREFIX}/status`) return "status";
  if (pathname === `${API_PREFIX}/hello`) return "hello";
  if (pathname === `${API_PREFIX}/gateway-settings`) return "gateway-settings";
  if (pathname === `${API_PREFIX}/web-client-access`) return "web-client-access";
  if (pathname === `${API_PREFIX}/host-updater`) return "host-updater";
  if (pathname === `${API_PREFIX}/invoke`) return "invoke";
  if (pathname === `${API_PREFIX}/events`) return "events";
  if (pathname === `${API_PREFIX}/metrics`) return "metrics";
  if (pathname === `${API_PREFIX}/client-metrics`) return "client-metrics";
  if (pathname.startsWith(`${API_PREFIX}/proxy/loopback/`)) return "proxy-loopback";
  // Video streams are large and long-lived: keep them out of the static
  // bucket. The capability in the path never becomes a label.
  if (pathname.startsWith(`${API_PREFIX}/media/`)) return "media";
  if (pathname.startsWith(`${API_PREFIX}/media-relay/`)) return "media-relay";
  return "static";
}

/**
 * Event names that embed an identifier have unbounded cardinality, so each one
 * would otherwise consume a label slot per terminal, container or environment
 * and push genuinely distinct event names into `__overflow__`. Collapse them to
 * a fixed category the way the terminal families already are.
 */
export const PER_ENTITY_EVENT_PREFIXES: readonly [prefix: string, label: string][] = [
  [`${DROPPABLE_EVENT_PREFIX}tmux:`, "terminal-output-tmux"],
  [DROPPABLE_EVENT_PREFIX, "terminal-output"],
  ["claude-state-", "claude-state"],
  [RELAYED_NODE_EVENT_PREFIX, RELAYED_NODE_EVENT],
];

export function normalizeGatewayEventMetricKey(event: string): string {
  for (const [prefix, label] of PER_ENTITY_EVENT_PREFIXES) {
    if (event.startsWith(prefix)) return label;
  }
  return normalizeMetricLabel(event);
}

export function sanitizeClientBootReport(
  input: Record<string, unknown>,
  httpVersion: string,
): GatewayClientBootReport {
  const platformValue = stringOrNull(input.platform, 32);
  const platform =
    platformValue === "desktop-browser" ||
    platformValue === "ios-wkwebview" ||
    platformValue === "ipad-wkwebview" ||
    platformValue === "iphone-wkwebview"
      ? platformValue
      : "unknown";
  const navigationTypeValue = stringOrNull(input.navigationType, 16);
  const navigationType =
    navigationTypeValue === "navigate" ||
    navigationTypeValue === "reload" ||
    navigationTypeValue === "back_forward" ||
    navigationTypeValue === "prerender"
      ? navigationTypeValue
      : "unknown";
  return {
    recordedAt: new Date().toISOString(),
    platform,
    navigationType,
    httpVersion: normalizeHttpVersion(httpVersion),
    nextHopProtocol: normalizeNextHopProtocol(input.nextHopProtocol),
    transferSize: numberOrNull(input.transferSize),
    encodedBodySize: numberOrNull(input.encodedBodySize),
    decodedBodySize: numberOrNull(input.decodedBodySize),
    resourceCount: numberOrNull(input.resourceCount, 100_000),
    resourceTransferSize: numberOrNull(input.resourceTransferSize),
    resourceEncodedBodySize: numberOrNull(input.resourceEncodedBodySize),
    resourceDecodedBodySize: numberOrNull(input.resourceDecodedBodySize),
    jsTransferSize: numberOrNull(input.jsTransferSize),
    jsDecodedBodySize: numberOrNull(input.jsDecodedBodySize),
    cssTransferSize: numberOrNull(input.cssTransferSize),
    cssDecodedBodySize: numberOrNull(input.cssDecodedBodySize),
    domContentLoadedMs: numberOrNull(input.domContentLoadedMs, 600_000),
    loadEventMs: numberOrNull(input.loadEventMs, 600_000),
    firstPaintMs: numberOrNull(input.firstPaintMs, 600_000),
    firstContentfulPaintMs: numberOrNull(input.firstContentfulPaintMs, 600_000),
    eventStreamConnectedMs: numberOrNull(input.eventStreamConnectedMs, 600_000),
  };
}

export class GatewayMetricsStore {
  private readonly routes = new Map<GatewayRouteKey, GatewayRouteMetrics>();
  private readonly commands = new BoundedMetricMap<GatewayCommandMetrics>(
    GATEWAY_COMMAND_METRIC_MAP_LIMIT,
    GATEWAY_COMMAND_METRIC_TOTAL_LABEL_BYTES,
  );
  private readonly events = new BoundedMetricMap<GatewayEventMetrics>();
  private readonly base64FileReads = new Base64FileReadSizeHistogram();
  private readonly recentRouteSamples: GatewayRouteSample[] = [];
  private readonly recentClientBootReports: GatewayClientBootReport[] = [];
  private readonly stream: GatewayStreamMetrics = {
    open: 0,
    connecting: 0,
    opened: 0,
    closed: 0,
    dropped: 0,
    stalled: 0,
    softDesyncs: 0,
    keepalives: 0,
    sourceBytes: 0,
    encodedBodyBytes: 0,
  };
  private readonly replay: GatewayReplayMetrics = {
    fresh: 0,
    caughtUp: 0,
    replayed: 0,
    replayedFrames: 0,
    reconciled: 0,
    reasons: {
      "invalid-cursor": 0,
      "prior-generation": 0,
      "cursor-expired": 0,
      "cursor-ahead": 0,
      "replay-too-large": 0,
    },
  };
  private readonly relayedReplay: GatewayReplayMetrics = {
    fresh: 0,
    caughtUp: 0,
    replayed: 0,
    replayedFrames: 0,
    reconciled: 0,
    reasons: {
      "invalid-cursor": 0,
      "prior-generation": 0,
      "cursor-expired": 0,
      "cursor-ahead": 0,
      "replay-too-large": 0,
    },
  };
  private readonly compression: GatewayCompressionMetrics;
  /**
   * Batched invokes (network-bytes 2037): requests, the entries they carried
   * and the entries answered `single` (sent again alone). Counts only; each
   * entry is also counted under its own command.
   */
  private readonly invokeBatches = { requests: 0, entries: 0, single: 0 };
  private readonly terminalWebSocket: GatewayTerminalWebSocketMetrics = {
    open: 0,
    opened: 0,
    closed: 0,
    rejected: 0,
    channelsOpen: 0,
    channelsOpened: 0,
    channelsClosed: 0,
    receivedFrames: 0,
    receivedPayloadBytes: 0,
    sentFrames: 0,
    sentPayloadBytes: 0,
    outputFrames: 0,
    outputPayloadBytes: 0,
    acknowledgementFrames: 0,
    acknowledgementPayloadBytes: 0,
    desyncs: 0,
    peakQueuedBytes: 0,
    framedReceivedBytes: 0,
    framedSentBytes: 0,
    compressedOpen: 0,
    compressedOpened: 0,
    compressionDeclined: 0,
  };

  constructor(configuredMode: GatewayCompressionMode) {
    this.compression = {
      configuredMode,
      streamingActive: 0,
      streamingPeakActive: 0,
      streamingStarted: 0,
      streamingDeclined: 0,
      streamingByKind: Object.fromEntries(
        STREAMING_COMPRESSION_KINDS.map((kind) => [kind, { started: 0, declined: 0 }]),
      ) as GatewayCompressionMetrics["streamingByKind"],
      streamingFailures: 0,
      streamingSourceBytes: 0,
      streamingEncodedBytes: 0,
      codedRequestBodies: 0,
      codedRequestWireBytes: 0,
      codedRequestDecodedBytes: 0,
    };
  }

  setConfiguredCompressionMode(mode: GatewayCompressionMode): void {
    this.compression.configuredMode = mode;
  }

  beginRequest(
    meta: Omit<
      GatewayRouteSample,
      | "recordedAt"
      | "statusCode"
      | "responseBytes"
      | "durationMs"
      | "contentEncoding"
      | "cacheControl"
      | "contentType"
    >,
  ) {
    const startedAt = Date.now();
    let requestBytes = meta.requestBytes;
    return {
      setRequestBytes(bytes: number) {
        requestBytes = bytes;
      },
      finish: (response: ServerResponse, responseBytes: number) => {
        const durationMs = Math.max(0, Date.now() - startedAt);
        const sample: GatewayRouteSample = {
          recordedAt: new Date().toISOString(),
          ...meta,
          method: normalizeHttpMethod(meta.method),
          httpVersion: normalizeHttpVersion(meta.httpVersion),
          acceptEncoding: normalizeAcceptEncoding(meta.acceptEncoding),
          requestBytes,
          statusCode: response.statusCode,
          responseBytes,
          durationMs,
          contentEncoding: normalizeContentEncoding(
            headerValueToString(response.getHeader("content-encoding")),
          ),
          cacheControl: normalizeCacheControl(
            headerValueToString(response.getHeader("cache-control")),
          ),
          contentType: normalizeContentType(
            headerValueToString(response.getHeader("content-type")),
          ),
        };
        this.recordRoute(sample);
      },
    };
  }

  private routeBucket(route: GatewayRouteKey): GatewayRouteMetrics {
    let bucket = this.routes.get(route);
    if (!bucket) {
      bucket = {
        requests: 0,
        requestBytes: 0,
        responseBytes: 0,
        durationMs: 0,
        statusCodes: {},
        encodings: {},
      };
      this.routes.set(route, bucket);
    }
    return bucket;
  }

  private recordRoute(sample: GatewayRouteSample): void {
    const bucket = this.routeBucket(sample.route);
    bucket.requests += 1;
    bucket.requestBytes += sample.requestBytes;
    bucket.responseBytes += sample.responseBytes;
    bucket.durationMs += sample.durationMs;
    const statusCode = normalizeStatusMetricKey(sample.statusCode);
    bucket.statusCodes[statusCode] = (bucket.statusCodes[statusCode] ?? 0) + 1;
    const encoding = normalizeContentEncoding(sample.contentEncoding);
    bucket.encodings[encoding] = (bucket.encodings[encoding] ?? 0) + 1;
    appendBoundedSample(this.recentRouteSamples, sample);
  }

  recordInvoke(
    command: string,
    requestBytes: number,
    responseBytes: number,
    durationMs: number,
    success: boolean,
  ): void {
    const key = this.commands.resolveKey(normalizeMetricLabel(command));
    const bucket = this.commands.get(key) ?? {
      count: 0,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: 0,
      failures: 0,
    };
    bucket.count += 1;
    bucket.requestBytes += requestBytes;
    bucket.responseBytes += responseBytes;
    bucket.durationMs += durationMs;
    if (!success) bucket.failures += 1;
    this.commands.set(key, bucket);
    this.base64FileReads.record(command, responseBytes, success);
  }

  /**
   * `metricKey` is `normalizeGatewayEventMetricKey(event)` when the caller has
   * it already: an emit resolves it once for every client it writes (G-8).
   */
  recordEvent(
    event: string,
    serializedBytes: number,
    metricKey = normalizeGatewayEventMetricKey(event),
  ): void {
    const key = this.events.resolveKey(metricKey);
    const bucket = this.events.get(key) ?? {
      frames: 0,
      serializedBytes: 0,
      wireBytes: 0,
      droppedFrames: 0,
      droppedClients: 0,
    };
    bucket.frames += 1;
    bucket.serializedBytes += serializedBytes;
    bucket.wireBytes += serializedBytes;
    this.events.set(key, bucket);
  }

  recordDroppedEventFrame(event: string): void {
    const key = this.events.resolveKey(normalizeGatewayEventMetricKey(event));
    const bucket = this.events.get(key) ?? {
      frames: 0,
      serializedBytes: 0,
      wireBytes: 0,
      droppedFrames: 0,
      droppedClients: 0,
    };
    bucket.droppedFrames += 1;
    this.events.set(key, bucket);
  }

  recordDroppedEventClient(event: string): void {
    const key = this.events.resolveKey(normalizeGatewayEventMetricKey(event));
    const bucket = this.events.get(key) ?? {
      frames: 0,
      serializedBytes: 0,
      wireBytes: 0,
      droppedFrames: 0,
      droppedClients: 0,
    };
    bucket.droppedClients += 1;
    this.events.set(key, bucket);
  }

  recordStreamConnecting(): void {
    this.stream.connecting += 1;
  }

  recordStreamOpened(): void {
    this.stream.connecting = Math.max(0, this.stream.connecting - 1);
    this.stream.open += 1;
    this.stream.opened += 1;
  }

  /**
   * A stream that reached `open` already left `connecting` in
   * `recordStreamOpened`, so this must not decrement it again — that double
   * count would silently undercount concurrent handshakes.
   */
  recordStreamClosed(): void {
    this.stream.open = Math.max(0, this.stream.open - 1);
    this.stream.closed += 1;
  }

  /** Releases the gauge for a handshake that never reached `open`. */
  recordStreamConnectFailed(): void {
    this.stream.connecting = Math.max(0, this.stream.connecting - 1);
  }

  recordStreamDropped(): void {
    this.stream.dropped += 1;
  }

  recordStreamStalled(): void {
    this.stream.stalled += 1;
  }

  recordSoftDesync(): void {
    this.stream.softDesyncs += 1;
  }

  recordKeepalive(): void {
    this.stream.keepalives += 1;
  }

  recordStreamSourceBytes(bytes: number): void {
    this.stream.sourceBytes += Math.max(0, bytes);
  }

  recordStreamEncodedBodyBytes(bytes: number): void {
    this.stream.encodedBodyBytes += Math.max(0, bytes);
  }

  tryStartStreamingCompression(kind: StreamingCompressionKind): (() => void) | null {
    const byKind = this.compression.streamingByKind[kind];
    if (this.compression.streamingActive >= MAX_CONCURRENT_STREAMING_COMPRESSIONS) {
      this.compression.streamingDeclined += 1;
      byKind.declined += 1;
      return null;
    }
    this.compression.streamingActive += 1;
    this.compression.streamingStarted += 1;
    byKind.started += 1;
    this.compression.streamingPeakActive = Math.max(
      this.compression.streamingPeakActive,
      this.compression.streamingActive,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.compression.streamingActive = Math.max(0, this.compression.streamingActive - 1);
    };
  }

  recordStreamingCompressionSourceBytes(bytes: number): void {
    this.compression.streamingSourceBytes += Math.max(0, bytes);
  }

  recordStreamingCompressionEncodedBytes(bytes: number): void {
    this.compression.streamingEncodedBytes += Math.max(0, bytes);
  }

  recordInvokeBatch(entries: number, single: number): void {
    this.invokeBatches.requests += 1;
    this.invokeBatches.entries += Math.max(0, entries);
    this.invokeBatches.single += Math.max(0, single);
  }

  recordCodedRequestBody(wireBytes: number, decodedBytes: number): void {
    this.compression.codedRequestBodies += 1;
    this.compression.codedRequestWireBytes += Math.max(0, wireBytes);
    this.compression.codedRequestDecodedBytes += Math.max(0, decodedBytes);
  }

  recordStreamingCompressionFailure(): void {
    this.compression.streamingFailures += 1;
  }

  recordTerminalWebSocketOpened(): void {
    this.terminalWebSocket.open += 1;
    this.terminalWebSocket.opened += 1;
  }

  recordTerminalWebSocketClosed(): void {
    this.terminalWebSocket.open = Math.max(0, this.terminalWebSocket.open - 1);
    this.terminalWebSocket.closed += 1;
  }

  recordTerminalWebSocketCompression(change: "opened" | "closed" | "declined"): void {
    if (change === "opened") this.terminalWebSocket.compressedOpen += 1;
    else if (change === "closed") this.terminalWebSocket.compressedOpen -= 1;
    if (change === "opened") this.terminalWebSocket.compressedOpened += 1;
    else if (change === "declined") this.terminalWebSocket.compressionDeclined += 1;
  }

  recordTerminalWebSocketFramedBytes(receivedBytes: number, sentBytes: number): void {
    this.terminalWebSocket.framedReceivedBytes += Math.max(0, receivedBytes);
    this.terminalWebSocket.framedSentBytes += Math.max(0, sentBytes);
  }

  recordTerminalWebSocketRejected(): void {
    this.terminalWebSocket.rejected += 1;
  }

  recordTerminalWebSocketChannelOpened(): void {
    this.terminalWebSocket.channelsOpen += 1;
    this.terminalWebSocket.channelsOpened += 1;
  }

  recordTerminalWebSocketChannelClosed(): void {
    this.terminalWebSocket.channelsOpen = Math.max(0, this.terminalWebSocket.channelsOpen - 1);
    this.terminalWebSocket.channelsClosed += 1;
  }

  recordTerminalWebSocketReceived(bytes: number, acknowledgement: boolean): void {
    this.terminalWebSocket.receivedFrames += 1;
    this.terminalWebSocket.receivedPayloadBytes += Math.max(0, bytes);
    if (acknowledgement) {
      this.terminalWebSocket.acknowledgementFrames += 1;
      this.terminalWebSocket.acknowledgementPayloadBytes += Math.max(0, bytes);
    }
  }

  recordTerminalWebSocketSent(bytes: number, outputBytes?: number): void {
    this.terminalWebSocket.sentFrames += 1;
    this.terminalWebSocket.sentPayloadBytes += Math.max(0, bytes);
    if (outputBytes !== undefined) {
      this.terminalWebSocket.outputFrames += 1;
      this.terminalWebSocket.outputPayloadBytes += Math.max(0, outputBytes);
    }
  }

  recordTerminalWebSocketDesync(): void {
    this.terminalWebSocket.desyncs += 1;
  }

  recordTerminalWebSocketQueuedBytes(bytes: number): void {
    this.terminalWebSocket.peakQueuedBytes = Math.max(
      this.terminalWebSocket.peakQueuedBytes,
      Math.max(0, bytes),
    );
  }

  recordReplayHandshake(
    status: "fresh" | "caught-up" | "replayed" | "reconcile",
    reason: GatewayReconcileReason | null,
    replayedFrames: number,
    relayed = false,
  ): void {
    const replay = relayed ? this.relayedReplay : this.replay;
    if (status === "fresh") replay.fresh += 1;
    else if (status === "caught-up") replay.caughtUp += 1;
    else if (status === "replayed") {
      replay.replayed += 1;
      replay.replayedFrames += replayedFrames;
    } else {
      replay.reconciled += 1;
      if (reason) replay.reasons[reason] += 1;
    }
  }

  recordClientBootReport(report: GatewayClientBootReport): void {
    appendBoundedSample(this.recentClientBootReports, report);
  }

  snapshot() {
    return {
      routes: Object.fromEntries(
        [...this.routes.entries()].sort(([left], [right]) => left.localeCompare(right)),
      ),
      commands: Object.fromEntries(
        [...this.commands.entries()].sort(([left], [right]) => left.localeCompare(right)),
      ),
      events: Object.fromEntries(
        [...this.events.entries()].sort(([left], [right]) => left.localeCompare(right)),
      ),
      // Additive: answer sizes of the three whole-file base64 readers (5800).
      base64FileReads: this.base64FileReads.snapshot(),
      stream: { ...this.stream },
      replay: { ...this.replay, reasons: { ...this.replay.reasons } },
      relayedReplay: { ...this.relayedReplay, reasons: { ...this.relayedReplay.reasons } },
      compression: {
        ...this.compression,
        streamingByKind: Object.fromEntries(
          Object.entries(this.compression.streamingByKind).map(([kind, counts]) => [
            kind,
            { ...counts },
          ]),
        ) as GatewayCompressionMetrics["streamingByKind"],
      },
      terminalWebSocket: { ...this.terminalWebSocket },
      invokeBatches: { ...this.invokeBatches },
      recentRouteSamples: [...this.recentRouteSamples],
      recentClientBootReports: [...this.recentClientBootReports],
    };
  }
}

export type GatewayRequestMetrics = ReturnType<GatewayMetricsStore["beginRequest"]>;

export function instrumentGatewayResponse(
  response: ServerResponse,
  finish: (responseBytes: number) => void,
): void {
  const originalWrite = response.write.bind(response);
  const originalEnd = response.end.bind(response);
  let responseBytes = 0;
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    finish(responseBytes);
  };

  response.write = ((chunk, encoding, callback) => {
    responseBytes += measureChunkBytes(chunk, encoding);
    return (originalWrite as (...args: unknown[]) => boolean)(
      chunk,
      encoding as unknown,
      callback as unknown,
    );
  }) as typeof response.write;

  response.end = ((chunk, encoding, callback) => {
    responseBytes += measureChunkBytes(chunk, encoding);
    return (originalEnd as (...args: unknown[]) => ServerResponse<IncomingMessage>)(
      chunk,
      encoding as unknown,
      callback as unknown,
    );
  }) as typeof response.end;

  response.once("finish", settle);
  response.once("close", settle);
}

export function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid gateway port: ${value}`);
  }
  return port;
}

export function isAddressInUseError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "EADDRINUSE";
}

export function parseIPv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null;
  }
  return octets;
}

export function isTailscaleAddress(address: string): boolean {
  const ipv4 = parseIPv4(address);
  if (ipv4) {
    // Tailscale assigns IPv4 addresses from 100.64.0.0/10.
    return ipv4[0] === 100 && ipv4[1] !== undefined && ipv4[1] >= 64 && ipv4[1] <= 127;
  }

  // Tailscale IPv6 addresses use this ULA prefix.
  return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

export function selectTailscaleBindAddress(
  interfaces: NetworkInterfaceMap = networkInterfaces(),
): string | null {
  const candidates: NetworkInterfaceInfo[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry.internal && isTailscaleAddress(entry.address)) {
        candidates.push(entry);
      }
    }
  }

  return (
    candidates.find((entry) => entry.family === "IPv4")?.address ?? candidates[0]?.address ?? null
  );
}

export function formatHostForUrl(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

export function isLoopbackAddress(address: string): boolean {
  return address === "127.0.0.1" || address === "::1";
}

export function parseAllowedOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

export function originMatchesRule(origin: URL, rule: string): boolean {
  if (rule === "*") return true;
  if (origin.origin === rule) return true;

  const wildcard = /^(https?):\/\/\*\.([^/:]+)(?::(\d+))?$/.exec(rule);
  if (!wildcard) return false;
  const [, protocol, hostname, port] = wildcard;
  return (
    origin.protocol === `${protocol}:` &&
    origin.hostname.endsWith(`.${hostname}`) &&
    origin.hostname !== hostname &&
    (port === undefined || origin.port === port)
  );
}

export function mimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

export const brotliCompressAsync = promisify(brotliCompress);
export const gzipAsync = promisify(gzip);
export const gunzipAsync = promisify(gunzip);

export function appendVary(existing: string | null, value: string): string {
  const values = [
    ...String(existing ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    ...value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  ];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of values) {
    const normalized = entry.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    deduped.push(entry);
  }
  return deduped.join(", ");
}

/**
 * Selects the best representation the client permits.
 *
 * Quality values win first. Brotli wins a quality tie for bounded bodies,
 * followed by gzip and identity. Callers that cannot provide one of the coded
 * forms (SSE, for example, only supports gzip) restrict `available`.
 */
export function negotiateEncoding(
  acceptEncoding: string | null,
  available: readonly ContentEncoding[] = ["br", "gzip", "identity"],
): ContentEncoding {
  const encoded = preferredStaticCompressionEncodings(acceptEncoding).find((encoding) =>
    available.includes(encoding),
  );
  if (encoded) return encoded;
  // RFC 9110 allows a server to use identity even when every advertised
  // representation was refused. Compression is an optimization here, and
  // preserving the rollback path is safer than converting ordinary responses
  // into load-dependent 406s.
  return "identity";
}

export function appendResponseVary(response: ServerResponse, value: string): void {
  response.setHeader("vary", appendVary(headerValueToString(response.getHeader("vary")), value));
}

export function appendHeadersVary(headers: OutgoingHttpHeaders, value: string): void {
  headers.vary = appendVary(headerValueToString(headers.vary), value);
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const normalized = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    normalized.startsWith("text/") ||
    normalized === "application/javascript" ||
    normalized === "application/json" ||
    normalized === "application/manifest+json" ||
    normalized === "application/wasm" ||
    normalized === "application/xml" ||
    normalized === "image/svg+xml" ||
    // Uncompressed font formats (network-bytes 1004); WOFF and WOFF2 are
    // compressed already.
    normalized === "font/ttf" ||
    normalized === "font/otf" ||
    normalized.endsWith("+json") ||
    normalized.endsWith("+xml")
  );
}

export function isCompressibleStaticContentType(contentType: string): boolean {
  return isCompressibleContentType(contentType);
}

export function isImmutableHashedAsset(pathname: string, filePath: string): boolean {
  return pathname.startsWith("/assets/") && /-[A-Za-z0-9_-]{8,}\./.test(path.basename(filePath));
}

export function httpDateFromMtimeMs(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
}

export function etagForStaticVariant(
  sourceMtimeMs: number,
  sourceSize: number,
  encoding: StaticContentEncoding,
  variantMtimeMs = sourceMtimeMs,
  variantSize = sourceSize,
): string {
  return `W/"${Math.floor(sourceMtimeMs).toString(16)}-${sourceSize.toString(16)}-${encoding}-${Math.floor(variantMtimeMs).toString(16)}-${variantSize.toString(16)}"`;
}

export function staticEncodingQuality(acceptEncoding: string | null, encoding: string): number {
  if (!acceptEncoding) return encoding === "identity" ? 1 : 0;
  let specific: number | null = null;
  let wildcard: number | null = null;
  let identity: number | null = null;
  for (const entry of acceptEncoding.split(",")) {
    const [token, ...parameterEntries] = entry.trim().toLowerCase().split(";");
    if (!token) continue;
    let weight = 1;
    for (const parameter of parameterEntries) {
      const [name, rawValue] = parameter.split("=", 2);
      if (name?.trim() !== "q") continue;
      const normalizedValue = rawValue?.trim() ?? "";
      weight = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(normalizedValue)
        ? Number.parseFloat(normalizedValue)
        : 0;
    }
    if (token === encoding) {
      specific = specific === null ? weight : Math.max(specific, weight);
    } else if (token === "*") {
      wildcard = wildcard === null ? weight : Math.max(wildcard, weight);
    } else if (token === "identity") {
      identity = identity === null ? weight : Math.max(identity, weight);
    }
  }
  if (specific !== null) return specific;
  if (encoding === "identity") return identity ?? wildcard ?? 1;
  return wildcard ?? 0;
}

export function preferredStaticCompressionEncodings(
  acceptEncoding: string | null,
): StaticCompressionEncoding[] {
  const explicitlyPreferredIdentity =
    acceptEncoding &&
    acceptEncoding
      .split(",")
      .some((entry) => entry.trim().toLowerCase().split(";", 1)[0] === "identity")
      ? staticEncodingQuality(acceptEncoding, "identity")
      : null;
  const encodings = [
    { encoding: "br", quality: staticEncodingQuality(acceptEncoding, "br") },
    { encoding: "gzip", quality: staticEncodingQuality(acceptEncoding, "gzip") },
  ] satisfies Array<{ encoding: StaticCompressionEncoding; quality: number }>;
  const acceptedEncodings = encodings.filter(
    (candidate) =>
      candidate.quality > 0 &&
      (explicitlyPreferredIdentity === null || candidate.quality >= explicitlyPreferredIdentity),
  );
  acceptedEncodings.sort((left, right) => {
    if (right.quality !== left.quality) return right.quality - left.quality;
    return left.encoding === "br" ? -1 : 1;
  });
  return acceptedEncodings.map((candidate) => candidate.encoding);
}

export function compressedStaticSiblingPath(
  filePath: string,
  encoding: StaticCompressionEncoding,
): string {
  return `${filePath}.${encoding === "br" ? "br" : "gz"}`;
}

export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return false;
  const candidates = value.split(",").map((entry) => entry.trim());
  if (candidates.includes("*")) return true;
  const currentOpaqueTag = weakEntityTagValue(etag);
  if (currentOpaqueTag === null) return false;
  return candidates.some((candidate) => weakEntityTagValue(candidate) === currentOpaqueTag);
}

export function weakEntityTagValue(value: string): string | null {
  const candidate = value.startsWith("W/") ? value.slice(2) : value;
  if (candidate.length < 2 || candidate[0] !== '"' || candidate.at(-1) !== '"') {
    return null;
  }
  return candidate;
}

export function ifModifiedSinceMatches(
  header: string | string[] | undefined,
  mtimeMs: number,
): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return Math.floor(mtimeMs / 1000) * 1000 <= parsed;
}

export async function compressStaticBuffer(
  source: Buffer,
  encoding: StaticCompressionEncoding,
): Promise<Buffer> {
  if (encoding === "br") {
    return brotliCompressAsync(source, {
      maxOutputLength: MAX_STATIC_FALLBACK_OUTPUT_BYTES,
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: STATIC_FALLBACK_BROTLI_QUALITY,
      },
    });
  }
  return gzipAsync(source, {
    level: STATIC_FALLBACK_GZIP_LEVEL,
    maxOutputLength: MAX_STATIC_FALLBACK_OUTPUT_BYTES,
  });
}

export async function compressBody(
  source: Buffer | string,
  encoding: CompressionEncoding,
): Promise<Buffer> {
  const buffer = Buffer.isBuffer(source) ? source : Buffer.from(source);
  const maxOutputLength = Math.min(
    MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES + MAX_DYNAMIC_COMPRESSION_OUTPUT_OVERHEAD_BYTES,
    buffer.byteLength + MAX_DYNAMIC_COMPRESSION_OUTPUT_OVERHEAD_BYTES,
  );
  if (encoding === "br") {
    return brotliCompressAsync(buffer, {
      maxOutputLength,
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
      },
    });
  }
  return gzipAsync(buffer, {
    level: DYNAMIC_GZIP_LEVEL,
    maxOutputLength,
  });
}

/**
 * Process-wide on purpose: dynamic compression is CPU-bound, so the bound is
 * per process, however many backends it hosts (docs/architecture/backend-runtime.md).
 */
export let activeDynamicCompressions = 0;

export function canStartDynamicCompression(activeCount: number): boolean {
  return activeCount >= 0 && activeCount < MAX_CONCURRENT_DYNAMIC_COMPRESSIONS;
}

export function isDynamicCompressionSizeEligible(byteLength: number): boolean {
  return (
    Number.isSafeInteger(byteLength) &&
    byteLength >= COMPRESSION_MIN_BYTES &&
    byteLength <= MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES
  );
}

export type DynamicCompressionBufferBudgetSnapshot = {
  activeCount: number;
  activeBytes: number;
};

export type DynamicCompressionBufferReservation = (() => void) & {
  resize(sourceBytes: number): boolean;
};

export class DynamicCompressionBufferBudget {
  private activeCount = 0;
  private activeBytes = 0;

  constructor(
    private readonly maxCount = MAX_CONCURRENT_DYNAMIC_COMPRESSIONS,
    private readonly maxBytes = MAX_DYNAMIC_PROXY_BUFFERED_SOURCE_BYTES,
  ) {}

  /**
   * Admission is decided against this instance's own ceilings only. Callers own
   * the question of whether a given size is worth compressing at all — folding
   * `isDynamicCompressionSizeEligible` in here would make a budget constructed
   * with a small `maxBytes` silently admit nothing.
   */
  tryReserve(sourceBytes: number): DynamicCompressionBufferReservation | null {
    if (
      !Number.isSafeInteger(sourceBytes) ||
      sourceBytes < 0 ||
      this.activeCount >= this.maxCount ||
      this.activeBytes + sourceBytes > this.maxBytes
    ) {
      return null;
    }
    this.activeCount += 1;
    this.activeBytes += sourceBytes;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.activeBytes = Math.max(0, this.activeBytes - sourceBytes);
    };
    return Object.assign(release, {
      resize: (nextBytes: number) => {
        const delta = nextBytes - sourceBytes;
        if (
          released ||
          !Number.isSafeInteger(nextBytes) ||
          nextBytes < 0 ||
          this.activeBytes + delta > this.maxBytes
        ) {
          return false;
        }
        this.activeBytes += delta;
        sourceBytes = nextBytes;
        return true;
      },
    });
  }

  snapshot(): DynamicCompressionBufferBudgetSnapshot {
    return {
      activeCount: this.activeCount,
      activeBytes: this.activeBytes,
    };
  }
}

export const dynamicProxyCompressionBufferBudget = new DynamicCompressionBufferBudget();

export function dynamicProxyCompressionBufferSnapshot(): DynamicCompressionBufferBudgetSnapshot {
  return dynamicProxyCompressionBufferBudget.snapshot();
}

export function activeDynamicCompressionCount(): number {
  return activeDynamicCompressions;
}

/**
 * Allocates the contiguous source buffer for a buffered proxy body. The size is
 * already validated and reserved, but a host under memory pressure can still
 * refuse the allocation, and that must surface as a failed request rather than
 * an unhandled throw inside an event callback.
 */
export function allocateBufferedProxySource(byteLength: number): Buffer | null {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) return null;
  try {
    return Buffer.allocUnsafe(byteLength);
  } catch {
    return null;
  }
}

/**
 * Defensive bound on a buffered proxy body. A conforming HTTP client stops
 * reading at the declared `Content-Length`, so this should never reject in
 * practice; it exists so a transport that over-delivers cannot write past the
 * allocation.
 */
export function canAppendToProxySourceBuffer(
  bufferedBytes: number,
  chunkBytes: number,
  capacity: number,
): boolean {
  return (
    Number.isSafeInteger(bufferedBytes) &&
    bufferedBytes >= 0 &&
    Number.isSafeInteger(chunkBytes) &&
    chunkBytes >= 0 &&
    Number.isSafeInteger(capacity) &&
    capacity >= 0 &&
    bufferedBytes + chunkBytes <= capacity
  );
}

/**
 * A buffered body that finished reading still has to decide whether anyone is
 * left to receive it. Any of these means the response is already spoken for, so
 * the reservation is returned instead of starting a codec nobody will read.
 */
export function shouldAbandonBufferedProxyBody(
  reservationReleased: boolean,
  requestSettled: boolean,
  responseDestroyed: boolean,
): boolean {
  return reservationReleased || requestSettled || responseDestroyed;
}

export function releaseReservationOnResponseSettled(
  response: ServerResponse,
  release: () => void,
): void {
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    response.removeListener("finish", settle);
    response.removeListener("close", settle);
    release();
  };
  response.once("finish", settle);
  response.once("close", settle);
}

export const staticFallbackCompressions = new Map<string, Promise<StaticCompressionOutcome>>();

export async function readStaticFileWithinLimit(
  filePath: string,
  expectedMtimeMs: number,
  expectedSize: number,
): Promise<Buffer | null> {
  if (expectedSize < 0 || expectedSize > MAX_STATIC_FALLBACK_SOURCE_BYTES) {
    return null;
  }

  try {
    const handle = await open(filePath, "r");
    try {
      const current = await handle.stat();
      if (
        !current.isFile() ||
        current.size !== expectedSize ||
        current.mtimeMs !== expectedMtimeMs
      ) {
        return null;
      }

      const source = Buffer.allocUnsafe(expectedSize);
      let offset = 0;
      while (offset < source.byteLength) {
        const { bytesRead } = await handle.read(source, offset, source.byteLength - offset, offset);
        if (bytesRead === 0) return null;
        offset += bytesRead;
      }

      // Detect growth after fstat without ever allocating or reading more than
      // the configured source limit plus one probe byte.
      const probe = Buffer.allocUnsafe(1);
      const { bytesRead: trailingBytes } = await handle.read(probe, 0, 1, expectedSize);
      return trailingBytes === 0 ? source : null;
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    // Static compression is optional. Races with asset replacement or a read
    // failure fall back to identity rather than exposing filesystem details.
    return null;
  }
}

export async function compressStaticFileWithinLimits(
  filePath: string,
  sourceMtimeMs: number,
  sourceSize: number,
  encodings: StaticCompressionEncoding[],
  requireEncodedRepresentation: boolean,
): Promise<StaticCompressionOutcome> {
  // No encoding the client accepts: identity is the only representation, and
  // that is a property of the request rather than of this server's budget.
  if (encodings.length === 0) return { status: "not-beneficial" };
  if (sourceSize > MAX_STATIC_FALLBACK_SOURCE_BYTES || sourceSize < 0) {
    return { status: "declined" };
  }

  const key = [
    filePath,
    sourceMtimeMs,
    sourceSize,
    encodings.join(","),
    requireEncodedRepresentation ? "required" : "optional",
  ].join("\0");
  const existing = staticFallbackCompressions.get(key);
  if (existing) return existing;
  if (!canStartStaticFallbackCompression(staticFallbackCompressions.size)) {
    return { status: "declined" };
  }

  const compression = (async (): Promise<StaticCompressionOutcome> => {
    const source = await readStaticFileWithinLimit(filePath, sourceMtimeMs, sourceSize);
    if (!source) return { status: "declined" };
    let declined = false;
    for (const encoding of encodings) {
      try {
        const compressed = await compressStaticBuffer(source, encoding);
        if (compressed.byteLength > MAX_STATIC_FALLBACK_OUTPUT_BYTES) {
          // zlib and brotli reject past `maxOutputLength` by throwing, so this
          // is a backstop. Either way the budget, not the asset, is the reason.
          declined = true;
          continue;
        }
        if (!requireEncodedRepresentation && compressed.byteLength >= source.byteLength) {
          continue;
        }
        return { status: "compressed", encoding, buffer: compressed };
      } catch {
        // Compression is an optimization. A codec failure must not prevent the
        // identity representation from being served when the client accepts it.
        declined = true;
      }
    }
    return declined ? { status: "declined" } : { status: "not-beneficial" };
  })();
  staticFallbackCompressions.set(key, compression);
  try {
    return await compression;
  } finally {
    if (staticFallbackCompressions.get(key) === compression) {
      staticFallbackCompressions.delete(key);
    }
  }
}

export function canStartStaticFallbackCompression(activeCount: number): boolean {
  return activeCount >= 0 && activeCount < MAX_CONCURRENT_STATIC_FALLBACK_COMPRESSIONS;
}

export type ResponseCompressionContext = {
  mode: GatewayCompressionMode;
  acceptEncoding: string | null;
};

export const responseCompressionContexts = new WeakMap<
  ServerResponse,
  ResponseCompressionContext
>();

export type PreparedBody = {
  noSlot?: boolean;
  body: Buffer;
  encoding: ContentEncoding;
  variesByEncoding: boolean;
};

export type DynamicBodyCompressor = (
  source: Buffer | string,
  encoding: CompressionEncoding,
) => Promise<Buffer>;

export async function prepareCompressedBody(
  source: Buffer | string,
  contentType: string | null,
  context: ResponseCompressionContext | undefined,
  existingContentEncoding: string | null = null,
  compressor: DynamicBodyCompressor = compressBody,
): Promise<PreparedBody> {
  const body = Buffer.isBuffer(source) ? source : Buffer.from(source);
  const canNegotiate =
    context?.mode !== undefined &&
    context.mode !== "off" &&
    isCompressibleContentType(contentType) &&
    normalizeContentEncoding(existingContentEncoding) === "identity";
  if (!canNegotiate || !isDynamicCompressionSizeEligible(body.byteLength)) {
    return { body, encoding: "identity", variesByEncoding: canNegotiate };
  }

  const encoding = negotiateEncoding(context.acceptEncoding);
  if (encoding === "identity") {
    return { body, encoding, variesByEncoding: true };
  }
  if (!canStartDynamicCompression(activeDynamicCompressions)) {
    return { noSlot: true, body, encoding: "identity", variesByEncoding: true };
  }
  activeDynamicCompressions += 1;
  try {
    const compressed = await compressor(body, encoding);
    if (compressed.byteLength >= body.byteLength) {
      return { body, encoding: "identity", variesByEncoding: true };
    }
    return { body: compressed, encoding, variesByEncoding: true };
  } catch {
    // Compression must remain an optional optimization. Codec errors retain a
    // usable identity representation and the same cache variation semantics.
    return { body, encoding: "identity", variesByEncoding: true };
  } finally {
    activeDynamicCompressions -= 1;
  }
}

export function writePreparedBodyHead(
  response: ServerResponse,
  statusCode: number,
  headers: OutgoingHttpHeaders,
  prepared: PreparedBody,
): void {
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) response.setHeader(name, value);
  }
  if (prepared.variesByEncoding) appendResponseVary(response, "Accept-Encoding");
  response.setHeader("content-length", prepared.body.byteLength);
  if (prepared.encoding === "identity") {
    response.removeHeader("content-encoding");
  } else {
    response.setHeader("content-encoding", prepared.encoding);
    // Validators supplied for another representation cannot validate the
    // transformed bytes. Dynamic gateway responses are no-store, while proxy
    // callers remove origin validators before reaching this helper.
  }
  response.writeHead(statusCode);
}

export function writePreparedBody(
  response: ServerResponse,
  statusCode: number,
  headers: OutgoingHttpHeaders,
  prepared: PreparedBody,
): void {
  writePreparedBodyHead(response, statusCode, headers, prepared);
  response.end(prepared.body);
}

export function recoverBodyResponseError(
  response: ServerResponse,
  statusCode: number,
  headers: OutgoingHttpHeaders,
  source: Buffer,
  error: unknown,
): void {
  if (!response.headersSent) {
    writePreparedBody(response, statusCode, headers, {
      body: source,
      encoding: "identity",
      variesByEncoding: true,
    });
  } else {
    response.destroy(error instanceof Error ? error : new Error(String(error)));
  }
}

export function settlePreparedBodyResponse(
  response: ServerResponse,
  statusCode: number,
  headers: OutgoingHttpHeaders,
  source: Buffer,
  preparation: Promise<PreparedBody>,
): void {
  void preparation
    .then((prepared) => {
      if (!response.destroyed) writePreparedBody(response, statusCode, headers, prepared);
    })
    .catch((error: unknown) => {
      recoverBodyResponseError(response, statusCode, headers, source, error);
    });
}

export function bodyResponse(
  response: ServerResponse,
  statusCode: number,
  body: Buffer | string,
  headers: OutgoingHttpHeaders,
): void {
  const contentType =
    headerValueToString(headers["content-type"]) ??
    headerValueToString(response.getHeader("content-type"));
  const existingContentEncoding =
    headerValueToString(headers["content-encoding"]) ??
    headerValueToString(response.getHeader("content-encoding"));
  const context = responseCompressionContexts.get(response);
  const source = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const shouldCompress =
    context?.mode !== undefined &&
    context.mode !== "off" &&
    isDynamicCompressionSizeEligible(source.byteLength) &&
    isCompressibleContentType(contentType) &&
    normalizeContentEncoding(existingContentEncoding) === "identity";

  if (!shouldCompress) {
    const variesByEncoding =
      context?.mode !== undefined &&
      context.mode !== "off" &&
      isCompressibleContentType(contentType) &&
      normalizeContentEncoding(existingContentEncoding) === "identity";
    writePreparedBody(response, statusCode, headers, {
      body: source,
      encoding: "identity",
      variesByEncoding,
    });
    return;
  }

  settlePreparedBodyResponse(
    response,
    statusCode,
    headers,
    source,
    prepareCompressedBody(source, contentType, context, existingContentEncoding),
  );
}

export function jsonResponse(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  serializedJsonResponse(response, statusCode, JSON.stringify(payload), headers);
}

export function serializedJsonResponse(
  response: ServerResponse,
  statusCode: number,
  payload: string | Buffer,
  headers: OutgoingHttpHeaders = {},
): void {
  bodyResponse(response, statusCode, payload, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    // A 413 is answered before the request body has been read. Reusing the
    // connection would leave those unread bytes in the keep-alive stream, and
    // Bun 1.4.3 keeps server.close() waiting on such a connection.
    ...(statusCode === 413 ? { connection: "close" } : {}),
    ...headers,
  });
}

export function textResponse(
  response: ServerResponse,
  statusCode: number,
  text: string,
  contentType = "text/plain; charset=utf-8",
): void {
  bodyResponse(response, statusCode, text, {
    "content-type": contentType,
    "cache-control": "no-store",
  });
}

export type GatewayReconcileReason =
  "invalid-cursor" | "prior-generation" | "cursor-expired" | "cursor-ahead" | "replay-too-large";

export {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
  networkInterfaces,
  path,
  randomBytes,
  timingSafeEqual,
  promisify,
  brotliCompress,
  zlibConstants,
  createBrotliDecompress,
  createGzip,
  createUnzip,
  gzip,
  GatewayTokenValidationError,
  getGatewayTokenValidationError,
  normalizeGatewayToken,
};

export type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
  NetworkInterfaceInfo,
  Transform,
  GatewayTokenSettings,
  WebClientStatus,
};
