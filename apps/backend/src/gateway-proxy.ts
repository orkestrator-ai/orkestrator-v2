import type { GatewayContext } from "./gateway-context.js";
import {
  DESIGN_FRAME_DOCUMENT,
  STATIC_HTML_FRAME_DOCUMENT,
  GATEWAY_DESIGN_FRAME_CONTENT_SECURITY_POLICY,
  GATEWAY_RENDERER_CONTENT_SECURITY_POLICY,
} from "@orkestrator/protocol/renderer-content-security-policy";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { pipeline, type Readable } from "node:stream";
import path from "node:path";
import type { Gzip } from "node:zlib";
import {
  IMMUTABLE_ASSET_CACHE_CONTROL,
  REVALIDATED_DOCUMENT_CACHE_CONTROL,
  createStreamingGzip,
  MAX_STATIC_FALLBACK_SOURCE_BYTES,
  normalizeContentEncoding,
  headerValueToString,
  mimeType,
  negotiateEncoding,
  appendHeadersVary,
  isCompressibleContentType,
  isCompressibleStaticContentType,
  isImmutableHashedAsset,
  httpDateFromMtimeMs,
  etagForStaticVariant,
  staticEncodingQuality,
  preferredStaticCompressionEncodings,
  compressedStaticSiblingPath,
  ifNoneMatchMatches,
  ifModifiedSinceMatches,
  isDynamicCompressionSizeEligible,
  dynamicProxyCompressionBufferBudget,
  allocateBufferedProxySource,
  canAppendToProxySourceBuffer,
  shouldAbandonBufferedProxyBody,
  releaseReservationOnResponseSettled,
  compressStaticFileWithinLimits,
  responseCompressionContexts,
  prepareCompressedBody,
  jsonResponse,
  textResponse,
  sanitizeTargetRequestHeaders,
  sanitizeProxyResponseHeaders,
  canTransformProxyRepresentation,
  parseStrictContentLengthHeader,
  stripCodedContentHeaders,
  stripTransformedRepresentationHeaders,
} from "./gateway-internals.js";
import type { StaticCompressionEncoding, StaticContentEncoding } from "./gateway-internals.js";
import { createLogger } from "@orkestrator/protocol/logger";

import {
  derivedProxyEtag,
  mapIfNoneMatchForUpstream,
  restoreDerivedEtag,
} from "./gateway-proxy-etag.js";

const log = createLogger("gateway");

/** Only the renderer's own documents carry a policy; a worker script has its own. */
function staticDocumentContentSecurityPolicy(root: string, filePath: string): string | null {
  const relativePath = path.relative(root, filePath).toLowerCase();
  if (relativePath === "index.html") return GATEWAY_RENDERER_CONTENT_SECURITY_POLICY;
  if (relativePath === DESIGN_FRAME_DOCUMENT || relativePath === STATIC_HTML_FRAME_DOCUMENT)
    return GATEWAY_DESIGN_FRAME_CONTENT_SECURITY_POLICY;
  return null;
}

/**
 * The on-the-fly variant a revalidation already holds, found without compressing.
 * Only the source file's identity goes into these tags, so a match costs a string
 * comparison. A holder keeps valid bytes for its tag even if compressing again
 * would now fail or choose another coding. `*` names no variant, so the answer's
 * coding is not known until the normal path has run.
 */
function heldStaticFallbackEncoding(
  ifNoneMatch: string | string[] | undefined,
  source: { mtimeMs: number; size: number },
  encodings: StaticCompressionEncoding[],
  identityAcceptable: boolean,
): StaticContentEncoding | null {
  const value = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  // With no encoding to try, or a source over the cap, compressing is a no-op.
  if (!value || encodings.length === 0 || source.size > MAX_STATIC_FALLBACK_SOURCE_BYTES) {
    return null;
  }
  if (value.split(",").some((entry) => entry.trim() === "*")) return null;
  const variants: StaticContentEncoding[] = identityAcceptable
    ? [...encodings, "identity"]
    : encodings;
  return (
    variants.find((encoding) =>
      ifNoneMatchMatches(value, etagForStaticVariant(source.mtimeMs, source.size, encoding)),
    ) ?? null
  );
}

export function createSseGzipCompressor(): Gzip {
  // No `finishFlush`: a proxied stream can end cleanly when its upstream does,
  // and it needs the gzip trailer then. Without one a strict decoder (`fetch`
  // outside a browser, for one) fails the whole response at the end of the body.
  return createStreamingGzip();
}

export function startProxiedEventStreamGzip(options: {
  proxyResponse: Readable;
  response: ServerResponse;
  responseStatus: number;
  responseHeaders: OutgoingHttpHeaders;
  recordSourceBytes: (bytes: number) => void;
  recordEncodedBytes: (bytes: number) => void;
  recordFailure: () => void;
  releaseLease: () => void;
  onError: (error: Error) => void;
  onFinish: () => void;
  compressor?: Gzip;
  /** A weak tag derived for the coded stream (`derivedProxyEtag`), kept after stripping. */
  etag?: string | null;
}): Gzip {
  const compressor = options.compressor ?? createSseGzipCompressor();
  try {
    delete options.responseHeaders["content-length"];
    stripTransformedRepresentationHeaders(options.responseHeaders);
    if (options.etag) options.responseHeaders.etag = options.etag;
    options.responseHeaders["content-encoding"] = "gzip";
    options.response.writeHead(options.responseStatus, options.responseHeaders);
    // The compressor emits nothing until the first upstream frame.
    options.response.flushHeaders();
  } catch (error) {
    compressor.destroy();
    throw error;
  }
  options.proxyResponse.on("data", (chunk: Buffer) => options.recordSourceBytes(chunk.byteLength));
  compressor.on("data", (chunk: Buffer) => options.recordEncodedBytes(chunk.byteLength));
  // Codec faults only. Client disconnects destroy the response and finish the
  // pipeline with a non-null error; those must not look like compression
  // failures.
  compressor.once("error", () => options.recordFailure());
  const destroyCompressor = () => {
    options.releaseLease();
    compressor.destroy();
  };
  options.response.once("close", destroyCompressor);
  pipeline(options.proxyResponse, compressor, options.response, (error) => {
    options.response.removeListener("close", destroyCompressor);
    options.releaseLease();
    if (error) {
      options.onError(error);
      return;
    }
    options.onFinish();
  });
  return compressor;
}

/** The reverse proxy to loopback targets and the static renderer. */
export class GatewayProxy {
  constructor(private readonly ctx: GatewayContext) {}

  async proxyToTarget(
    request: IncomingMessage,
    response: ServerResponse,
    target: URL,
    proxyPrefix?: string,
    stripOrigin = false,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      let activeProxyResponse: IncomingMessage | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        // Keep-alive sockets outlive individual requests; drop this
        // request's disconnect handler so they do not accumulate.
        request.socket.removeListener("close", cancelProxyForDisconnect);
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        if (!response.headersSent) {
          jsonResponse(response, 502, { error: error.message });
        } else {
          response.destroy(error);
        }
        finish();
      };
      const targetHeaders = sanitizeTargetRequestHeaders(request.headers, target, stripOrigin);
      // The gateway owns representation negotiation on the remote-facing hop.
      // Keeping the loopback hop decoded prevents double compression.
      targetHeaders["accept-encoding"] = "identity";
      // Tags this gateway derived for transformed bytes go upstream as the
      // upstream's own tags, so the application can still answer 304.
      const preconditions = mapIfNoneMatchForUpstream(targetHeaders);
      const proxyRequest = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: request.method,
          headers: targetHeaders,
        },
        (proxyResponse) => {
          activeProxyResponse = proxyResponse;
          const responseHeaders = sanitizeProxyResponseHeaders(
            proxyResponse.headers,
            target,
            proxyPrefix,
          );
          const responseStatus = proxyResponse.statusCode ?? 502;
          if (responseStatus === 304) restoreDerivedEtag(responseHeaders, preconditions);
          const contentRange = headerValueToString(proxyResponse.headers["content-range"]);
          const transformableRepresentation = canTransformProxyRepresentation(
            request.method,
            responseStatus,
            contentRange,
          );
          const compressionContext = responseCompressionContexts.get(response);
          const upstreamContentEncoding = headerValueToString(
            proxyResponse.headers["content-encoding"],
          );
          const upstreamIsIdentity =
            normalizeContentEncoding(upstreamContentEncoding) === "identity";
          const contentType = headerValueToString(proxyResponse.headers["content-type"]);
          const cacheControl = headerValueToString(proxyResponse.headers["cache-control"]);
          const transformAllowed = !cacheControl
            ?.toLowerCase()
            .split(",")
            .some((directive) => directive.trim() === "no-transform");
          const isEventStream =
            contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
          const contentLengthValue = headerValueToString(proxyResponse.headers["content-length"]);
          const contentLength = parseStrictContentLengthHeader(contentLengthValue);
          const canTransform =
            upstreamIsIdentity &&
            transformAllowed &&
            compressionContext?.mode !== undefined &&
            compressionContext.mode !== "off";
          const canTransformBody = canTransform && transformableRepresentation;
          const bodylessMetadataCouldDescribeCodedBytes =
            canTransform &&
            (request.method === "HEAD" || responseStatus === 304) &&
            !isEventStream &&
            isCompressibleContentType(contentType) &&
            contentLength !== null &&
            isDynamicCompressionSizeEligible(contentLength) &&
            negotiateEncoding(compressionContext.acceptEncoding) !== "identity";
          if (bodylessMetadataCouldDescribeCodedBytes) {
            // Nothing is transformed here, so the response keeps the metadata that
            // describes the identity representation its retained Content-Length
            // already describes — including `ETag`, which RFC 9110 requires a 304
            // to carry, and `Accept-Ranges`, because ranged GETs are passed
            // through untransformed (see canTransformProxyRepresentation). Only
            // the content-coded digests are dropped: a corresponding GET may
            // select a coded representation those values cannot describe.
            stripCodedContentHeaders(responseHeaders);
          }

          if (canTransformBody && isEventStream && compressionContext.mode === "on") {
            appendHeadersVary(responseHeaders, "Accept-Encoding");
            if (
              negotiateEncoding(compressionContext.acceptEncoding, ["gzip", "identity"]) === "gzip"
            ) {
              const releaseStreamingCompression =
                this.ctx.metrics.tryStartStreamingCompression("proxied");
              if (!releaseStreamingCompression) {
                // Compression is optional. Preserve a usable identity stream
                // when every bounded zlib slot is occupied.
              } else {
                try {
                  startProxiedEventStreamGzip({
                    proxyResponse,
                    response,
                    responseStatus,
                    responseHeaders,
                    recordSourceBytes: (bytes) =>
                      this.ctx.metrics.recordStreamingCompressionSourceBytes(bytes),
                    recordEncodedBytes: (bytes) =>
                      this.ctx.metrics.recordStreamingCompressionEncodedBytes(bytes),
                    recordFailure: () => this.ctx.metrics.recordStreamingCompressionFailure(),
                    releaseLease: releaseStreamingCompression,
                    onError: (error) => {
                      proxyRequest.destroy(error);
                      fail(error);
                    },
                    onFinish: finish,
                  });
                } catch (error) {
                  const streamError =
                    error instanceof Error
                      ? error
                      : new Error("Unable to initialize SSE compression");
                  releaseStreamingCompression();
                  this.ctx.metrics.recordStreamingCompressionFailure();
                  proxyRequest.destroy(streamError);
                  fail(streamError);
                  return;
                }
                return;
              }
            }
          }

          // A compressible body with no declared length cannot be buffered
          // against the budget, so it streams: gzip with a sync flush per
          // chunk inside the streaming slots, identity when none is free
          // (network-bytes ticket 2019). Each chunk is delivered as it arrives.
          if (
            canTransformBody &&
            !isEventStream &&
            compressionContext.mode === "on" &&
            isCompressibleContentType(contentType) &&
            contentLength === null &&
            negotiateEncoding(compressionContext.acceptEncoding, ["gzip", "identity"]) === "gzip"
          ) {
            const releaseStreamingCompression =
              this.ctx.metrics.tryStartStreamingCompression("unsized-body");
            if (releaseStreamingCompression) {
              appendHeadersVary(responseHeaders, "Accept-Encoding");
              try {
                startProxiedEventStreamGzip({
                  proxyResponse,
                  response,
                  responseStatus,
                  responseHeaders,
                  etag: derivedProxyEtag(responseHeaders.etag, "gzip"),
                  recordSourceBytes: (bytes) =>
                    this.ctx.metrics.recordStreamingCompressionSourceBytes(bytes),
                  recordEncodedBytes: (bytes) =>
                    this.ctx.metrics.recordStreamingCompressionEncodedBytes(bytes),
                  recordFailure: () => this.ctx.metrics.recordStreamingCompressionFailure(),
                  releaseLease: releaseStreamingCompression,
                  onError: (error) => {
                    proxyRequest.destroy(error);
                    fail(error);
                  },
                  onFinish: finish,
                });
              } catch (error) {
                releaseStreamingCompression();
                this.ctx.metrics.recordStreamingCompressionFailure();
                const streamError =
                  error instanceof Error ? error : new Error("Unable to start body compression");
                proxyRequest.destroy(streamError);
                fail(streamError);
              }
              return;
            }
          }

          const shouldBufferBody =
            canTransformBody &&
            !isEventStream &&
            isCompressibleContentType(contentType) &&
            contentLength !== null &&
            isDynamicCompressionSizeEligible(contentLength);

          if (canTransform && !isEventStream && isCompressibleContentType(contentType)) {
            appendHeadersVary(responseHeaders, "Accept-Encoding");
          }

          const releaseBufferReservation = shouldBufferBody
            ? dynamicProxyCompressionBufferBudget.tryReserve(contentLength!)
            : null;
          if (releaseBufferReservation) {
            // The declared length is validated before admission, and the aggregate
            // budget is reserved before allocating. A single contiguous source
            // buffer avoids retaining a chunk list and then duplicating it with
            // Buffer.concat while the codec is running.
            const sourceBuffer = allocateBufferedProxySource(contentLength!);
            if (!sourceBuffer) {
              releaseBufferReservation();
              proxyResponse.destroy();
              fail(
                new Error(`Could not allocate ${contentLength!} bytes for the proxied response`),
              );
              return;
            }
            let bytes = 0;
            let bodySettled = false;
            let reservationReleased = false;
            let reservationOwnedByResponse = false;
            let idleTimer: ReturnType<typeof setTimeout> | null = null;
            const clearIdleTimer = () => {
              if (!idleTimer) return;
              clearTimeout(idleTimer);
              idleTimer = null;
            };
            const releaseReservation = () => {
              if (reservationReleased) return;
              reservationReleased = true;
              releaseBufferReservation();
            };
            const releaseWhileBuffering = () => {
              if (bodySettled) return;
              bodySettled = true;
              clearIdleTimer();
              releaseReservation();
            };
            response.once("close", releaseWhileBuffering);
            const abortBody = (error: Error) => {
              if (bodySettled) return;
              bodySettled = true;
              clearIdleTimer();
              response.removeListener("close", releaseWhileBuffering);
              releaseReservation();
              proxyResponse.destroy();
              fail(error);
            };
            // Reset on every chunk: a slow upstream is fine, a silent one is not.
            // Without this the reservation would be held until the downstream
            // client gave up, starving every other proxied response of a slot.
            const idleTimeoutMs = this.ctx.proxyBodyIdleTimeoutMs;
            const armIdleTimer = () => {
              if (idleTimer) {
                idleTimer.refresh();
                return;
              }
              idleTimer = setTimeout(() => {
                idleTimer = null;
                abortBody(new Error(`Proxied response stalled for ${idleTimeoutMs} ms`));
              }, idleTimeoutMs);
              idleTimer.unref?.();
            };
            armIdleTimer();
            proxyResponse.on("data", (chunk: Buffer | string) => {
              if (bodySettled) return;
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (
                !canAppendToProxySourceBuffer(bytes, buffer.byteLength, sourceBuffer.byteLength)
              ) {
                abortBody(
                  new Error(
                    `Proxied response exceeded its declared ${sourceBuffer.byteLength} bytes`,
                  ),
                );
                return;
              }
              buffer.copy(sourceBuffer, bytes);
              bytes += buffer.byteLength;
              armIdleTimer();
            });
            proxyResponse.once("end", () => {
              if (bodySettled) return;
              bodySettled = true;
              clearIdleTimer();
              response.removeListener("close", releaseWhileBuffering);
              if (
                shouldAbandonBufferedProxyBody(reservationReleased, settled, response.destroyed)
              ) {
                releaseReservation();
                // Nothing downstream is left to write to, so resolve the proxy
                // promise here rather than depending on a close event that may
                // already have been consumed.
                finish();
                return;
              }
              const source = sourceBuffer.subarray(0, bytes);
              void prepareCompressedBody(
                source,
                contentType,
                compressionContext,
                upstreamContentEncoding,
              )
                .then((prepared) => {
                  if (settled || response.destroyed) {
                    // The client left while the codec ran. The upstream has already
                    // ended, so settle here instead of waiting on a close event.
                    finish();
                    return;
                  }
                  responseHeaders["content-length"] = prepared.body.byteLength;
                  if (prepared.encoding === "identity") {
                    delete responseHeaders["content-encoding"];
                  } else {
                    responseHeaders["content-encoding"] = prepared.encoding;
                    const etag = derivedProxyEtag(responseHeaders.etag, prepared.encoding);
                    stripTransformedRepresentationHeaders(responseHeaders);
                    if (etag) responseHeaders.etag = etag;
                  }
                  reservationOwnedByResponse = true;
                  releaseReservationOnResponseSettled(response, releaseReservation);
                  response.writeHead(responseStatus, responseHeaders);
                  response.end(prepared.body);
                  finish();
                })
                .catch((error: unknown) => {
                  fail(error instanceof Error ? error : new Error(String(error)));
                })
                .finally(() => {
                  if (!reservationOwnedByResponse) releaseReservation();
                });
            });
            proxyResponse.once("error", (error) => abortBody(error));
            proxyResponse.once("aborted", () =>
              abortBody(new Error("Proxied response was aborted")),
            );
            return;
          }

          response.writeHead(responseStatus, responseHeaders);
          // A quiet event stream has no first write to carry the headers, and a
          // client waiting on them cannot tell an open stream from a dead link.
          if (isEventStream) response.flushHeaders();
          pipeline(proxyResponse, response, (error) => {
            if (error) {
              proxyRequest.destroy(error);
              fail(error);
              return;
            }
            finish();
          });
        },
      );
      this.ctx.proxyRequests.add(proxyRequest);
      proxyRequest.once("close", () => {
        this.ctx.proxyRequests.delete(proxyRequest);
      });

      proxyRequest.once("error", fail);

      const cancelProxyForDisconnect = () => {
        if (!settled && !response.writableFinished) {
          const disconnectError = new Error("Proxy client disconnected");
          log.debug("proxy.client-disconnected");
          // Settle first: destroying the response re-enters this handler via
          // its own "close" event, and a throwing destroy must not leave the
          // proxy promise dangling.
          finish();
          // Bun clears the socket when the upstream response has already closed.
          activeProxyResponse?.socket?.destroy(disconnectError);
          activeProxyResponse?.destroy(disconnectError);
          // A finished exchange keeps this reference after its socket returns to
          // the keep-alive pool, where another request may already be using it.
          if (!proxyRequest.destroyed) proxyRequest.socket?.destroy(disconnectError);
          proxyRequest.destroy(disconnectError);
          response.destroy(disconnectError);
        }
      };
      // "close" fires for premature client disconnects as well as normal
      // completion; the settled/writableFinished guard makes the latter a
      // no-op. The socket listener is required (response "close" alone is not
      // reliably emitted on abrupt disconnects) and is removed in finish().
      request.socket.once("close", cancelProxyForDisconnect);
      response.once("close", cancelProxyForDisconnect);

      // Piping an already-ended request stream suppresses client-socket
      // close events under Bun, which would leave disconnected proxy
      // requests streaming forever; only pipe when a body can exist.
      const hasRequestBody =
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined;
      if (hasRequestBody) {
        request.pipe(proxyRequest);
      } else {
        proxyRequest.end();
      }
    });
  }

  async serveStatic(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    allowCompression: boolean,
  ): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return;
    }

    if (this.ctx.rendererDevServerUrl) {
      const target = new URL(this.ctx.rendererDevServerUrl);
      target.pathname = url.pathname;
      target.search = url.search;
      await this.proxyToTarget(request, response, target);
      return;
    }

    const root = path.resolve(this.ctx.rendererRoot);
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      textResponse(response, 400, "Malformed path");
      return;
    }
    if (decodedPath.includes("\0")) {
      textResponse(response, 400, "Malformed path");
      return;
    }
    const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    let filePath = path.resolve(root, relativePath);

    if (!filePath.startsWith(`${root}${path.sep}`) && filePath !== root) {
      textResponse(response, 403, "Forbidden");
      return;
    }

    let fileStat = await stat(filePath).catch(() => null);
    if (!fileStat || fileStat.isDirectory()) {
      if (path.extname(relativePath)) {
        textResponse(response, 404, "Not found");
        return;
      }
      filePath = path.join(root, "index.html");
      fileStat = await stat(filePath).catch(() => null);
    }

    if (!fileStat?.isFile()) {
      textResponse(response, 404, "Renderer build not found");
      return;
    }

    const contentType = mimeType(filePath);
    const lastModified = httpDateFromMtimeMs(fileStat.mtimeMs);
    const cacheControl = isImmutableHashedAsset(url.pathname, filePath)
      ? IMMUTABLE_ASSET_CACHE_CONTROL
      : REVALIDATED_DOCUMENT_CACHE_CONTROL;
    const acceptEncoding = headerValueToString(request.headers["accept-encoding"]);
    const preferredEncodings =
      allowCompression && isCompressibleStaticContentType(contentType)
        ? preferredStaticCompressionEncodings(acceptEncoding)
        : [];
    const identityQuality = allowCompression
      ? staticEncodingQuality(acceptEncoding, "identity")
      : 1;
    let selectedEncoding: StaticContentEncoding = "identity";
    let bodyPath = filePath;
    let bodyLength = fileStat.size;
    let bodyBuffer: Buffer | null = null;
    let omitContentLength = false;
    let variantMtimeMs = fileStat.mtimeMs;
    let variantSize = fileStat.size;

    for (const encoding of preferredEncodings) {
      const siblingPath = compressedStaticSiblingPath(filePath, encoding);
      const siblingStat = await stat(siblingPath).catch(() => null);
      if (
        siblingStat?.isFile() &&
        siblingStat.mtimeMs >= fileStat.mtimeMs &&
        siblingStat.size < fileStat.size
      ) {
        selectedEncoding = encoding;
        bodyPath = siblingPath;
        bodyLength = siblingStat.size;
        variantMtimeMs = siblingStat.mtimeMs;
        variantSize = siblingStat.size;
        break;
      }
    }

    const generated = this.ctx.precompressedSiblings;
    if (generated && selectedEncoding === "identity" && preferredEncodings.length > 0) {
      // The installer ships no siblings: the host makes them once, and until
      // that set is complete this falls through to on-the-fly compression.
      generated.ensureStarted();
      for (const encoding of preferredEncodings) {
        const siblingPath = generated.siblingPath(filePath, fileStat, encoding);
        if (!siblingPath) continue;
        const siblingStat = await stat(siblingPath).catch(() => null);
        if (
          siblingStat?.isFile() &&
          siblingStat.mtimeMs >= fileStat.mtimeMs &&
          siblingStat.size < fileStat.size
        ) {
          selectedEncoding = encoding;
          bodyPath = siblingPath;
          bodyLength = siblingStat.size;
          variantMtimeMs = siblingStat.mtimeMs;
          variantSize = siblingStat.size;
          break;
        }
      }
    }

    const heldEncoding =
      selectedEncoding === "identity" && request.method !== "HEAD"
        ? heldStaticFallbackEncoding(
            request.headers["if-none-match"],
            fileStat,
            preferredEncodings,
            identityQuality > 0,
          )
        : null;
    if (heldEncoding) {
      // The 304 below answers this. Its headers are the ones the client's 200
      // carried, except a coded length, which only compressing would tell us.
      selectedEncoding = heldEncoding;
      omitContentLength = heldEncoding !== "identity";
    } else if (selectedEncoding === "identity" && request.method !== "HEAD") {
      const outcome = await compressStaticFileWithinLimits(
        filePath,
        fileStat.mtimeMs,
        fileStat.size,
        preferredEncodings,
        identityQuality <= 0,
      );
      if (outcome.status === "compressed") {
        selectedEncoding = outcome.encoding;
        bodyLength = outcome.buffer.byteLength;
        bodyBuffer = outcome.buffer;
      }
    }

    if (
      selectedEncoding === "identity" &&
      request.method === "HEAD" &&
      identityQuality <= 0 &&
      preferredEncodings[0] &&
      fileStat.size <= MAX_STATIC_FALLBACK_SOURCE_BYTES
    ) {
      // Identity is forbidden, so GET necessarily answers with a coded form and
      // its encoding is known without generating the body. The coded length is
      // not, and HEAD must not pay that CPU/memory cost to learn it, so the one
      // field HTTP lets a HEAD omit is omitted. When identity *is* acceptable
      // the identity metadata below is already accurate for HEAD, so nothing is
      // withheld and the response stays usable for revalidation and sizing.
      selectedEncoding = preferredEncodings[0];
      omitContentLength = true;
    }

    if (selectedEncoding === "identity" && identityQuality <= 0) {
      if (preferredEncodings.length === 0) {
        response.writeHead(406, {
          "cache-control": "no-store",
          vary: "Accept-Encoding",
        });
        response.end();
        return;
      }
      // A coded representation was both acceptable and requested, but this
      // server declined to produce one (source over the fallback cap, the
      // compression pool saturated, or a codec failure). RFC 9110 §12.5.3
      // permits sending an unacceptable identity representation instead. A 406
      // here would claim the asset can never be represented acceptably, which
      // is false, and would make the status depend on unrelated load.
    }

    const contentSecurityPolicy = staticDocumentContentSecurityPolicy(root, filePath);
    const headers: OutgoingHttpHeaders = {
      ...(contentSecurityPolicy ? { "content-security-policy": contentSecurityPolicy } : {}),
      "cache-control": cacheControl,
      "content-type": contentType,
      "last-modified": lastModified,
      etag: etagForStaticVariant(
        fileStat.mtimeMs,
        fileStat.size,
        selectedEncoding,
        variantMtimeMs,
        variantSize,
      ),
    };
    if (!omitContentLength) headers["content-length"] = bodyLength;
    appendHeadersVary(headers, "Accept-Encoding");
    if (selectedEncoding !== "identity") {
      headers["content-encoding"] = selectedEncoding;
    }

    if (ifNoneMatchMatches(request.headers["if-none-match"], String(headers.etag))) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    if (
      request.headers["if-none-match"] === undefined &&
      ifModifiedSinceMatches(request.headers["if-modified-since"], fileStat.mtimeMs)
    ) {
      response.writeHead(304, headers);
      response.end();
      return;
    }

    response.writeHead(200, headers);
    if (request.method === "HEAD") {
      if (omitContentLength) response.flushHeaders();
      response.end();
      return;
    }
    if (bodyBuffer) {
      response.end(bodyBuffer);
      return;
    }
    const bodyStream = createReadStream(bodyPath);
    bodyStream.on("error", () => {
      // The framing was committed by writeHead above, so a read failure here
      // cannot be turned into an error status. Destroying the socket makes the
      // truncation visible to the client rather than letting it cache a short
      // body as a complete, immutable asset.
      bodyStream.destroy();
      response.destroy();
    });
    // pipe() only unpipes on client abort; it leaves the descriptor open until
    // GC. Close it eagerly so an aborting client cannot exhaust the table.
    response.on("close", () => bodyStream.destroy());
    bodyStream.pipe(response);
  }
}
