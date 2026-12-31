import {
  relayOverflowed,
  relayPiped,
  relayTiming,
  relayUpstreamFailed,
  startRelayTiming,
} from "./relay-timing.js";
import { timingId } from "@orkestrator/protocol/open-timing";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { pipeline, Readable } from "node:stream";
import { isIP } from "node:net";
import { promisify } from "node:util";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
  gunzip,
} from "node:zlib";
import { portableDispatchRefusal } from "../portable-worker.js";

import {
  BACKEND_HELLO_PATH,
  MAX_CODED_INVOKE_BODY_RATIO,
  RELAY_CODED_INVOKE_HEADER,
} from "@orkestrator/protocol/backend-profile";
import {
  parseInvokeBatchBody,
  RELAY_INVOKE_BATCH_HEADER,
} from "@orkestrator/protocol/invoke-batch";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  TERMINAL_WEBSOCKET_PATH,
  TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER,
  TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH,
} from "@orkestrator/protocol/terminal-websocket";

/**
 * The relay fallback: a client that cannot reach a leaf directly sends its
 * leaf-workspace traffic to the command node under
 * `/__orkestrator/nodes/<nodeId>/__orkestrator/…`, authenticated with its ordinary
 * command-node credential. The command node forwards it over its own
 * verified link with the leaf's token, which the client never sees.
 *
 * Relayed paths are the client API only: hello, status, invoke, events,
 * terminal and the loopback preview proxies. A relayed invoke runs only a
 * command the caller's `admits` allows, the same allow-list as a client grant
 * (`admitsWorkspaceCommand`: `access: "workspace"` definitions only, failing
 * closed). The list is this command node's: a command a newer leaf added is
 * refused through the relay until the command node knows it too.
 *
 * `/status` is relayed so a relayed client's credential probe gets the leaf's
 * verdict on the forwarded credential (200 `{ ok: true }` or 401) instead of
 * a 404; it says nothing the hello does not. `/session` is not relayed: it
 * manages a cookie session, and a relayed client never holds the leaf's.
 */

export const NODE_RELAY_PREFIX = "/__orkestrator/nodes/";

const RELAYED_PATHS = [
  /^\/__orkestrator\/hello$/,
  /^\/__orkestrator\/status$/,
  /^\/__orkestrator\/invoke$/,
  /^\/__orkestrator\/events$/,
  /^\/__orkestrator\/terminal$/,
  /^\/__orkestrator\/proxy\/loopback\/\d+(?:\/.*)?$/,
];

/** Request headers never forwarded: the leaf gets the command node's own credential. */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "origin",
  "referer",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "x-orkestrator-controller",
  "x-orkestrator-node-link",
  "x-orkestrator-node-link-stable",
  TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER,
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  RELAY_CODED_INVOKE_HEADER,
  RELAY_INVOKE_BATCH_HEADER,
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  // Set again only for a body passed through as the leaf coded it
  // (`relayCodedBody`). Any other relayed body has been decoded, and repeating
  // the leaf's encoding over it makes the client fail to decode a plain body
  // (Z_DATA_ERROR, seen as "malformed JSON").
  "content-encoding",
  "access-control-allow-origin",
  "access-control-allow-credentials",
]);

const MAX_RELAYED_INVOKE_BYTES = 48 * 1024 * 1024;
/** Give an in-flight upload a bounded chance to finish before closing with 413. */
const MAX_REJECTED_UPLOAD_DRAIN_BYTES = 2 * 1024 * 1024;
const REJECTED_UPLOAD_DRAIN_MS = 250;
const RELAY_REQUEST_TOO_LARGE = "The relayed request is too large.";
/** The most a relayed response is held to be compressed whole (the gateway's own source bound). */
const MAX_RELAY_BUFFERED_BYTES = 48 * 1024 * 1024;
/** Too small to be worth holding back: `prepareCompressedBody` would leave it identity anyway. */
const MIN_RELAY_BUFFERED_BYTES = 1024;
/**
 * What is first reserved for a body the leaf sent coded, whose decoded size
 * is not known up front. The reservation grows to cover the decoded bytes, up to
 * {@link MAX_RELAY_BUFFERED_BYTES}; a body the budget cannot hold is sent
 * identity.
 */
const CODED_UPSTREAM_EXPANSION = 4;
const CODED_UPSTREAM_MIN_RESERVATION = 64 * 1024;
const MAX_RELAY_BUFFERED_CHUNKS = 4096;
/** A held body the leaf stops sending for this long is abandoned (502). */
const RELAY_BODY_IDLE_TIMEOUT_MS = 30_000;
const RELAY_WRITE_IDLE_TIMEOUT_MS = 30_000;
const RELAY_WRITE_CHUNK_BYTES = 64 * 1024;

export interface RelayTarget {
  baseUrl: string;
  headers: Record<string, string>;
  /**
   * The route to the node is this machine or its LAN ({@link isLocalNetworkHost};
   * not an SSH tunnel, a tailnet or the open internet). The node is then asked
   * for identity bytes: that hop is fast, and the node need not spend the CPU.
   */
  localNetwork?: boolean;
  /**
   * The node's hello advertises `coded-invoke-bodies`, so a client's gzip
   * invoke body is forwarded as it came. Otherwise the relay sends it decoded.
   */
  codedInvokeBodies?: boolean;
  /**
   * The node is a portable worker (its credential is a worker session). Every
   * relayed invoke entry passes `assertPortableDispatch` before the body is
   * forwarded, exactly as a node link's own request does.
   */
  portableWorker?: boolean;
}

/**
 * One streaming response to a relay client: identity, or gzip with a sync
 * flush per write so a frame is never held back waiting for the next one.
 */
export interface RelayEventSink {
  /** False when the caller should wait for {@link drained} before writing more. */
  write(chunk: Uint8Array | string): boolean;
  /** Bytes accepted but not yet handed to the socket, compressed or not. */
  readonly writableLength: number;
  readonly needsDrain: boolean;
  /** Resolves on the next drain, or when the response closes. */
  drained(): Promise<void>;
  end(): void;
  /**
   * Ends the response with what was written delivered, then lets it go: a
   * compressed sink waits for its codec to flush, but never longer than a
   * short grace, so a stalled client cannot hold the response.
   */
  close(): void;
  destroy(): void;
}

/**
 * How the relay answers its client (G-1 of the 2026-12-05 efficiency review):
 * the gateway's own negotiation and bounded compressors, injected so this
 * module stays free of gateway imports. Without one the relay sends identity,
 * as it always did.
 */
export interface RelayClientEncoder {
  prepareRequest(path: string, headers: Record<string, string>): void;
  prepareResponse(status: number, headers: Record<string, string>): void;
  /** Whether the client takes a coded body, so the leaf's may reach it undecoded. */
  readonly acceptsCoding: boolean;
  /**
   * Whether the client accepts a body in exactly the leaf's `coding`. When it
   * does, sets the headers that describe the untouched bytes. `streaming` is a
   * body with no declared length, which a gateway may be set to never code.
   */
  passThrough(coding: string, headers: Record<string, string>, streaming: boolean): boolean;
  /**
   * The same for a body the relay cannot decode (part of one, or a coding
   * unknown here), which can only go on as it is: every coding in `coding`
   * has to be one the client named or covered with `*`.
   */
  passThroughUndecodable(coding: string, headers: Record<string, string>): boolean;
  /** Marks negotiable responses with Vary and returns whether the client wants coding. */
  negotiateBody(contentType: string | null, headers: Record<string, string>): boolean;
  /** Reserves room for a held body. The returned release is idempotent. */
  reserveBody(bytes: number): { (): void; resize(bytes: number): boolean } | null;
  /** Sends a whole body, settling once its buffered bytes have been written or abandoned. */
  sendBody(
    response: ServerResponse,
    status: number,
    headers: Record<string, string>,
    body: Buffer,
    contentType: string | null,
  ): Promise<void>;
  /**
   * Writes the head of an event stream and returns its sink: gzip when the
   * client asked for it and a streaming compressor slot is free, identity
   * otherwise.
   */
  openEventStream(
    response: ServerResponse,
    status: number,
    headers: Record<string, string>,
  ): RelayEventSink;
  /**
   * Writes the head of a compressible body that declared no length, after
   * {@link negotiateBody} accepted it, and returns its sink: gzip with a sync
   * flush per write when a streaming compressor slot is free, identity
   * otherwise. Delivery stays incremental either way.
   */
  openBodyStream(
    response: ServerResponse,
    status: number,
    headers: Record<string, string>,
  ): RelayEventSink;
}

/** An identity sink over `response`; the caller has written the head. */
export function identityEventSink(response: ServerResponse): RelayEventSink {
  let drained: Promise<void> | null = null;
  return {
    write: (chunk) => response.write(chunk),
    get writableLength() {
      return response.writableLength;
    },
    get needsDrain() {
      return response.writableNeedDrain;
    },
    drained: () => {
      if (response.destroyed || response.writableEnded || !response.writableNeedDrain) {
        return Promise.resolve();
      }
      return (drained ??= new Promise<void>((resolve) => {
        const done = () => {
          response.off("drain", done);
          response.off("close", done);
          drained = null;
          resolve();
        };
        response.on("drain", done);
        response.on("close", done);
      }));
    },
    end: () => {
      if (!response.writableEnded) response.end();
    },
    close: () => {
      if (!response.writableEnded) response.end();
      response.destroy();
    },
    destroy: () => response.destroy(),
  };
}

export function openIdentityEventStream(
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
): RelayEventSink {
  response.writeHead(status, headers);
  response.flushHeaders();
  return identityEventSink(response);
}

const IPV4_LOCAL_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0x0a000000, 8], // 10.0.0.0/8
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local
];

/** Tailscale's IPv6 range, `fd7a:115c:a1e0::/48`, inside the unique local one. */
const TAILSCALE_IPV6_PREFIX = "fd7a:115c:a1e0:";

/**
 * A host on this machine or its LAN: loopback, private, link-local and unique
 * local addresses, and the `.local`, `.lan` and `.home.arpa` names. Anything
 * else is treated as a WAN hop, where the node's own compression is worth
 * keeping. That includes a tailnet (`100.64.0.0/10`, Tailscale's IPv6 range,
 * `.ts.net`): it is how two machines that are not on one LAN reach each other.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if ([".local", ".lan", ".home.arpa"].some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  const family = isIP(host);
  if (family === 4) {
    const value = host.split(".").reduce((total, part) => ((total << 8) | Number(part)) >>> 0, 0);
    return IPV4_LOCAL_RANGES.some(
      ([base, bits]) => (value & (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0)) >>> 0 === base,
    );
  }
  if (family === 6) {
    if (host === "::1") return true;
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (dotted) return isLocalNetworkHost(dotted[1]!);
    const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(host);
    if (mapped) {
      const upper = Number.parseInt(mapped[1]!, 16);
      const lower = Number.parseInt(mapped[2]!, 16);
      return isLocalNetworkHost([upper >>> 8, upper & 255, lower >>> 8, lower & 255].join("."));
    }
    if (host.startsWith(TAILSCALE_IPV6_PREFIX)) return false;
    const first = Number.parseInt(host.split(":")[0] || "0", 16);
    // fc00::/7 unique local, fe80::/10 link-local.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

export type RelayResolver = (nodeId: BackendId) => RelayTarget | null;

/** `/__orkestrator/nodes/<id>/<rest>` → `{ nodeId, path }`, or null. */
export function parseRelayPath(pathname: string): { nodeId: BackendId; path: string } | null {
  if (!pathname.startsWith(NODE_RELAY_PREFIX)) return null;
  const rest = pathname.slice(NODE_RELAY_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const nodeId = decodeURIComponent(rest.slice(0, slash));
  // The relay base is a prefix: `/__orkestrator/nodes/<id>/__orkestrator/invoke`
  // relays to the node's `/__orkestrator/invoke`, so clients join paths as usual.
  const path = rest.slice(slash);
  if (!isBackendId(nodeId)) return null;
  if (
    path !== TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH &&
    !RELAYED_PATHS.some((pattern) => pattern.test(path))
  )
    return null;
  return { nodeId, path };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function forwardedHeaders(request: IncomingMessage, target: RelayTarget): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  // On this machine or its LAN the leaf need not spend CPU on compression;
  // this node compresses the client hop.
  if (target.localNetwork) headers["accept-encoding"] = "identity";
  return { ...headers, ...target.headers };
}

const gunzipAsync = promisify(gunzip);

type DecodedInvokeBody =
  | { kind: "identity" | "coded"; body: Buffer }
  | { kind: "refused"; status: 400 | 413 | 415; error: string };

/**
 * The relay reads a relayed invoke's command to apply its allowlist, so a gzip
 * body (`coded-invoke-bodies`) is decoded here under the same bounds the
 * leaf's gateway applies: the relay's byte cap and the coded ratio.
 */
export async function decodeRelayedInvokeBody(
  request: IncomingMessage,
  body: Buffer,
): Promise<DecodedInvokeBody> {
  const header = request.headers["content-encoding"];
  const encoding = (Array.isArray(header) ? header.join(",") : (header ?? "")).trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return { kind: "identity", body };
  if (encoding !== "gzip") {
    return { kind: "refused", status: 415, error: "Unsupported request content encoding" };
  }
  try {
    const decoded = await gunzipAsync(body, {
      maxOutputLength: Math.min(
        MAX_RELAYED_INVOKE_BYTES,
        Math.max(1, body.byteLength) * MAX_CODED_INVOKE_BODY_RATIO,
      ),
    });
    return { kind: "coded", body: decoded };
  } catch (error) {
    return (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
      ? { kind: "refused", status: 413, error: RELAY_REQUEST_TOO_LARGE }
      : { kind: "refused", status: 400, error: "Malformed coded request body" };
  }
}

/**
 * The commands of a relayed invoke body: one for a single invoke, one per
 * entry for a batch (network-bytes 2037), so the allow-list applies to every
 * command the leaf would run. `undefined` for a body that is neither.
 */
export function relayedInvokeCommands(body: Buffer): string[] | undefined {
  return relayedInvokeEntries(body)?.map((entry) => entry.command);
}

/** Every command of a relayed invoke body, single or batched, with its arguments. */
export function relayedInvokeEntries(
  body: Buffer,
): { command: string; args: Record<string, unknown>; openId?: string }[] | undefined {
  const argsOf = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  try {
    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (Object.hasOwn(parsed, "batch")) {
      const batch = parseInvokeBatchBody(parsed);
      return "entries" in batch
        ? batch.entries.map((entry) => ({
            command: entry.command as string,
            args: argsOf(entry.args),
            ...(timingId(entry.openId) ? { openId: timingId(entry.openId) } : {}),
          }))
        : undefined;
    }
    return typeof parsed.command === "string"
      ? [
          {
            command: parsed.command,
            args: argsOf(parsed.args),
            ...(timingId(parsed.openId) ? { openId: timingId(parsed.openId) } : {}),
          },
        ]
      : undefined;
  } catch {
    return undefined;
  }
}

/** Validate the complete invoke object before applying the command allowlist. */
export function relayedInvokeCommand(body: Buffer): string | undefined {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { command?: unknown } | null;
    return parsed && typeof parsed === "object" && typeof parsed.command === "string"
      ? parsed.command
      : undefined;
  } catch {
    return undefined;
  }
}

function mediaType(contentType: string | null): string {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function parseLength(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  // Callers compare against small byte caps, so even an enormous declaration
  // that rounds or overflows Number is still recognized as oversized.
  return Number(value);
}

/** Retire bytes in bounded writes so a slow but progressing client can keep its reservation. */
export async function writeHeldRelayBytes(
  response: ServerResponse,
  bytes: Uint8Array,
): Promise<boolean> {
  for (let offset = 0; offset < bytes.byteLength; offset += RELAY_WRITE_CHUNK_BYTES) {
    if (response.destroyed) return false;
    const chunk = bytes.subarray(offset, offset + RELAY_WRITE_CHUNK_BYTES);
    const sent = await new Promise<boolean>((resolve, reject) => {
      const settle = (ok: boolean) => {
        clearTimeout(idle);
        response.off("close", closed);
        resolve(ok);
      };
      const closed = () => settle(false);
      const idle = setTimeout(() => {
        response.destroy();
        settle(false);
      }, RELAY_WRITE_IDLE_TIMEOUT_MS);
      idle.unref?.();
      response.once("close", closed);
      try {
        response.write(chunk, (error) => {
          if (error) response.destroy();
          settle(!error && !response.destroyed);
        });
      } catch (error) {
        clearTimeout(idle);
        response.off("close", closed);
        reject(error);
      }
    });
    if (!sent) return false;
  }
  return !response.destroyed;
}

/** Writes `body` into `sink`, honouring backpressure; false when the client went away. */
async function pump(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sink: RelayEventSink,
  signal: AbortSignal,
): Promise<boolean> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return true;
    if (signal.aborted) return false;
    if (value.byteLength > 0 && !sink.write(value)) {
      await sink.drained();
      if (signal.aborted) return false;
    }
  }
}

type HeldBody =
  | { kind: "complete"; body: Buffer }
  | {
      kind: "overflow";
      chunks: Array<Uint8Array | undefined>;
      nextChunk: Uint8Array | undefined;
    }
  | { kind: "failed" };

/**
 * Identity bodies fill the declared-size buffer. Coded bodies have no decoded
 * length, so retain chunks and charge both copies before coalescing them.
 */
async function holdBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initialLimit: number,
  coded: boolean,
  abort: AbortController,
  resize: (bytes: number) => boolean,
): Promise<HeldBody> {
  let limit = initialLimit;
  const destination = coded ? null : Buffer.allocUnsafe(initialLimit);
  const chunks: Array<Uint8Array | undefined> = [];
  let size = 0;
  const overflow = (nextChunk?: Uint8Array): HeldBody => ({
    kind: "overflow",
    chunks: destination && size ? [destination.subarray(0, size)] : chunks,
    nextChunk,
  });
  let idle: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (idle) idle.refresh();
    else {
      idle = setTimeout(() => abort.abort(), RELAY_BODY_IDLE_TIMEOUT_MS);
      idle.unref?.();
    }
  };
  try {
    for (;;) {
      arm();
      const { done, value } = await reader.read();
      if (done) {
        if (destination) return { kind: "complete", body: destination.subarray(0, size) };
        if (chunks.length <= 1) {
          const chunk = chunks[0];
          const body = chunk
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.alloc(0);
          return { kind: "complete", body };
        }
        if (!resize(size * 2)) return overflow();
        const body = Buffer.allocUnsafe(size);
        let offset = 0;
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index]!;
          body.set(chunk, offset);
          offset += chunk.byteLength;
          chunks[index] = undefined;
        }
        resize(size);
        return { kind: "complete", body };
      }
      if (value.byteLength === 0) continue;
      const needed = size + value.byteLength;
      if (chunks.length === MAX_RELAY_BUFFERED_CHUNKS) return overflow(value);
      if (needed > limit) {
        if (!coded || needed > MAX_RELAY_BUFFERED_BYTES || !resize(needed)) {
          return overflow(value);
        }
        limit = needed;
      }
      if (destination) destination.set(value, size);
      else chunks.push(value);
      size = needed;
    }
  } catch {
    return { kind: "failed" };
  } finally {
    if (idle) clearTimeout(idle);
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  if ((parseLength(request.headers["content-length"] ?? null) ?? 0) > limit) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open on an early exit so the 413 can reach the client.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Discard, within a byte and time budget, what the client already started sending. */
function drainRejectedUpload(request: IncomingMessage): Promise<void> {
  if (request.readableEnded || request.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let remaining = MAX_REJECTED_UPLOAD_DRAIN_BYTES;
    const drain = (chunk: Buffer) => {
      remaining -= chunk.byteLength;
      if (remaining <= 0) finish();
    };
    const finish = () => {
      clearTimeout(timer);
      request.pause();
      request.off("data", drain);
      request.off("end", finish);
      request.off("close", finish);
      request.off("error", finish);
      resolve();
    };
    const timer = setTimeout(finish, REJECTED_UPLOAD_DRAIN_MS);
    timer.unref?.();
    request.once("end", finish);
    request.once("close", finish);
    request.once("error", finish);
    request.on("data", drain);
    request.resume();
  });
}

/** Relay one HTTP request. Returns false when the path is not a relay path. */
export async function relayHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  resolve: RelayResolver,
  admits: (command: string) => boolean,
  fetchImpl: typeof fetch = fetch,
  encoder?: RelayClientEncoder,
): Promise<boolean> {
  const parsed = parseRelayPath(url.pathname);
  if (!parsed || parsed.path === TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH) return false;
  const target = resolve(parsed.nodeId);
  if (!target) {
    json(response, 503, { error: "That node is not connected to this command node." });
    return true;
  }
  const abort = new AbortController();
  response.once("close", () => abort.abort());
  if (response.destroyed) return true;

  let body: Buffer | undefined;
  let decodedForLeaf = false;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      body = await readBody(request, MAX_RELAYED_INVOKE_BYTES);
    } catch (error) {
      response.setHeader("connection", "close");
      json(response, 413, { error: error instanceof Error ? error.message : "Too large" });
      return true;
    }
    if (body === undefined) {
      await drainRejectedUpload(request);
      if (!response.destroyed) {
        response.setHeader("connection", "close");
        json(response, 413, { error: RELAY_REQUEST_TOO_LARGE });
      }
      return true;
    }
    if (parsed.path === "/__orkestrator/invoke") {
      const decoded = await decodeRelayedInvokeBody(request, body);
      if (abort.signal.aborted || response.destroyed) return true;
      if (decoded.kind === "refused") {
        json(response, decoded.status, { error: decoded.error });
        return true;
      }
      const entries = relayedInvokeEntries(decoded.body);
      if (entries === undefined) {
        json(response, 400, { error: "Expected a JSON command." });
        return true;
      }
      // A batch is refused whole when any entry is not admitted; the client
      // then sends each call alone, and only that one is refused.
      if (!entries.every((entry) => admits(entry.command))) {
        json(response, 403, { error: "That command cannot be relayed to another node." });
        return true;
      }
      // Checked on the decoded body, so a gzip body cannot hide an entry.
      if (target.portableWorker) {
        for (const entry of entries) {
          const refusal = portableDispatchRefusal(entry.command);
          if (refusal !== null) {
            json(response, 403, { error: refusal });
            return true;
          }
        }
      }
      startRelayTiming(response, entries, abort.signal);
      // A leaf that cannot decode the coded body gets the decoded one.
      if (decoded.kind === "coded" && !target.codedInvokeBodies) {
        body = decoded.body;
        decodedForLeaf = true;
      }
    }
  }
  const destination = new URL(parsed.path + url.search, target.baseUrl);
  const requestHeaders = forwardedHeaders(request, target);
  if (decodedForLeaf) delete requestHeaders["content-encoding"];
  encoder?.prepareRequest(parsed.path, requestHeaders);
  if (abort.signal.aborted || response.destroyed) return true;
  // The leaf saw the client's own `accept-encoding`, so what it codes can
  // usually be sent on as it is. A client that takes no coding gets the body
  // `fetch` decodes.
  const keepCoding = !target.localNetwork && (encoder?.acceptsCoding ?? false);
  let upstream: Response;
  try {
    upstream = await fetchImpl(destination, {
      ...(keepCoding ? { decompress: false } : {}),
      method: request.method ?? "GET",
      headers: requestHeaders,
      // A view over the bytes as read, never a copy of up to 48 MiB.
      ...(body
        ? {
            body: new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength),
          }
        : {}),
      redirect: "manual",
      signal: abort.signal,
    });
  } catch {
    relayUpstreamFailed(response);
    if (!response.headersSent && !response.destroyed) {
      json(response, 502, { error: "The node did not answer through the command node." });
    }
    return true;
  }
  if (abort.signal.aborted || response.destroyed) {
    await upstream.body?.cancel().catch(() => undefined);
    return true;
  }
  const timing = relayTiming(response);
  if (timing) timing.headersAt = performance.now();
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!DROPPED_RESPONSE_HEADERS.has(name)) headers[name] = value;
  });
  if (parsed.path === BACKEND_HELLO_PATH && upstream.ok) {
    headers[RELAY_CODED_INVOKE_HEADER] = "gzip";
    // This relay checks every entry of a batched invoke against its allow-list.
    headers[RELAY_INVOKE_BATCH_HEADER] = "1";
    headers["access-control-expose-headers"] =
      `${RELAY_CODED_INVOKE_HEADER}, ${RELAY_INVOKE_BATCH_HEADER}`;
  }
  encoder?.prepareResponse(upstream.status, headers);
  if (encoder && keepCoding && upstream.body) {
    const coding = upstream.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
    if (coding !== "" && coding !== "identity") {
      // Part of a coded body cannot be decoded on its own.
      const decode = upstream.status === 206 ? undefined : CONTENT_DECODERS.get(coding);
      const streaming = upstream.headers.get("content-length") === null;
      if (
        encoder.passThrough(coding, headers, streaming) ||
        (!decode && encoder.passThroughUndecodable(coding, headers))
      ) {
        await relayCodedBody(response, upstream, coding, headers, abort);
        return true;
      }
      if (!decode) {
        relayUpstreamFailed(response);
        await upstream.body.cancel().catch(() => undefined);
        if (!response.destroyed) {
          json(response, 502, {
            error: "The node answered in an encoding this client cannot read.",
          });
        }
        return true;
      }
      upstream = decodedResponse(upstream, decode);
    }
  }
  if (encoder && upstream.body) {
    const handled = await relayEncoded(
      request,
      response,
      parsed.path,
      upstream,
      headers,
      encoder,
      abort,
    );
    if (handled) return true;
  }
  relayPiped(response);
  response.writeHead(upstream.status, headers);
  if (!upstream.body) {
    response.end();
    return true;
  }
  const stream = Readable.fromWeb(
    upstream.body as unknown as import("node:stream/web").ReadableStream,
  );
  stream.on("error", () => response.destroy());
  response.once("close", () => stream.destroy());
  stream.pipe(response);
  return true;
}

const CONTENT_DECODERS: ReadonlyMap<string, () => Duplex> = new Map([
  ["gzip", () => createGunzip()],
  ["x-gzip", () => createGunzip()],
  ["deflate", () => createInflate()],
  ["br", () => createBrotliDecompress()],
  ["zstd", () => createZstdDecompress()],
]);

/**
 * A response whose body is decoded here, as `fetch` would have done: a
 * loopback application answered in a coding the client did not ask for.
 */
function decodedResponse(upstream: Response, decode: () => Duplex): Response {
  const decoded = pipeline(
    Readable.fromWeb(upstream.body as unknown as import("node:stream/web").ReadableStream),
    decode(),
    // The failure ends the decoded stream; its reader reports it.
    () => undefined,
  );
  return new Response(Readable.toWeb(decoded) as unknown as ReadableStream<Uint8Array>, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * Copies a body of declared length under the idle limits a held one has. A
 * leaf that stops sending aborts the upstream; a client that stops reading
 * loses its response, which aborts it too. False when either happened.
 */
async function pumpDeclaredBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  response: ServerResponse,
  abort: AbortController,
): Promise<boolean> {
  for (;;) {
    const idle = setTimeout(() => {
      relayUpstreamFailed(response);
      abort.abort();
    }, RELAY_BODY_IDLE_TIMEOUT_MS);
    idle.unref?.();
    const { done, value } = await reader.read().finally(() => clearTimeout(idle));
    if (abort.signal.aborted) return false;
    if (done) return true;
    if (!(await writeHeldRelayBytes(response, value))) return false;
  }
}

/**
 * The leaf's coded body as it came: no decode, no second encode and nothing
 * held. A coded event stream arrives sync-flushed per frame, so each chunk is
 * written on as it is read. Only a body with a declared length has idle
 * limits: a stream may be quiet for as long as it likes.
 */
async function relayCodedBody(
  response: ServerResponse,
  upstream: Response,
  coding: string,
  headers: Record<string, string>,
  abort: AbortController,
): Promise<void> {
  headers["content-encoding"] = coding;
  // With no decoding, the leaf's length is the length of these bytes.
  const length = upstream.headers.get("content-length");
  if (length !== null) headers["content-length"] = length;
  relayPiped(response, coding);
  const sink = openIdentityEventStream(response, upstream.status, headers);
  const reader = upstream.body!.getReader();
  const streaming =
    length === null || mediaType(upstream.headers.get("content-type")) === "text/event-stream";
  try {
    const whole = streaming
      ? await pump(reader, sink, abort.signal)
      : await pumpDeclaredBody(reader, response, abort);
    if (whole) sink.end();
    else sink.destroy();
  } catch {
    // The head is out: only a dropped connection says the body is incomplete.
    sink.destroy();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * The client hop of a relayed response the leaf did not code, or coded in a
 * way the client does not take, compressed for the client the way the gateway
 * compresses its own (G-1). The body is decoded and `content-encoding` was dropped, so every byte handled here is
 * identity and every encoding written is this node's own. Returns false when
 * the response is left to the plain identity pipe.
 */
async function relayEncoded(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  upstream: Response,
  headers: Record<string, string>,
  encoder: RelayClientEncoder,
  abort: AbortController,
): Promise<boolean> {
  const status = upstream.status;
  const contentType = upstream.headers.get("content-type");
  const noTransform = (upstream.headers.get("cache-control") ?? "")
    .toLowerCase()
    .split(",")
    .some((directive) => directive.trim() === "no-transform");
  if (
    request.method === "HEAD" ||
    status === 204 ||
    status === 206 ||
    status === 304 ||
    upstream.headers.has("content-range")
  ) {
    return false;
  }
  const body = upstream.body!;
  const timing = relayTiming(response);
  if (mediaType(contentType) === "text/event-stream") {
    if (timing) timing.mode = "stream";
    // The native gateway chooses its own stream coding and sets no-transform
    // for intermediaries. A loopback application's directive still applies.
    const sink =
      noTransform && path !== "/__orkestrator/events"
        ? openIdentityEventStream(response, status, headers)
        : encoder.openEventStream(response, status, headers);
    const reader = body.getReader();
    try {
      if (await pump(reader, sink, abort.signal)) sink.end();
    } catch {
      sink.destroy();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return true;
  }
  if (noTransform) return false;
  const declared = parseLength(upstream.headers.get("content-length"));
  // Some loopback origins send already-coded incremental bodies. An encoding
  // alone gives no evidence that the response is finite, so a body with no
  // length streams: gzip with a sync flush per chunk inside the streaming
  // slots (network-bytes ticket 2019), identity when none is free.
  if (declared === null) {
    if (!encoder.negotiateBody(contentType, headers)) return false;
    if (timing) timing.mode = "stream";
    const sink = encoder.openBodyStream(response, status, headers);
    const reader = body.getReader();
    try {
      if (await pump(reader, sink, abort.signal)) sink.end();
    } catch {
      sink.destroy();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return true;
  }
  if (declared > MAX_RELAY_BUFFERED_BYTES) return false;
  const leafEncoding = upstream.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  const coded = leafEncoding !== "" && leafEncoding !== "identity";
  const reservation = coded
    ? Math.min(
        MAX_RELAY_BUFFERED_BYTES,
        Math.max(CODED_UPSTREAM_MIN_RESERVATION, declared * CODED_UPSTREAM_EXPANSION),
      )
    : declared;
  if (reservation < MIN_RELAY_BUFFERED_BYTES || !encoder.negotiateBody(contentType, headers)) {
    return false;
  }
  const releaseHeld = encoder.reserveBody(reservation);
  if (!releaseHeld) return false;
  const reader = body.getReader();
  try {
    const held = await holdBody(reader, reservation, coded, abort, releaseHeld.resize);
    if (held.kind === "complete") {
      if (timing) timing.mode = "buffered";
      if (!response.destroyed) {
        await encoder.sendBody(response, status, headers, held.body, contentType);
      }
      return true;
    }
    if (held.kind === "failed") {
      // The leaf did not finish its body: that wait is the upstream's.
      if (timing) timing.upstreamFailed = true;
      // Nothing was written: the client gets an identity error, never a
      // coded header over a body the leaf did not finish.
      if (!response.headersSent && !response.destroyed) {
        json(response, 502, { error: "The node did not answer through the command node." });
      } else {
        response.destroy();
      }
      return true;
    }
    // Flush the bounded prefix, then give back its reservation before reading
    // more upstream data. Write callbacks also cover bytes queued below the
    // socket's backpressure threshold.
    if (abort.signal.aborted || response.destroyed) return true;
    relayOverflowed(
      response,
      held.chunks.reduce((total, chunk) => total + (chunk?.byteLength ?? 0), 0),
    );
    response.writeHead(status, headers);
    const sink = identityEventSink(response);
    for (let index = 0; index < held.chunks.length; index += 1) {
      if (abort.signal.aborted || response.destroyed) return true;
      const chunk = held.chunks[index]!;
      held.chunks[index] = undefined;
      if (!(await writeHeldRelayBytes(response, chunk))) return true;
    }
    releaseHeld();
    if (abort.signal.aborted || response.destroyed) return true;
    // The read that crossed the bound is the first ordinary streaming chunk.
    if (held.nextChunk) {
      const ready = sink.write(held.nextChunk);
      held.nextChunk = undefined;
      if (!ready) {
        await sink.drained();
        if (abort.signal.aborted || response.destroyed) return true;
      }
    }
    if (await pump(reader, sink, abort.signal)) sink.end();
    return true;
  } catch {
    if (!response.headersSent && !response.destroyed) {
      json(response, 502, { error: "The node did not answer through the command node." });
    } else {
      response.destroy();
    }
    return true;
  } finally {
    releaseHeld();
    await reader.cancel().catch(() => undefined);
  }
}

/** Relay a WebSocket upgrade (terminal). Returns false when the path is not a relay path. */
export function relayUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  resolve: RelayResolver,
): boolean {
  const parsed = parseRelayPath(url.pathname);
  if (!parsed) return false;
  const workspace = parsed.path === TERMINAL_WEBSOCKET_WORKSPACE_RELAY_PATH;
  if (!workspace && parsed.path !== TERMINAL_WEBSOCKET_PATH) return false;
  const grant = request.headers[TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER];
  if (workspace && (typeof grant !== "string" || !/^okg_[\w-]{16}\.[\w-]{43}$/.test(grant))) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return true;
  }
  const target = resolve(parsed.nodeId);
  if (!target) {
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    return true;
  }
  const destination = new URL(TERMINAL_WEBSOCKET_PATH + url.search, target.baseUrl);
  const client = destination.protocol === "https:" ? https : http;
  const headers = forwardedHeaders(request, target);
  const upstreamRequest = client.request(destination, {
    method: "GET",
    headers: {
      ...headers,
      // The leaf authorizes and watches this workspace grant itself. Even
      // an expired grant must never fall through to the node-link bearer.
      ...(workspace ? { authorization: `Bearer ${grant}` } : {}),
      // The leaf's terminal endpoint refuses an origin-less upgrade that
      // authenticates by header; this request comes from the leaf's own
      // command node, so it presents the leaf's own origin.
      origin: destination.origin,
      connection: "Upgrade",
      upgrade: request.headers.upgrade ?? "websocket",
    },
  });
  upstreamRequest.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${upstreamResponse.statusCode ?? 101} Switching Protocols`];
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (value === undefined || name === "set-cookie") continue;
      for (const entry of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${entry}`);
    }
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    const close = () => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    upstreamSocket.on("error", close);
    socket.on("error", close);
    upstreamSocket.on("close", close);
    socket.on("close", close);
  });
  upstreamRequest.on("response", (upstreamResponse) => {
    socket.end(
      `HTTP/1.1 ${upstreamResponse.statusCode ?? 502} Relay Refused\r\nConnection: close\r\n\r\n`,
    );
    upstreamResponse.resume();
  });
  upstreamRequest.on("error", () => {
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  upstreamRequest.end();
  return true;
}
