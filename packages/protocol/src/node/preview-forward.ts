/**
 * Streaming full-origin forwarding shared by the backend's published-origin
 * proxy and Electron's local ingress. The caller supplies an authorized
 * upstream connection; this module owns request/response streaming, byte and
 * time bounds, cancellation, and safe failure reporting. The one retry it makes
 * is a safe, bodyless request whose reused idle connection turned out to be
 * closed before any response arrived (RFC 9112 §9.3.1).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Transform, type Duplex, type Readable } from "node:stream";

import {
  downstreamResponseHeaders,
  pairsFromRaw,
  requestHeaderViolation,
  upstreamRequestHeaders,
  type PreviewHeaderPolicy,
} from "../preview-header-policy.js";
import {
  headerValues,
  http1Request,
  isValidRequestTarget,
  PreviewHttp1Error,
  type HeaderList,
} from "./preview-http1.js";
import {
  PREVIEW_LIMITS,
  previewError,
  previewErrorFromUnknown,
  previewFailure,
  type PreviewErrorCategory,
} from "../preview-services.js";

export interface PreviewForwardLimits {
  headersTimeoutMs: number;
  bodyIdleTimeoutMs: number;
  uploadMaxBytes: number;
  downloadMaxBytes: number;
  headerMaxBytes: number;
  headerMaxFields: number;
}

export const DEFAULT_PREVIEW_FORWARD_LIMITS: PreviewForwardLimits = {
  headersTimeoutMs: PREVIEW_LIMITS.responseHeadersTimeoutMs,
  bodyIdleTimeoutMs: PREVIEW_LIMITS.bodyIdleTimeoutMs,
  uploadMaxBytes: PREVIEW_LIMITS.uploadMaxBytes,
  downloadMaxBytes: PREVIEW_LIMITS.downloadMaxBytes,
  headerMaxBytes: PREVIEW_LIMITS.headerMaxBytes,
  headerMaxFields: PREVIEW_LIMITS.headerMaxFields,
};

export interface PreviewForwardResult {
  outcome: "completed" | "client-aborted" | "failed" | "rejected";
  category?: PreviewErrorCategory;
  status?: number;
  bytesUp: number;
  bytesDown: number;
  /** From the start of the upstream connect to the upstream response head. */
  firstByteMs?: number;
}

export interface PreviewForwardHooks {
  /** Open an authorized upstream connection. Throw a PreviewServiceError to fail safely. */
  connect(signal: AbortSignal): Promise<Duplex>;
  /**
   * An authorized idle connection kept by `reuse`, or null for a fresh one.
   * Asked only for safe methods without a body, which can be retried on a
   * fresh connection if the idle one was closed by the application.
   */
  takeIdle?(signal: AbortSignal): Promise<Duplex | null>;
  /** Called when a request is resent because its idle connection was closed. */
  onStaleRetry?(): void;
  /** Called once at upstream response-head arrival, before streaming the body. */
  onFirstByte?(milliseconds: number): void;
  /** Register the in-flight exchange for revocation; returns a release. */
  track?(close: () => void): () => void;
  /**
   * Accept an upstream connection back for reuse after a cleanly framed
   * response. When absent, every exchange uses a fresh connection.
   */
  reuse?(socket: Duplex): void;
  /** Adjust the request headers sent upstream, after the header policy. */
  upstreamHeaders?(headers: HeaderList): HeaderList;
  /**
   * Called once with the response head, before anything is written. It may
   * edit `head.headers`. A buffered owner makes the forwarder collect a body
   * of exactly the declared length, within `downloadMaxBytes`, and hand it to
   * the owner to write. An encoded owner has the body streamed through its
   * `encoder` after the head is written as the hook left it. Either owner is
   * released once, when the exchange settles.
   */
  responseHead?(head: PreviewResponseHead): PreviewResponseOwner | null;
}

export interface PreviewResponseHead {
  method: string;
  status: number;
  /** Downstream headers after the header policy; the hook may edit them. */
  headers: Record<string, string | string[]>;
  /** The upstream's single valid `content-length`, or null. */
  contentLength: number | null;
}

export interface PreviewBufferedResponse {
  /** Write the whole response (head and body) from the complete upstream body. */
  write(response: ServerResponse, status: number, body: Buffer): Promise<void>;
  release(): void;
}

export interface PreviewEncodedResponse {
  /** Codes the body as it streams; what it emits is written downstream. */
  encoder: Transform;
  release(): void;
}

export type PreviewResponseOwner = PreviewBufferedResponse | PreviewEncodedResponse;

function declaredContentLength(headers: HeaderList): number | null {
  const values = headerValues(headers, "content-length");
  if (values.length !== 1 || !/^(?:0|[1-9]\d*)$/.test(values[0]!.trim())) return null;
  const parsed = Number(values[0]!.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const STATUS: Partial<Record<PreviewErrorCategory, number>> = {
  "invalid-request": 400,
  "access-expired": 401,
  forbidden: 403,
  "not-found": 404,
  "generation-changed": 409,
  "capacity-exceeded": 503,
  "environment-stopped": 503,
  "target-unmapped": 502,
  "target-unverified": 502,
  "connection-refused": 502,
  "dns-failed": 502,
  "tls-failed": 502,
  "connect-timeout": 504,
  "headers-timeout": 504,
  unsupported: 501,
  "backend-unavailable": 502,
  internal: 502,
};

export function previewErrorStatus(category: PreviewErrorCategory): number {
  return STATUS[category] ?? 502;
}

export const PREVIEW_ERROR_HEADER = "x-orkestrator-preview-error";

/** Methods that may be resent after a reused connection closed unanswered. */
const RETRYABLE_ON_STALE_CONNECTION = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A reused connection the application had already closed fails before any
 * response: EOF, a reset, or a write after the peer went away.
 */
function closedBeforeResponse(error: unknown): boolean {
  if (error instanceof PreviewHttp1Error) return error.code === "connection-closed";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

function categoryOf(error: unknown): PreviewErrorCategory {
  if (error instanceof PreviewHttp1Error) {
    if (error.code === "headers-timeout" || error.code === "body-timeout") return "headers-timeout";
    if (error.code === "invalid-request") return "invalid-request";
    return "internal";
  }
  return previewErrorFromUnknown(error)?.category ?? "internal";
}

/** Write a safe error before any response bytes; never after headers. */
export function writePreviewError(
  response: ServerResponse,
  category: PreviewErrorCategory,
  message?: string,
): void {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  const body = `${message ?? previewError(category).message}\n`;
  response.writeHead(previewErrorStatus(category), {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    [PREVIEW_ERROR_HEADER]: category,
    ...(category === "capacity-exceeded" ? { "retry-after": "2" } : {}),
  });
  response.end(body);
}

function requestBodyLength(headers: HeaderList): { hasBody: boolean; length: number | null } {
  const lengths = headerValues(headers, "content-length");
  const chunked = headerValues(headers, "transfer-encoding").some((value) =>
    /chunked/i.test(value),
  );
  if (chunked) return { hasBody: true, length: null };
  if (lengths.length) {
    const length = Number(lengths[0]);
    return { hasBody: length > 0, length: Number.isSafeInteger(length) ? length : null };
  }
  return { hasBody: false, length: null };
}

function counter(limit: number, onBytes: (bytes: number) => void): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      onBytes(chunk.length);
      if (total > limit) {
        callback(
          Object.assign(new Error("Upload exceeds the preview limit"), {
            previewCategory: "capacity-exceeded",
          }),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Forward one HTTP request to an authorized upstream and stream the response
 * back unchanged (apart from the header policy), unless `hooks.responseHead`
 * takes a body with a declared length to write itself (the backend compresses
 * one there). Failures before the response
 * starts return a stable safe error; failures after headers destroy the
 * connection rather than writing an error into an HTML or file stream.
 */
export async function forwardPreviewRequest(
  request: IncomingMessage,
  response: ServerResponse,
  policy: PreviewHeaderPolicy,
  limits: PreviewForwardLimits,
  hooks: PreviewForwardHooks,
): Promise<PreviewForwardResult> {
  const method = (request.method ?? "GET").toUpperCase();
  const result: PreviewForwardResult = { outcome: "completed", bytesUp: 0, bytesDown: 0 };
  if (method === "CONNECT" || method === "TRACE") {
    writePreviewError(response, "invalid-request", "Method not supported through the preview.");
    return { ...result, outcome: "rejected", category: "invalid-request", status: 405 };
  }
  const violation = requestHeaderViolation(request.rawHeaders, {
    headerMaxBytes: limits.headerMaxBytes,
    headerMaxFields: limits.headerMaxFields,
  });
  const path = request.url ?? "/";
  if (violation || !isValidRequestTarget(path) || path.startsWith("//")) {
    writePreviewError(response, "invalid-request");
    return { ...result, outcome: "rejected", category: "invalid-request", status: 400 };
  }

  const controller = new AbortController();
  let finished = false;
  let upstream: Duplex | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  const abort = () => {
    if (finished) return;
    if (result.outcome === "completed") result.outcome = "client-aborted";
    controller.abort();
    upstream?.destroy();
  };
  request.once("aborted", abort);
  response.once("close", () => {
    if (!response.writableFinished) abort();
  });
  let owner: PreviewResponseOwner | null = null;
  const release = hooks.track?.(() => {
    result.outcome = "failed";
    result.category = "access-expired";
    controller.abort();
    upstream?.destroy();
    if (!response.headersSent) writePreviewError(response, "access-expired");
    else response.destroy();
  });

  try {
    const started = Date.now();
    const incoming = pairsFromRaw(request.rawHeaders);
    const { hasBody, length } = requestBodyLength(incoming);
    const retryable = !hasBody && RETRYABLE_ON_STALE_CONNECTION.has(method);
    let pooled = retryable && hooks.takeIdle ? await hooks.takeIdle(controller.signal) : null;
    upstream = pooled ?? (await hooks.connect(controller.signal));
    if (controller.signal.aborted) throw previewFailure("access-expired");
    let uploadFailure: PreviewErrorCategory | null = null;
    const body = hasBody
      ? request
          .pipe(counter(limits.uploadMaxBytes, (bytes) => (result.bytesUp += bytes)))
          .on("error", (error: Error) => {
            uploadFailure =
              (error as { previewCategory?: PreviewErrorCategory }).previewCategory ?? "internal";
            controller.abort();
            upstream?.destroy();
          })
      : null;
    if (length !== null && length > limits.uploadMaxBytes) {
      throw Object.assign(new Error("Upload exceeds the preview limit"), {
        previewCategory: "capacity-exceeded",
      });
    }
    const exchange = (socket: Duplex) => {
      if (socket.listenerCount("error") === 0) socket.on("error", () => undefined);
      return http1Request(socket, {
        method,
        path,
        headers: hooks.upstreamHeaders
          ? hooks.upstreamHeaders(upstreamRequestHeaders(incoming, policy))
          : upstreamRequestHeaders(incoming, policy),
        body,
        bodyLength: length,
        headersTimeoutMs: limits.headersTimeoutMs,
        bodyIdleTimeoutMs: limits.bodyIdleTimeoutMs,
        maxHeaderBytes: limits.headerMaxBytes,
        maxHeaderFields: limits.headerMaxFields,
        signal: controller.signal,
        keepAlive: Boolean(hooks.reuse),
        onReusable: (socket) => {
          // The pool may hand this socket to another exchange immediately.
          // Cancellation of this downstream response no longer owns it.
          if (upstream === socket) upstream = null;
          hooks.reuse?.(socket);
        },
      });
    };
    const upstreamResponse = await exchange(upstream)
      .catch(async (error: unknown) => {
        // A reused connection the application had closed: nothing was answered
        // and a safe bodyless request has nothing to replay, so send it once
        // more on a fresh connection.
        if (!pooled || controller.signal.aborted || !closedBeforeResponse(error)) throw error;
        pooled = null;
        hooks.onStaleRetry?.();
        const fresh = await hooks.connect(controller.signal);
        upstream = fresh;
        if (controller.signal.aborted) throw previewFailure("access-expired");
        return exchange(fresh);
      })
      .catch((error: unknown) => {
        if (uploadFailure)
          throw Object.assign(new Error("upload failed"), { previewCategory: uploadFailure });
        throw error;
      });
    result.firstByteMs = Date.now() - started;
    hooks.onFirstByte?.(result.firstByteMs);
    const { headers } = downstreamResponseHeaders(upstreamResponse.headers, policy);
    const contentType = String(headers["content-type"] ?? "");
    const streaming = /^text\/event-stream/i.test(contentType);
    result.status = upstreamResponse.statusCode;
    const contentLength = declaredContentLength(upstreamResponse.headers);
    owner =
      hooks.responseHead?.({
        method,
        status: upstreamResponse.statusCode,
        headers,
        contentLength,
      }) ?? null;
    let collected: Buffer | null = null;
    const encoder = owner && "encoder" in owner ? owner.encoder : null;
    if (owner && !encoder) {
      try {
        if (contentLength === null || contentLength > limits.downloadMaxBytes) throw new Error();
        collected = Buffer.allocUnsafe(contentLength);
      } catch {
        // Unbounded or refused: stream the body as it is.
        owner.release();
        owner = null;
      }
    }
    if (!collected) {
      response.writeHead(
        upstreamResponse.statusCode,
        upstreamResponse.statusMessage || undefined,
        headers,
      );
      response.flushHeaders?.();
    }

    let bufferedBodyComplete = false;
    await new Promise<void>((resolve) => {
      const bodyStream = upstreamResponse.body;
      const resetIdle = () => {
        if (streaming) return; // Long-lived event streams are bounded by the access lease instead.
        if (idle) {
          idle.refresh();
          return;
        }
        idle = setTimeout(() => {
          result.outcome = "failed";
          result.category = "headers-timeout";
          bodyStream.destroy();
          response.destroy();
          resolve();
        }, limits.bodyIdleTimeoutMs);
      };
      resetIdle();
      bodyStream.on("data", (chunk: Buffer) => {
        result.bytesDown += chunk.length;
        if (!streaming && result.bytesDown > limits.downloadMaxBytes) {
          result.outcome = "failed";
          result.category = "capacity-exceeded";
          bodyStream.destroy();
          response.destroy();
          resolve();
          return;
        }
        resetIdle();
        if (encoder) {
          if (!encoder.write(chunk)) {
            bodyStream.pause();
            encoder.once("drain", () => bodyStream.resume());
          }
          return;
        }
        if (collected) {
          if (result.bytesDown > collected.byteLength) {
            // More than the upstream declared: never hand on a guessed body.
            result.outcome = "failed";
            result.category = "internal";
            bodyStream.destroy();
            response.destroy();
            resolve();
            return;
          }
          chunk.copy(collected, result.bytesDown - chunk.length);
          return;
        }
        if (!response.write(chunk)) {
          bodyStream.pause();
          response.once("drain", () => bodyStream.resume());
        }
      });
      if (encoder) {
        encoder.on("data", (coded: Buffer) => {
          if (!response.write(coded)) {
            encoder.pause();
            response.once("drain", () => encoder.resume());
          }
        });
        encoder.once("end", () => {
          response.end();
          resolve();
        });
        encoder.once("error", () => {
          result.outcome = "failed";
          result.category ??= "internal";
          bodyStream.destroy();
          response.destroy();
          resolve();
        });
      }
      bodyStream.once("end", () => {
        if (encoder) {
          encoder.end();
          return;
        }
        if (!collected || !owner || !("write" in owner)) {
          response.end();
          resolve();
          return;
        }
        if (result.bytesDown !== collected.byteLength) {
          result.outcome = "failed";
          result.category = "internal";
          response.destroy();
          resolve();
          return;
        }
        if (idle) clearTimeout(idle);
        bufferedBodyComplete = true;
        resolve();
      });
      bodyStream.once("error", () => {
        if (result.outcome === "completed") {
          result.outcome = controller.signal.aborted ? "client-aborted" : "failed";
          result.category ??= "internal";
        }
        response.destroy();
        resolve();
      });
      response.once("close", () => {
        bodyStream.destroy();
        encoder?.destroy();
        resolve();
      });
    });
    if (bufferedBodyComplete && collected && owner && "write" in owner && !response.destroyed) {
      // Observe settlement before the writer can queue output. A disconnect
      // settles the response, but the codec can still hold the input.
      const settled = Promise.withResolvers<void>();
      response.once("finish", settled.resolve);
      response.once("close", settled.resolve);
      try {
        await owner.write(response, upstreamResponse.statusCode, collected);
        await settled.promise;
      } catch {
        if (result.outcome !== "client-aborted") {
          result.outcome = "failed";
          result.category ??= "internal";
        }
        response.destroy();
        if (response.writableEnded) await settled.promise;
      } finally {
        response.off("finish", settled.resolve);
        response.off("close", settled.resolve);
      }
    }
    return result;
  } catch (error) {
    const category =
      (error as { previewCategory?: PreviewErrorCategory }).previewCategory ?? categoryOf(error);
    if (result.outcome !== "client-aborted") {
      result.outcome = "failed";
      result.category = category;
      result.status = previewErrorStatus(category);
      writePreviewError(
        response,
        category,
        category === "capacity-exceeded" ? "The request exceeds the preview limits." : undefined,
      );
    }
    return result;
  } finally {
    finished = true;
    if (idle) clearTimeout(idle);
    request.off("aborted", abort);
    upstream?.destroy();
    owner?.release();
    release?.();
  }
}

/** Write a raw HTTP error on a socket that has not been upgraded. */
export function rejectPreviewUpgrade(
  socket: Duplex,
  category: PreviewErrorCategory,
  message?: string,
): void {
  if (socket.destroyed) return;
  const status = previewErrorStatus(category);
  const body = `${message ?? previewError(category).message}\n`;
  socket.end(
    `HTTP/1.1 ${status} Preview Error\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\n${PREVIEW_ERROR_HEADER}: ${category}\r\nconnection: close\r\n\r\n${body}`,
  );
  setTimeout(() => socket.destroy(), 1_000).unref?.();
}

const UPGRADE_REFUSAL_MAX_BYTES = 64 * 1024;

/**
 * Collect a non-101 upgrade answer's body (truncated at 64 KiB) for relaying.
 * The whole read is bounded by `timeoutMs` and ends when `signal` aborts, so a
 * stalled upstream cannot pin the caller's admission slot.
 */
function readUpgradeRefusal(
  body: Readable,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      body.off("data", onData);
      body.off("end", onEnd);
      if (error) {
        body.destroy();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > UPGRADE_REFUSAL_MAX_BYTES) {
        body.destroy();
        settle(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => settle(null);
    const onAbort = () => settle(new PreviewHttp1Error("aborted", "Client closed"));
    const timer = setTimeout(
      () => settle(new PreviewHttp1Error("body-timeout", "Upstream refusal body stalled")),
      timeoutMs,
    );
    body.on("error", (error: Error) => settle(error));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    body.on("data", onData);
    body.once("end", onEnd);
  });
}

export interface PreviewUpgradeResult {
  outcome: "open" | "rejected" | "failed";
  category?: PreviewErrorCategory;
  /** Resolves when the upgraded connection has closed on both legs. */
  closed: Promise<void>;
}

/**
 * Forward a WebSocket upgrade as a transparent byte tunnel after validating
 * the handshake. The application's subprotocols, extensions, binary frames,
 * and close semantics pass end to end; nothing is replayed after a disconnect.
 */
export async function forwardPreviewUpgrade(
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
  policy: PreviewHeaderPolicy,
  limits: PreviewForwardLimits,
  hooks: PreviewForwardHooks,
): Promise<PreviewUpgradeResult> {
  const done = Promise.resolve();
  const incoming = pairsFromRaw(request.rawHeaders);
  const upgrade = headerValues(incoming, "upgrade")[0]?.toLowerCase();
  const path = request.url ?? "/";
  if (
    request.method !== "GET" ||
    upgrade !== "websocket" ||
    !isValidRequestTarget(path) ||
    path.startsWith("//") ||
    requestHeaderViolation(request.rawHeaders, limits)
  ) {
    rejectPreviewUpgrade(client, "invalid-request");
    return { outcome: "rejected", category: "invalid-request", closed: done };
  }
  const offered = headerValues(incoming, "sec-websocket-protocol")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const controller = new AbortController();
  const clientClosed = () => controller.abort();
  client.once("close", clientClosed);
  client.on("error", () => undefined);
  let upstream: Duplex | null = null;
  let release: (() => void) | undefined;
  try {
    upstream = await hooks.connect(controller.signal);
    upstream.on("error", () => undefined);
    const answer = await http1Request(upstream, {
      method: "GET",
      path,
      headers: upstreamRequestHeaders(incoming, policy, { upgrade: true }),
      headersTimeoutMs: limits.headersTimeoutMs,
      maxHeaderBytes: limits.headerMaxBytes,
      maxHeaderFields: limits.headerMaxFields,
      signal: controller.signal,
      upgrade: true,
    });
    if (answer.statusCode !== 101) {
      const { headers } = downstreamResponseHeaders(answer.headers, policy);
      // The client-close abort stays armed until the refusal body has been read.
      const body = await readUpgradeRefusal(
        answer.body,
        limits.bodyIdleTimeoutMs,
        controller.signal,
      );
      client.off("close", clientClosed);
      const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
      for (const [name, value] of Object.entries(headers)) {
        if (name === "content-length") continue;
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      lines.push(`content-length: ${body.length}`, "connection: close");
      client.end(Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), body]));
      upstream.destroy();
      return { outcome: "rejected", closed: done };
    }
    client.off("close", clientClosed);
    const selected = headerValues(answer.headers, "sec-websocket-protocol")[0];
    if (selected !== undefined && !offered.includes(selected)) {
      upstream.destroy();
      rejectPreviewUpgrade(
        client,
        "internal",
        "The application selected a subprotocol the page did not offer.",
      );
      return { outcome: "failed", category: "internal", closed: done };
    }
    const { headers } = downstreamResponseHeaders(answer.headers, policy, { upgrade: true });
    const lines = ["HTTP/1.1 101 Switching Protocols"];
    for (const [name, value] of Object.entries(headers)) {
      for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
    }
    if (client.destroyed) {
      upstream.destroy();
      return { outcome: "failed", category: "internal", closed: done };
    }
    client.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (answer.upgradeHead?.length) client.write(answer.upgradeHead);
    if (head.length) upstream.write(head);
    const up = upstream;
    const closed = new Promise<void>((resolve) => {
      let open = 2;
      const closeBoth = () => {
        client.destroy();
        up.destroy();
      };
      const onClose = () => {
        closeBoth();
        open -= 1;
        if (open <= 0) {
          release?.();
          resolve();
        }
      };
      client.once("close", onClose);
      up.once("close", onClose);
      release = hooks.track?.(closeBoth);
    });
    client.pipe(up);
    up.pipe(client);
    up.resume();
    return { outcome: "open", closed };
  } catch (error) {
    client.off("close", clientClosed);
    upstream?.destroy();
    release?.();
    const category = categoryOf(error);
    rejectPreviewUpgrade(client, category);
    return { outcome: "failed", category, closed: done };
  }
}
