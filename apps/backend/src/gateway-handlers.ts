import {
  isRemoteAccessDesktopCommand,
  SHELL_KEY_HEADER,
  REMOTE_ACCESS_DESKTOP_TARGET,
} from "@orkestrator/protocol/command-nodes";
import { BRIDGE_AUTHORITY_HEADER } from "@orkestrator/protocol/node/bridge-authority";
import {
  diagnosticsLink,
  LINK_HEADER,
  LINK_STABLE_HEADER,
  SHELL_TARGET,
} from "./core/nodes/index.js";
import { PUSH_SUBSCRIPTION_BODY_BYTES } from "@orkestrator/protocol/push-events";
import { withRelayController } from "./core/public-api/index.js";
import type { GatewayAuth } from "./gateway-auth.js";
import type { GatewayContext } from "./gateway-context.js";
import type { GatewayEvents } from "./gateway-events.js";
import type { GatewayProxy } from "./gateway-proxy.js";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { parseGatewayCursor } from "./gateway-event-replay.js";
import {
  GATEWAY_INCLUDE_EVENTS_EXACT_PARAM,
  GATEWAY_KEEPALIVE_EVENT,
  GATEWAY_KEEPALIVE_EVENTS_PARAM,
  GATEWAY_TERMINAL_STREAM_EVENT,
  SET_TERMINAL_STREAM_EVENTS_COMMAND,
  type SetTerminalStreamEventsResult,
} from "@orkestrator/protocol/gateway-event-stream";
import { isPerNodeRelayedEvent } from "@orkestrator/protocol/node-events";
import { gatewayRequestCredential } from "./gateway-sessions.js";
import {
  API_PREFIX,
  MAX_INVOKE_BODY_BYTES,
  DROPPABLE_EVENT_PREFIX,
  SSE_CLIENT_HARD_BUFFER_BYTES,
  SSE_CLIENT_SOFT_BUFFER_BYTES,
  MAX_CLIENT_METRICS_BODY_BYTES,
  METRIC_UNKNOWN_COMMAND_KEY,
  METRIC_KEEPALIVE_KEY,
  normalizeMetricLabel,
  InvalidRequestBodyError,
  RequestBodyTooLargeError,
  UnsupportedRequestEncodingError,
  sanitizeClientBootReport,
  negotiateEncoding,
  appendHeadersVary,
  responseCompressionContexts,
  jsonResponse,
  serializedJsonResponse,
  readJsonBody,
  IdentityEventClientWriter,
  GzipEventClientWriter,
  parseEventSubscriptionFilter,
} from "./gateway-internals.js";
import { pushBacklogLimit } from "./gateway-drain-rate.js";
import type {
  GatewayRequestMetrics,
  DrainAwareEventClientWriter,
  GatewayEventClient,
} from "./gateway-internals.js";
import {
  commandLimitRefusal,
  executeGatewayCommand,
  runInvokeBatch,
} from "./gateway-invoke-batch.js";
import { backendMetricsSnapshot } from "./core/backend-metrics.js";
import type { CommandInvocation } from "./core/commands/index.js";
import { decodeInvokeEnvelope } from "@orkestrator/protocol/contract/envelope";
import { parseTerminalInputRequest } from "@orkestrator/protocol/terminal-input-batcher";
import { parseTerminalLifecycleCommand } from "@orkestrator/protocol/terminal-input-sequencer";
import * as Result from "effect/Result";
import { createHash, randomUUID } from "node:crypto";
import {
  PUSH_SET_SUBSCRIPTIONS_COMMAND,
  type PushSetSubscriptionsResult,
} from "@orkestrator/protocol/push-events";

const KEEPALIVE_EVENT_FRAME = `event: ${GATEWAY_KEEPALIVE_EVENT}\ndata: 1\n\n`;

/**
 * Who opened a stream, as far as the push layer needs to know: a digest of
 * the request's credential, never the credential itself. A request with none
 * (a listener that needs none) shares one owner, and its stream ids stay
 * unguessable.
 */
/**
 * A stream that asks only for terminal output (`includeEvents` of droppable
 * terminal names with the droppable namespace excluded): it carries its own
 * snapshot protocol and is counted as a terminal stream.
 */
function isTerminalOnlySubscription(
  prefixes: string[] | null,
  includedPrefixes: string[] | null,
  excludedPrefixes: string[] | null,
): boolean {
  return Boolean(
    prefixes === null &&
    includedPrefixes?.every((prefix) => prefix.startsWith(DROPPABLE_EVENT_PREFIX)) &&
    excludedPrefixes?.some((prefix) => DROPPABLE_EVENT_PREFIX.startsWith(prefix)),
  );
}

function isTerminalOnlyEventFilter(url: URL): boolean {
  return isTerminalOnlySubscription(
    parseEventSubscriptionFilter(url.searchParams.get("events")),
    parseEventSubscriptionFilter(url.searchParams.get("includeEvents")),
    parseEventSubscriptionFilter(url.searchParams.get("excludeEvents")),
  );
}

function pushCredentialOwner(credential: string | null): string {
  return credential
    ? createHash("sha256").update(credential).digest("base64url").slice(0, 32)
    : "anonymous";
}

/** The invoke, event-stream, metrics and loopback-proxy routes. */
export class GatewayHandlers {
  constructor(
    private readonly ctx: GatewayContext,
    private readonly events: GatewayEvents,
    private readonly auth: GatewayAuth,
    private readonly proxy: GatewayProxy,
  ) {}

  commandIsRegistered(command: string, errorMessage: string): boolean {
    const hasCommand = this.ctx.backend.hasCommand;
    if (hasCommand) return hasCommand.call(this.ctx.backend, command);
    return !errorMessage.startsWith("Unknown backend command:");
  }

  async handleInvoke(
    request: IncomingMessage,
    response: ServerResponse,
    requestMetrics: GatewayRequestMetrics,
    options: {
      refuseCommand?: (command: string, args: Record<string, unknown>) => boolean;
      controllerId?: string;
      desktopControl?: boolean;
    } = {},
  ): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" });
      response.end();
      return;
    }

    // The call's own cancellation: a client that goes away before the answer
    // (a node link whose caller stopped waiting aborts its request) aborts it.
    // Handlers may honour it; the answer is still written to a closed socket
    // harmlessly when they do not.
    const cancel = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) cancel.abort(new Error("The client went away."));
    };
    response.once("close", onClose);
    try {
      if (response.destroyed) return;
      await this.handleConnectedInvoke(request, response, requestMetrics, options, cancel.signal);
    } finally {
      response.off("close", onClose);
    }
  }

  private async handleConnectedInvoke(
    request: IncomingMessage,
    response: ServerResponse,
    requestMetrics: GatewayRequestMetrics,
    options: {
      refuseCommand?: (command: string, args: Record<string, unknown>) => boolean;
      controllerId?: string;
      desktopControl?: boolean;
    },
    signal: AbortSignal,
  ): Promise<void> {
    let body: Record<string, unknown>;
    let requestBytes = 0;
    try {
      // A gzip body (`coded-invoke-bodies`) is decoded here, after the
      // gateway authenticated the request; every cap below sees decoded bytes.
      const parsed = await readJsonBody(request, MAX_INVOKE_BODY_BYTES, { coded: true });
      if (signal.aborted || response.destroyed) return;
      body = parsed.body;
      requestBytes = parsed.bytes;
      requestMetrics.setRequestBytes(parsed.wireBytes);
      if (parsed.coded) this.ctx.metrics.recordCodedRequestBody(parsed.wireBytes, parsed.bytes);
    } catch (error) {
      if (signal.aborted || response.destroyed) return;
      // Without these branches an oversized or malformed body escapes to the
      // generic server catch and surfaces as a 500, which reads as a backend
      // fault rather than as a request the caller can correct.
      if (error instanceof RequestBodyTooLargeError) {
        jsonResponse(response, 413, { error: error.message });
        return;
      }
      if (error instanceof UnsupportedRequestEncodingError) {
        jsonResponse(response, 415, { error: error.message });
        return;
      }
      if (error instanceof InvalidRequestBodyError) {
        jsonResponse(response, 400, { error: error.message });
        return;
      }
      throw error;
    }
    if (Object.hasOwn(body, "batch")) {
      // Reads a client issued in the same tick (network-bytes 2037): each
      // entry is checked, run, measured and answered on its own.
      const outcome = await runInvokeBatch(
        {
          ctx: this.ctx,
          isRegistered: (name, message) => this.commandIsRegistered(name, message),
          invocationFromBody,
        },
        body,
        { refuseCommand: options.refuseCommand },
        signal,
      );
      if (signal.aborted || response.destroyed) return;
      serializedJsonResponse(response, outcome.status, outcome.body);
      return;
    }
    const command = body.command;
    const args = body.args;
    if (typeof command !== "string") {
      jsonResponse(response, 400, { error: "Expected command to be a string" });
      return;
    }
    if (command === PUSH_SET_SUBSCRIPTIONS_COMMAND && requestBytes > PUSH_SUBSCRIPTION_BODY_BYTES) {
      jsonResponse(response, 413, { error: "Push subscription set exceeds the request budget" });
      return;
    }
    // The envelope's contract fields travel next to `command` and `args`
    // (plan item 1003). A body without them is today's call, unchanged.
    const envelope = invocationFromBody(body);
    if (envelope.refused !== undefined) {
      jsonResponse(response, 400, { error: envelope.refused });
      return;
    }
    const link =
      (command === "attach_controller" ||
        command === "get_node_diagnostics" ||
        command === "get_remote_access" ||
        command === "manage_remote_access" ||
        command === "remote_shell_exchange") &&
      options.controllerId &&
      this.auth.authenticatedWithDurableBearer(request)
        ? diagnosticsLink(
            options.controllerId,
            request.headers[LINK_HEADER],
            (text) => text.replaceAll(this.ctx.token, "[redacted]"),
            request.headers[LINK_STABLE_HEADER],
          )
        : undefined;
    let invocation = link ? { ...envelope.invocation, diagnosticsLink: link } : envelope.invocation;
    const safeArgs =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    // Authority is transport metadata on a single invoke. Batches and JSON
    // fields cannot populate it. Sign the decoded envelope, including any
    // nested destination, revision and exact operation.
    const header = request.headers[BRIDGE_AUTHORITY_HEADER];
    if (typeof header === "string") {
      if (link && command !== "get_node_diagnostics") {
        const key = request.headers[SHELL_KEY_HEADER];
        invocation = {
          ...invocation,
          shellProof: {
            method: "POST",
            url: SHELL_TARGET,
            header,
            body: Buffer.from(JSON.stringify(body)),
            publicKey: typeof key === "string" ? key : undefined,
          },
        };
      } else if (
        options.desktopControl &&
        isRemoteAccessDesktopCommand(command, safeArgs) &&
        this.auth.authenticatedWithDurableBearer(request) &&
        this.ctx.desktopAuthority?.enforced &&
        this.ctx.desktopAuthority.check({
          method: "POST",
          url: REMOTE_ACCESS_DESKTOP_TARGET,
          header,
          body: Buffer.from(JSON.stringify(body)),
        }).ok
      ) {
        invocation = { ...invocation, desktopRemoteAccess: true };
      }
    }
    if (options.refuseCommand?.(command, safeArgs)) {
      jsonResponse(response, 403, { error: "This credential cannot run that command." });
      return;
    }
    const limitRefusal = commandLimitRefusal(command, requestBytes);
    if (limitRefusal !== undefined) {
      jsonResponse(response, 413, limitRefusal);
      return;
    }
    const startedAt = Date.now();
    if (command === SET_TERMINAL_STREAM_EVENTS_COMMAND) {
      this.handleSetTerminalStreamEvents(request, response, safeArgs, requestBytes, startedAt);
      return;
    }
    if (command === PUSH_SET_SUBSCRIPTIONS_COMMAND && this.ctx.backend.push) {
      await this.handlePushSetSubscriptions(request, response, safeArgs, requestBytes, startedAt, {
        // A workspace grant cannot use the relay, so it cannot subscribe to
        // another node through this one either (design D10).
        relayedNodes: !options.refuseCommand,
      });
      return;
    }
    // Attribute work to its arrival window, even if it outlives the burst.
    // Without registry evidence, retain only the reserved unknown label.
    this.ctx.traffic.noteInvoke(
      normalizeMetricLabel(
        this.ctx.backend.hasCommand?.(command) ? command : METRIC_UNKNOWN_COMMAND_KEY,
      ),
    );

    const invokeArgs =
      command === "public_action" && options.controllerId
        ? withRelayController(safeArgs, options.controllerId)
        : safeArgs;
    const terminal =
      parseTerminalInputRequest(command, invokeArgs) ??
      parseTerminalLifecycleCommand(command, invokeArgs);
    const drainTerminal = async (): Promise<boolean> => {
      if (!terminal || ("kind" in terminal && terminal.kind === "start")) return true;
      const drain = this.ctx.terminalWebSocket.drainAcceptedOperations(terminal.sessionId);
      if (!drain) return true;
      await drain;
      if (signal.aborted) return false;
      if (!this.auth.requestCredentialMatches(request)) {
        jsonResponse(response, 401, { error: "Authentication required" });
        return false;
      }
      return true;
    };
    const outcome = await executeGatewayCommand(
      this.ctx,
      command,
      invokeArgs,
      invocation,
      requestBytes,
      startedAt,
      signal,
      (name, message) => this.commandIsRegistered(name, message),
      drainTerminal,
      body.openId,
    );
    if (!outcome) return;
    serializedJsonResponse(response, outcome.status, outcome.body);
  }

  handleEvents(request: IncomingMessage, response: ServerResponse, url: URL): void {
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" });
      response.end();
      return;
    }

    this.ctx.metrics.recordStreamConnecting();
    const compressionContext = responseCompressionContexts.get(response);
    const wantsGzip =
      compressionContext?.mode === "on" &&
      negotiateEncoding(compressionContext.acceptEncoding, ["gzip", "identity"]) === "gzip";
    const releaseStreamingCompression = wantsGzip
      ? this.ctx.metrics.tryStartStreamingCompression(
          isTerminalOnlyEventFilter(url) ? "terminal" : "events",
        )
      : null;
    const useGzip = releaseStreamingCompression !== null;
    const headers: OutgoingHttpHeaders = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    };
    if (compressionContext?.mode === "on") {
      appendHeadersVary(headers, "Accept-Encoding");
    }
    if (useGzip) headers["content-encoding"] = "gzip";

    let client: DrainAwareEventClientWriter;
    try {
      response.writeHead(200, headers);
      const writerMetrics = {
        sourceBytes: (bytes: number) => {
          this.ctx.metrics.recordStreamSourceBytes(bytes);
          if (useGzip) this.ctx.metrics.recordStreamingCompressionSourceBytes(bytes);
        },
        encodedBytes: (bytes: number) => {
          this.ctx.metrics.recordStreamEncodedBodyBytes(bytes);
          if (useGzip) this.ctx.metrics.recordStreamingCompressionEncodedBytes(bytes);
        },
        compressionFailure: () => this.ctx.metrics.recordStreamingCompressionFailure(),
        closed: () => releaseStreamingCompression?.(),
      };
      client = useGzip
        ? new GzipEventClientWriter(response, writerMetrics)
        : new IdentityEventClientWriter(response, writerMetrics);
      if (useGzip) {
        // Prime the compressor independently so a quiet stream's connected
        // frame is emitted in a sync-flushed gzip block immediately instead of
        // waiting for the first application event.
        client.write(": compression-priming\n\n");
      }
    } catch (error) {
      releaseStreamingCompression?.();
      // A handshake that never reaches `open` still has to release the gauge,
      // otherwise `connecting` climbs for the lifetime of the process.
      this.ctx.metrics.recordStreamConnectFailed();
      throw error;
    }
    const state: GatewayEventClient = {
      keepaliveEvents: url.searchParams.has(GATEWAY_KEEPALIVE_EVENTS_PARAM),
      prefixes: parseEventSubscriptionFilter(url.searchParams.get("events")),
      includedPrefixes: parseEventSubscriptionFilter(url.searchParams.get("includeEvents")),
      excludedPrefixes: parseEventSubscriptionFilter(url.searchParams.get("excludeEvents")),
      desyncedSessions: new Set(),
      handshake: { events: [], bytes: 0 },
      tracksReplayCursor: false,
      sentRevision: 0,
      omittedRevision: null,
    };
    const explicitSince = url.searchParams.get("since")?.trim() ?? "";
    const lastEventIdHeader = Array.isArray(request.headers["last-event-id"])
      ? request.headers["last-event-id"][0]
      : request.headers["last-event-id"];
    const lastEventId = typeof lastEventIdHeader === "string" ? lastEventIdHeader.trim() : "";
    // A native EventSource reuses its original URL while advancing
    // Last-Event-ID on automatic retries. Prefer that newer browser-owned
    // cursor; direct-fetch clients still fall back to the explicit query.
    // Blank in either position means "no cursor", not a malformed one — a
    // client that always appends `since=` must not be forced to reconcile.
    const rawCursor = lastEventId || explicitSince || null;
    const isTerminalOnly = isTerminalOnlySubscription(
      state.prefixes,
      state.includedPrefixes,
      state.excludedPrefixes,
    );
    if (isTerminalOnly && url.searchParams.get(GATEWAY_INCLUDE_EVENTS_EXACT_PARAM) === "1") {
      state.terminalEventNames = new Set(state.includedPrefixes);
    }
    // A terminal-only stream's filter can be replaced in place
    // (`set_terminal_stream_events`), by the credential that opened it.
    if (isTerminalOnly) {
      state.terminalStream = {
        id: randomUUID(),
        owner: pushCredentialOwner(gatewayRequestCredential(request)),
        revision: 0,
      };
    }
    // A stream asking only for per-node relayed events resumes against their
    // ring, with its own cursor. A main stream's window never holds them.
    state.relayedStream =
      state.prefixes === null &&
      state.includedPrefixes !== null &&
      state.includedPrefixes.every(isPerNodeRelayedEvent);
    // An authoritative main stream gets a push connection, announced in its
    // `gateway.connected` frame. Only a call made with the credential that
    // opened the stream may set its subscriptions.
    const push = this.ctx.backend.push;
    const pushOwner = pushCredentialOwner(gatewayRequestCredential(request));
    if (push && !isTerminalOnly && !state.relayedStream) {
      state.pushStreamId = push.openConnection(pushOwner, {
        write: (event, payload) => this.events.writePushFrame(client, state, event, payload),
        // While replay drains, and while more than about a second of data is
        // queued ahead of them, frames wait in the connection's coalescing map.
        backpressured: () =>
          Boolean(state.handshake) ||
          client.writableLength >
            pushBacklogLimit(client.drainRate?.() ?? null, SSE_CLIENT_SOFT_BUFFER_BYTES),
      });
    }
    const closePush = () => {
      if (!state.pushStreamId) return;
      push?.closeConnection(state.pushStreamId);
      state.pushStreamId = null;
    };
    // Subscribe before inspecting the ring. `emit()` buffers into this state
    // until replay drains, closing the replay/live race. Everything from here
    // until the handshake settles is guarded: a throw after the client is in the
    // map but before its `close` handler exists would leak both the client and
    // the `connecting` gauge for the lifetime of the process.
    this.ctx.clients.set(client, state);
    try {
      client.write(": connected\n\n");
      // At once, so the client knows to expect them for as long as the stream lives.
      if (state.keepaliveEvents) client.write(KEEPALIVE_EVENT_FRAME);
      if (isTerminalOnly) {
        // Terminal streams use their own revisioned snapshot protocol. They are
        // deliberately absent from the authoritative gateway replay sequence.
        state.handshake = null;
        // First, so the client can change the filter as soon as it can. An
        // older client drops it as a transport frame it has no listener for.
        this.events.writeControlFrame(client, GATEWAY_TERMINAL_STREAM_EVENT, null, {
          streamId: state.terminalStream!.id,
        });
      } else {
        state.tracksReplayCursor = true;
        this.events.initializeEventReplay(client, state, parseGatewayCursor(rawCursor));
      }
    } catch (error) {
      this.ctx.clients.delete(client);
      closePush();
      this.ctx.metrics.recordStreamConnectFailed();
      client.destroy();
      throw error;
    }
    this.ctx.metrics.recordStreamOpened();
    // A client only ever falls behind after a write was refused, so "drained"
    // is the earliest safe moment to tell it what it missed — waiting for the
    // next event would leave a quiet session desynced indefinitely.
    client.onDrain(() => {
      if (this.ctx.clients.get(client) !== state || state.desyncedSessions.size === 0) return;
      this.events.flushDesyncNotices(client, state);
    });

    // A keepalive is a write like any other, so it has to respect the same hard
    // limit. Otherwise a stream with no event traffic keeps a client that is
    // already hopelessly behind — and its buffer — alive indefinitely.
    this.ctx.keepalive ??= setInterval(() => {
      for (const [client, clientState] of Array.from(this.ctx.clients)) {
        if (client.writableLength > SSE_CLIENT_HARD_BUFFER_BYTES) {
          this.events.dropBufferedClient(client, METRIC_KEEPALIVE_KEY, client.writableLength);
          continue;
        }
        // Before the comment, so a scoped stream that received nothing this
        // interval still leaves with a current cursor.
        this.events.flushOmittedCursor(client, clientState);
        if (!this.ctx.clients.has(client)) continue;
        this.ctx.metrics.recordKeepalive();
        client.write(clientState.keepaliveEvents ? KEEPALIVE_EVENT_FRAME : ": keepalive\n\n");
      }
    }, this.ctx.keepaliveMs);
    this.ctx.keepalive.unref?.();

    let closed = false;
    let credentialExpiryTimer: ReturnType<typeof setTimeout> | null = null;
    const credential = gatewayRequestCredential(request);
    let unsubscribeRevocation = () => {};
    const close = () => {
      unsubscribeRevocation();
      if (closed) return;
      closed = true;
      if (credentialExpiryTimer) clearTimeout(credentialExpiryTimer);
      credentialExpiryTimer = null;
      this.ctx.clients.delete(client);
      closePush();
      client.destroy();
      this.ctx.metrics.recordStreamClosed();
    };
    const scheduleCredentialExpiry = () => {
      if (!this.auth.gatewayCredentialMatches(credential, request)) {
        close();
        return;
      }
      const expiresAt = this.auth.gatewayCredentialExpiresAt(credential);
      if (expiresAt === null) return;
      credentialExpiryTimer = setTimeout(
        scheduleCredentialExpiry,
        Math.max(1, expiresAt - Date.now()),
      );
      credentialExpiryTimer.unref?.();
    };
    if (credential) unsubscribeRevocation = this.ctx.onCredentialRevoked(credential, close);
    request.once("close", close);
    response.once("close", close);
    scheduleCredentialExpiry();
  }

  /**
   * `push_set_subscriptions`, answered here rather than by the registry: only
   * the gateway knows which credential opened the stream the call names.
   */
  private async handlePushSetSubscriptions(
    request: IncomingMessage,
    response: ServerResponse,
    args: Record<string, unknown>,
    requestBytes: number,
    startedAt: number,
    access: { relayedNodes: boolean },
  ): Promise<void> {
    this.ctx.traffic.noteInvoke(PUSH_SET_SUBSCRIPTIONS_COMMAND);
    const push = this.ctx.backend.push!;
    try {
      const result: PushSetSubscriptionsResult =
        args.nodeId !== undefined && args.nodeId !== null && !access.relayedNodes
          ? { status: "refused", reason: "unavailable" }
          : await push.setSubscriptions(
              pushCredentialOwner(gatewayRequestCredential(request)),
              args,
            );
      const body = Buffer.from(JSON.stringify({ result }));
      this.ctx.metrics.recordInvoke(
        PUSH_SET_SUBSCRIPTIONS_COMMAND,
        requestBytes,
        body.byteLength,
        Math.max(0, Date.now() - startedAt),
        true,
      );
      serializedJsonResponse(response, 200, body);
    } catch (error) {
      const body = JSON.stringify({
        error: error instanceof Error ? error.message : "Push subscriptions failed",
      });
      this.ctx.metrics.recordInvoke(
        PUSH_SET_SUBSCRIPTIONS_COMMAND,
        requestBytes,
        Buffer.byteLength(body),
        Math.max(0, Date.now() - startedAt),
        false,
      );
      serializedJsonResponse(response, 400, body);
    }
  }

  /**
   * `set_terminal_stream_events`, answered here like `push_set_subscriptions`:
   * only the gateway holds the stream and knows which credential opened it.
   */
  private handleSetTerminalStreamEvents(
    request: IncomingMessage,
    response: ServerResponse,
    args: Record<string, unknown>,
    requestBytes: number,
    startedAt: number,
  ): void {
    this.ctx.traffic.noteInvoke(SET_TERMINAL_STREAM_EVENTS_COMMAND);
    const result: SetTerminalStreamEventsResult = this.events.setTerminalStreamEvents(
      pushCredentialOwner(gatewayRequestCredential(request)),
      args,
    );
    const body = Buffer.from(JSON.stringify({ result }));
    this.ctx.metrics.recordInvoke(
      SET_TERMINAL_STREAM_EVENTS_COMMAND,
      requestBytes,
      body.byteLength,
      Math.max(0, Date.now() - startedAt),
      true,
    );
    serializedJsonResponse(response, 200, body);
  }

  handleMetrics(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" });
      response.end();
      return;
    }
    jsonResponse(response, 200, this.metricsSnapshot());
  }

  /** What `/metrics` answers, also read in-process by the diagnostics bundle. */
  metricsSnapshot() {
    const snapshot = this.ctx.metrics.snapshot();
    return {
      ...snapshot,
      // Ring occupancy and eviction are otherwise invisible: a ring dropping
      // every gap looks exactly like one that never needed to retain anything.
      replay: {
        ...snapshot.replay,
        ring: this.ctx.eventReplay.getStats(),
        relayedRing: this.ctx.relayedEventReplay.getStats(),
      },
      ...backendMetricsSnapshot(this.ctx.backend.databaseStats?.() ?? null),
      // Content-free push counters: connections, subscriptions and observed
      // keys by topic, frames, coalesced changes, resyncs and denials.
      ...(this.ctx.backend.push ? { push: this.ctx.backend.push.metrics() } : {}),
    };
  }

  async handleClientMetrics(
    request: IncomingMessage,
    response: ServerResponse,
    requestMetrics: GatewayRequestMetrics,
  ): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" });
      response.end();
      return;
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await readJsonBody(request, MAX_CLIENT_METRICS_BODY_BYTES);
      body = parsed.body;
      requestMetrics.setRequestBytes(parsed.bytes);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        jsonResponse(response, 413, { error: error.message });
        return;
      }
      if (error instanceof InvalidRequestBodyError) {
        jsonResponse(response, 400, { error: error.message });
        return;
      }
      throw error;
    }

    this.ctx.metrics.recordClientBootReport(
      sanitizeClientBootReport(body, request.httpVersion || "1.1"),
    );
    jsonResponse(response, 202, { ok: true });
  }

  async handleLoopbackProxy(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const prefix = `${API_PREFIX}/proxy/loopback/`;
    const remaining = url.pathname.slice(prefix.length);
    const slashIndex = remaining.indexOf("/");
    const rawPort = slashIndex >= 0 ? remaining.slice(0, slashIndex) : remaining;
    const port = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      jsonResponse(response, 400, { error: "Invalid loopback proxy port" });
      return;
    }

    const restPath = slashIndex >= 0 ? remaining.slice(slashIndex) : "/";
    const targetPath = `${restPath}${url.search}`;
    await this.proxy.proxyToTarget(
      request,
      response,
      new URL(`http://127.0.0.1:${port}${targetPath}`),
      `${API_PREFIX}/proxy/loopback/${port}`,
      true,
    );
  }
}

const ENVELOPE_FIELDS = ["domain", "version", "critical"] as const;

/**
 * The invoke envelope's contract fields from a body, decoded with the
 * protocol's bounded guard. A body that carries none of them yields no
 * invocation; a malformed one is refused with a value-free message.
 */
export function invocationFromBody(body: Record<string, unknown>): {
  readonly invocation?: CommandInvocation;
  readonly refused?: string;
} {
  if (!ENVELOPE_FIELDS.some((key) => Object.hasOwn(body, key))) return {};
  const decoded = decodeInvokeEnvelope(body);
  if (Result.isFailure(decoded)) return { refused: decoded.failure.message };
  const { domain, version, critical } = decoded.success;
  return {
    invocation: {
      ...(domain === undefined ? {} : { domain }),
      ...(version === undefined ? {} : { version }),
      ...(critical === undefined ? {} : { critical }),
    },
  };
}
