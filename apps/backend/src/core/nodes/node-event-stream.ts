import {
  GATEWAY_EVENT_CURSOR_PARAM,
  GatewayEventStreamState,
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  readSseStream,
  type GatewayConnectedInfo,
} from "@orkestrator/protocol/gateway-event-stream";
import { ReconnectBackoff } from "@orkestrator/protocol/reconnect-backoff";

/**
 * The command node's own subscription to one node's authoritative event
 * stream, over the link's verified route. Each attached command node keeps
 * its own subscription, so every one of them sees the node's changes.
 *
 * Only the named event prefixes are requested. The stream resumes from its
 * cursor on reconnect; a gap the node could not replay is reported as
 * `NATIVE_EVENT_STREAM_CONNECTED_EVENT` so the consumer re-reads.
 *
 * A connection that goes silent (a half-open route: a dropped SSH forward, a
 * sleeping machine) never errors on its own, and consumers would keep stale
 * state indefinitely. The node writes a keepalive every 25 s, so a
 * connection with no bytes for {@link NODE_EVENT_STREAM_IDLE_MS} is dropped
 * and reopened; `onOpen` then lets consumers re-read.
 */

/** Three missed keepalives (the gateway writes one every 25 s). */
export const NODE_EVENT_STREAM_IDLE_MS = 75_000;

export interface NodeEventTransport {
  baseUrl: string;
  headers: Record<string, string>;
  /** A loopback or LAN route: the node's gzip would only be decoded here (see `RelayTarget`). */
  localNetwork?: boolean;
}

export class NodeEventStream {
  private abort: AbortController | null = null;
  private readonly state: GatewayEventStreamState;
  private prefixes: readonly string[];
  /** The open connection, so a prefix change can end it. */
  private connection: AbortController | null = null;
  /** Reconnect without the backoff delay: the connection was ended on purpose. */
  private reconnectNow = false;

  constructor(
    private readonly options: {
      transport: () => NodeEventTransport | null;
      prefixes: readonly string[];
      /** `payloadJson` is the payload's own text when `payloadJson` is asked for and the frame allows it. */
      onEvent: (event: string, payload: unknown, payloadJson?: string) => void;
      /** Slice each event's payload text out of its frame (G-11); the relay splices it. */
      payloadJson?: boolean;
      /**
       * A connection opened. `resumed`: it asked to resume from this stream's
       * cursor, so the node replays what was missed or sends an explicit
       * reconcile frame (`NATIVE_EVENT_STREAM_CONNECTED_EVENT`); a consumer
       * that only re-reads on a gap need not re-read here.
       */
      onOpen?: (info: { resumed: boolean }) => void;
      /**
       * Every `gateway.connected` frame, with what it offered (the push
       * layer's offer for this connection, design D10).
       */
      onConnected?: (info: GatewayConnectedInfo) => void;
      /** A connection that had opened ended (dropped, silent or stopped). */
      onClosed?: () => void;
      fetchImpl?: typeof fetch;
      /** Test seam; production uses {@link NODE_EVENT_STREAM_IDLE_MS}. */
      idleMs?: number;
    },
  ) {
    this.state = new GatewayEventStreamState({ payloadJson: options.payloadJson === true });
    this.prefixes = options.prefixes;
  }

  /**
   * Ask for other prefixes. An open connection is ended and reopened at once
   * from this stream's cursor, so it resumes (`onOpen` says `resumed`) and the
   * node replays what the new filter missed or sends a reconcile frame.
   */
  setPrefixes(prefixes: readonly string[]): void {
    if (
      prefixes.length === this.prefixes.length &&
      prefixes.every((p, i) => p === this.prefixes[i])
    )
      return;
    this.prefixes = prefixes;
    if (this.connection) {
      this.reconnectNow = true;
      this.connection.abort();
    }
  }

  get running(): boolean {
    return this.abort !== null;
  }

  start(): void {
    if (this.abort) return;
    const abort = new AbortController();
    this.abort = abort;
    this.reconnectNow = false;
    void this.consume(abort.signal);
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }

  private async consume(signal: AbortSignal): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const backoff = new ReconnectBackoff({
      initialDelayMs: 1_000,
      maxDelayMs: 30_000,
      healthyAfterMs: 30_000,
    });
    const idleMs = this.options.idleMs ?? NODE_EVENT_STREAM_IDLE_MS;
    while (!signal.aborted) {
      const transport = this.options.transport();
      if (!transport) return;
      // One connection's lifetime: ended by the stream, by stop(), or by silence.
      const connection = new AbortController();
      this.connection = connection;
      const endConnection = () => connection.abort();
      signal.addEventListener("abort", endConnection, { once: true });
      let lastActivity = Date.now();
      let opened = false;
      const watchdog = setInterval(
        () => {
          if (Date.now() - lastActivity >= idleMs) connection.abort();
        },
        Math.max(1, Math.floor(idleMs / 3)),
      );
      (watchdog as { unref?: () => void }).unref?.();
      try {
        const url = new URL("/__orkestrator/events", transport.baseUrl);
        url.searchParams.set("events", this.prefixes.join(","));
        const resumed = this.state.cursor !== null;
        if (this.state.cursor) url.searchParams.set(GATEWAY_EVENT_CURSOR_PARAM, this.state.cursor);
        const response = await fetchImpl(url, {
          headers: {
            ...transport.headers,
            accept: "text/event-stream",
            ...(transport.localNetwork ? { "accept-encoding": "identity" } : {}),
          },
          redirect: "manual",
          signal: connection.signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`The node's event stream answered HTTP ${response.status}`);
        }
        backoff.connected();
        lastActivity = Date.now();
        opened = true;
        this.options.onOpen?.({ resumed });
        await readSseStream(
          response.body,
          connection.signal,
          (frame) => {
            if (!frame.data) return;
            const message = this.state.accept(frame.data, frame.id);
            if ((message.kind === "resync" || message.kind === "control") && message.connected) {
              this.options.onConnected?.(message.connected);
            }
            if (message.kind === "event") {
              this.options.onEvent(message.event, message.payload, message.payloadJson);
            } else if (message.kind === "resync") {
              this.options.onEvent(NATIVE_EVENT_STREAM_CONNECTED_EVENT, undefined);
            }
          },
          undefined,
          () => {
            lastActivity = Date.now();
          },
        );
      } catch {
        if (signal.aborted) return;
      } finally {
        if (this.connection === connection) this.connection = null;
        clearInterval(watchdog);
        signal.removeEventListener("abort", endConnection);
        if (opened) this.options.onClosed?.();
      }
      if (signal.aborted) return;
      if (this.reconnectNow) {
        this.reconnectNow = false;
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, backoff.nextDelayMs());
        (timer as { unref?: () => void }).unref?.();
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}
