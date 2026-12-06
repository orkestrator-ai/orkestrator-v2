/**
 * Client side of the gateway's authoritative event stream, shared by the
 * browser gateway and the Electron main-process client.
 *
 * The gateway (`apps/backend/src/gateway-events.ts`) revisions every
 * authoritative event and keeps a bounded replay ring. A client that echoes the
 * last `id` it saw gets the missed frames replayed on reconnect; one whose
 * cursor fell outside the ring gets `gateway.reconcile-required` instead. This
 * module owns the client half of that contract so every transport recovers the
 * same way:
 *
 * - SSE framing, with an explicit per-frame byte bound.
 * - Cursor tracking, including the `gateway.cursor` frames that advance a
 *   filtered subscription past events it never received.
 * - Deciding when consumers must refetch: once for the first fresh connection
 *   and again for every explicit reconciliation, but not for a replayed
 *   reconnect, which has already delivered everything that was missed.
 * - Keeping replay control frames and the synthesized connected event out of
 *   ordinary listeners, so a server frame can never impersonate the transport.
 */

import {
  PUSH_STREAM_STATE_EVENT,
  parsePushStreamOffer,
  type PushStreamOffer,
} from "./push-events.js";

/**
 * Synthesized by the client transport, never sent by the gateway. Consumers
 * listening for it must refetch authoritative state: it fires for a fresh
 * connection and whenever replay could not cover a disconnect.
 */
export const NATIVE_EVENT_STREAM_CONNECTED_EVENT = "native-event-stream-connected";
/** Desktop terminals recover output outside the authoritative replay ring on every open. */
export const TERMINAL_EVENT_STREAM_CONNECTED_EVENT = "terminal-event-stream-connected";
export const GATEWAY_CONNECTED_EVENT = "gateway.connected";
export const GATEWAY_RECONCILE_REQUIRED_EVENT = "gateway.reconcile-required";
export const GATEWAY_CURSOR_EVENT = "gateway.cursor";
/**
 * The first frame of a terminal-only stream from a backend that can change
 * the stream's filter in place: `{ streamId }`, the id that
 * `set_terminal_stream_events` names (G-2). A backend that cannot never sends
 * it, so its client keeps replacing the stream to change the filter.
 */
export const GATEWAY_TERMINAL_STREAM_EVENT = "gateway.terminal-stream";
/**
 * Query parameter saying the `includeEvents` names of a terminal-only stream
 * are exact event names, so the gateway matches them with a set lookup
 * instead of a prefix scan.
 */
export const GATEWAY_INCLUDE_EVENTS_EXACT_PARAM = "includeEventsExact";
/**
 * Replaces the event names of an open terminal-only stream (G-2). Its
 * contract is `contract/domains/system/terminal-stream-events.ts`.
 */
export const SET_TERMINAL_STREAM_EVENTS_COMMAND = "set_terminal_stream_events";
/** At most this many event names on one terminal stream. */
export const MAX_TERMINAL_STREAM_EVENTS = 1024;
/** At most this many characters in one terminal stream event name. */
export const MAX_TERMINAL_STREAM_EVENT_NAME_LENGTH = 512;
export type SetTerminalStreamEventsResult =
  | { status: "applied" }
  | { status: "stale" }
  | { status: "refused"; reason: "unknown-stream" | "invalid" | "unavailable" };
/** Query parameter a fetch-based client uses to resume from its cursor. */
export const GATEWAY_EVENT_CURSOR_PARAM = "since";
/**
 * Query parameter asking for keepalives an `EventSource` can see. It never
 * surfaces the gateway's `: keepalive` comment, so it asks for this named event
 * instead. A named event skips `onmessage`, and a gateway that ignores the
 * parameter just never sends it, which tells the client not to expect any.
 */
export const GATEWAY_KEEPALIVE_EVENTS_PARAM = "keepaliveEvents";
export const GATEWAY_KEEPALIVE_EVENT = "gateway.keepalive";
/**
 * Query parameter saying how a stream wants relayed node events. `per-node`: not
 * on this stream at all, because the client reads them on their own filtered
 * stream. Clients still send it, but the gateway no longer reads it: a main
 * stream never carries relayed events (the old shared-name `legacy` delivery
 * was retired with legacy support on 2026-11-14, to-do 8108 (retired)).
 */
export const GATEWAY_RELAYED_EVENTS_PARAM = "relayedEvents";
export type GatewayRelayedEventsMode = "per-node";
/**
 * A link that drops with no answer (a tailnet peer that vanished) never errors
 * an open stream: the socket waits on TCP for many minutes. A stream the gateway
 * has said nothing on for two keepalives (`KEEPALIVE_MS`, 25 s) and some slack is
 * treated as lost, and a connection attempt that gets no answer is given up on
 * sooner, so a link that returns is found again promptly.
 */
export const GATEWAY_STREAM_SILENCE_LIMIT_MS = 60_000;
export const GATEWAY_STREAM_CONNECT_TIMEOUT_MS = 20_000;
/**
 * Matches the gateway's per-client hard buffer (`SSE_CLIENT_HARD_BUFFER_BYTES`)
 * so a legitimate snapshot is never refused, while a peer that never ends a
 * frame cannot grow client memory without bound.
 */
export const MAX_GATEWAY_EVENT_FRAME_BYTES = 8 * 1024 * 1024;

export interface SseFrame {
  data: string | null;
  id: string | null;
  /** The frame's `event:` field, present only when the block names one. */
  event?: string;
}

/**
 * What a `gateway.connected` frame told the client about its new connection.
 * `push` is the push layer's offer for this connection (`push-events.ts`), or
 * `null` from a backend that does not offer it.
 */
export interface GatewayConnectedInfo {
  push: PushStreamOffer | null;
}

export type GatewayStreamMessage =
  | {
      kind: "event";
      event: string;
      payload: unknown;
      /**
       * The payload's own JSON text, sliced from the frame, when the frame is
       * exactly `{"event":<event>,"payload":<payload>}` (what a gateway
       * writes). A relay that forwards the payload unchanged splices it
       * instead of serialising the parsed value again (G-11).
       */
      payloadJson?: string;
    }
  /** Consumers must refetch authoritative state. */
  | { kind: "resync"; connected?: GatewayConnectedInfo }
  /** A transport frame that must not reach ordinary listeners. */
  | { kind: "control"; connected?: GatewayConnectedInfo }
  | { kind: "malformed" };

export class GatewayEventFrameTooLargeError extends Error {
  constructor(maxFrameBytes: number) {
    super(`Gateway event stream frame exceeded the ${maxFrameBytes}-byte limit`);
    this.name = "GatewayEventFrameTooLargeError";
  }
}

/** True for frames only the transport may act on. */
export function isGatewayTransportEvent(event: string): boolean {
  return (
    event === GATEWAY_CONNECTED_EVENT ||
    event === PUSH_STREAM_STATE_EVENT ||
    event === GATEWAY_RECONCILE_REQUIRED_EVENT ||
    event === GATEWAY_CURSOR_EVENT ||
    event === GATEWAY_TERMINAL_STREAM_EVENT ||
    event === NATIVE_EVENT_STREAM_CONNECTED_EVENT ||
    event === TERMINAL_EVENT_STREAM_CONNECTED_EVENT
  );
}

/**
 * Parses one SSE block. The last `id:` and `event:` lines win; `data:` lines
 * join with `\n`. Lines end at `\n` or `\r\n`.
 *
 * One pass over the block, slicing each field straight out of it (G-9): a
 * gateway frame is usually a single `data:` line, and that costs one slice
 * rather than a split, filter, map and join per frame. A multi-line frame
 * takes the same loop; its result is the same as splitting the block.
 */
export function parseSseBlock(block: string): SseFrame {
  let data: string | null = null;
  let id: string | null = null;
  let event: string | undefined;
  let start = 0;
  const length = block.length;
  while (start <= length) {
    let end = block.indexOf("\n", start);
    const next = end === -1 ? length + 1 : end + 1;
    if (end === -1) end = length;
    else if (end > start && block.charCodeAt(end - 1) === 13) end -= 1;
    // Only `data:`, `id:` and `event:` lines matter; each check reads the
    // block in place, so a comment or unknown field allocates nothing.
    if (block.startsWith("data:", start)) {
      const value = block.slice(start + 5, end).trimStart();
      data = data === null ? value : `${data}\n${value}`;
    } else if (block.startsWith("id:", start)) {
      id = block.slice(start + 3, end).trimStart();
    } else if (block.startsWith("event:", start)) {
      event = block.slice(start + 6, end).trimStart();
    }
    start = next;
  }
  return {
    data: data || null,
    id,
    ...(event ? { event } : {}),
  };
}

/** Parses a frame's `data` as a gateway `{ event, payload }` envelope. */
export function parseGatewayEventData(data: string): { event: string; payload: unknown } | null {
  const parsed = parseGatewayEventObject(data);
  return parsed ? { event: parsed.event as string, payload: parsed.payload } : null;
}

function parseGatewayEventObject(data: string): { event?: unknown; payload?: unknown } | null {
  let parsed: { event?: unknown; payload?: unknown };
  try {
    parsed = JSON.parse(data) as { event?: unknown; payload?: unknown };
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.event !== "string") return null;
  return parsed;
}

/**
 * The payload's JSON text inside `data`, without serialising anything: only
 * for a frame of exactly two keys written as `{"event":<event>,"payload":…}`
 * with nothing after the payload but the closing brace. `parsed` is `data`
 * already parsed. Its key count rules out distinct extra keys. The raw slice
 * must also contain a single value, since parsing collapses repeated keys.
 */
export function gatewayPayloadJson(
  data: string,
  parsed: { event?: unknown; payload?: unknown },
): string | undefined {
  if (typeof parsed.event !== "string" || parsed.payload === undefined) return undefined;
  if (Object.keys(parsed).length !== 2) return undefined;
  const prefix = `{"event":${JSON.stringify(parsed.event)},"payload":`;
  if (!data.startsWith(prefix) || !data.endsWith("}")) return undefined;
  const payload = data.slice(prefix.length, -1);
  // The replay writer puts this text on a single SSE data line. The input
  // has already passed JSON.parse, so a top-level comma starts another member.
  if (/[\r\n]/.test(payload)) return undefined;
  let depth = 0;
  let inString = false;
  for (let index = 0; index < payload.length; index++) {
    const char = payload[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
    } else if (char === "," && depth === 0) {
      return undefined;
    }
  }
  return payload;
}

const serializedJson = new WeakMap<object, string>();

/**
 * Remembers `json` as the JSON text of `value`, which the caller built so
 * that `JSON.stringify(value)` gives the same document. A writer that
 * serialises `value` (the gateway's replay ring) uses the text instead.
 */
export function withSerializedJson<T extends object>(value: T, json: string): T {
  serializedJson.set(value, json);
  return value;
}

/** `value`'s remembered JSON text ({@link withSerializedJson}), if any. */
export function serializedJsonOf(value: unknown): string | undefined {
  return value !== null && typeof value === "object" ? serializedJson.get(value) : undefined;
}

/** The longest boundary, `\r\n\r\n`, can leave this much of itself in one chunk. */
const MAX_SPLIT_BOUNDARY_PREFIX = 3;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** UTF-8 length without allocating an encoded copy; stops once past `limit`. */
function utf8Bytes(value: string, limit = Number.POSITIVE_INFINITY): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (isHighSurrogate(code) && isLowSurrogate(value.charCodeAt(index + 1))) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

/**
 * A UTF-16 code unit never encodes to fewer than one byte or more than three,
 * so most checks are answered from `length` alone.
 */
function exceedsUtf8Bytes(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) return true;
  if (value.length * 3 <= maxBytes) return false;
  return utf8Bytes(value, maxBytes) > maxBytes;
}

/** Incremental SSE framing over decoded text chunks, with a per-frame bound. */
export class SseFrameDecoder {
  /**
   * The incomplete frame, joined only once a boundary arrives. Scanning or
   * measuring the whole of it per chunk would make a large frame quadratic.
   */
  private chunks: string[] = [];
  private pendingLength = 0;
  private pendingBytes = 0;
  /** The pending text's end, enough to find a boundary a chunk split. */
  private tail = "";

  constructor(private readonly maxFrameBytes = MAX_GATEWAY_EVENT_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
      throw new RangeError("maxFrameBytes must be a positive integer");
    }
  }

  /** Returns every frame the chunk completed; throws once a frame is too large. */
  push(chunk: string): SseFrame[] {
    if (!/\r?\n\r?\n/.test(this.tail + chunk)) {
      this.pendingBytes += utf8Bytes(chunk);
      // A surrogate pair split by the chunk counted as two lone units of 3.
      if (isHighSurrogate(this.tail.charCodeAt(this.tail.length - 1))) {
        if (isLowSurrogate(chunk.charCodeAt(0))) this.pendingBytes -= 2;
      }
      this.chunks.push(chunk);
      this.pendingLength += chunk.length;
      this.tail = (this.tail + chunk).slice(-MAX_SPLIT_BOUNDARY_PREFIX);
      if (this.pendingBytes > this.maxFrameBytes) {
        throw new GatewayEventFrameTooLargeError(this.maxFrameBytes);
      }
      return [];
    }

    const text = this.chunks.join("") + chunk;
    const boundary = /\r?\n\r?\n/g;
    // Anything earlier was already searched and held no boundary.
    boundary.lastIndex = this.pendingLength - this.tail.length;
    const frames: SseFrame[] = [];
    let start = 0;
    for (let match = boundary.exec(text); match; match = boundary.exec(text)) {
      const block = text.slice(start, match.index);
      start = match.index + match[0].length;
      if (exceedsUtf8Bytes(block, this.maxFrameBytes)) {
        throw new GatewayEventFrameTooLargeError(this.maxFrameBytes);
      }
      frames.push(parseSseBlock(block));
    }
    const remainder = text.slice(start);
    this.chunks = remainder ? [remainder] : [];
    this.pendingLength = remainder.length;
    this.pendingBytes = utf8Bytes(remainder);
    this.tail = remainder.slice(-MAX_SPLIT_BOUNDARY_PREFIX);
    if (this.pendingBytes > this.maxFrameBytes) {
      throw new GatewayEventFrameTooLargeError(this.maxFrameBytes);
    }
    return frames;
  }
}

/**
 * Reads one SSE response body to its end, handing every complete frame to
 * `onFrame`. The reader is always cancelled, including after a throw from
 * `onFrame` or an oversized frame. Aborting `signal` also ends a read that is
 * waiting on a silent connection, which the transport may never error.
 * `onChunk` sees every chunk, keepalive comments included, for liveness.
 */
export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onFrame: (frame: SseFrame) => void,
  maxFrameBytes = MAX_GATEWAY_EVENT_FRAME_BYTES,
  onChunk?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames = new SseFrameDecoder(maxFrameBytes);
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      onChunk?.();
      const text = decoder.decode(value, { stream: !done });
      for (const frame of frames.push(text)) {
        if (signal.aborted) return;
        onFrame(frame);
      }
      if (done) break;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Cursor and recovery state for one client's authoritative stream. It outlives
 * individual connections: create one per logical subscription and feed it
 * every frame from every connection in order.
 */
export class GatewayEventStreamState {
  private cursorValue: string | null = null;
  private announced = false;

  /**
   * `payloadJson`: also hand back each event's payload text
   * ({@link gatewayPayloadJson}), for a relay that forwards it unchanged.
   */
  constructor(private readonly options: { payloadJson?: boolean } = {}) {}

  /** The newest cursor to resume from, or null before the first frame. */
  get cursor(): string | null {
    return this.cursorValue;
  }

  /** Classifies one frame of the authoritative stream and advances the cursor. */
  accept(data: string, id: string | null): GatewayStreamMessage {
    const parsed = parseGatewayEventObject(data) as { event: string; payload?: unknown } | null;
    if (!parsed) return { kind: "malformed" };
    // An empty id is "no id", not a reset: echoing it would make the gateway
    // treat this client as fresh and skip the replay it is owed.
    if (id) this.cursorValue = id;

    if (parsed.event === GATEWAY_CURSOR_EVENT) return { kind: "control" };
    if (parsed.event === GATEWAY_RECONCILE_REQUIRED_EVENT) {
      this.announced = true;
      return { kind: "resync" };
    }
    if (parsed.event === GATEWAY_CONNECTED_EVENT) {
      // Only the first fresh connection is news. A later connection either
      // replayed what it missed or is followed by an explicit reconcile frame.
      const status =
        parsed.payload && typeof parsed.payload === "object" && "status" in parsed.payload
          ? (parsed.payload as { status?: unknown }).status
          : null;
      const connected: GatewayConnectedInfo = { push: parsePushStreamOffer(parsed.payload) };
      if (status === "fresh" && !this.announced) {
        this.announced = true;
        return { kind: "resync", connected };
      }
      return { kind: "control", connected };
    }
    if (
      parsed.event === NATIVE_EVENT_STREAM_CONNECTED_EVENT ||
      parsed.event === TERMINAL_EVENT_STREAM_CONNECTED_EVENT ||
      parsed.event === PUSH_STREAM_STATE_EVENT
    )
      return { kind: "control" };
    const payloadJson = this.options.payloadJson ? gatewayPayloadJson(data, parsed) : undefined;
    return {
      kind: "event",
      event: parsed.event,
      payload: parsed.payload,
      ...(payloadJson !== undefined ? { payloadJson } : {}),
    };
  }
}
