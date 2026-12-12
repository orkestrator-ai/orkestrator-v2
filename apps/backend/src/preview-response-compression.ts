import type { IncomingMessage } from "node:http";

import type {
  PreviewForwardHooks,
  PreviewResponseHead,
  PreviewResponseOwner,
} from "@orkestrator/protocol/node/preview-forward";
import type { HeaderList } from "@orkestrator/protocol/node/preview-http1";

import {
  derivedProxyEtag,
  mapIfNoneMatchForUpstream,
  restoreDerivedEtag,
} from "./gateway-proxy-etag.js";
import {
  appendHeadersVary,
  canTransformProxyRepresentation,
  createStreamingGzip,
  dynamicProxyCompressionBufferBudget,
  headerValueToString,
  isCompressibleContentType,
  isDynamicCompressionSizeEligible,
  negotiateEncoding,
  normalizeContentEncoding,
  prepareCompressedBody,
  stripCodedContentHeaders,
  stripTransformedRepresentationHeaders,
  type DynamicCompressionBufferBudget,
  type GatewayCompressionMode,
} from "./gateway-internals.js";

export interface PreviewCompressionCounters {
  /** A body was sent coded. */
  compressed(encoding: string, sourceBytes: number, codedBytes: number): void;
  /** A body with no declared length is being gzip-streamed. */
  streamed(): void;
  /** A body that could have been coded went out as identity for want of capacity. */
  refused(): void;
}

/**
 * Compression for the private-origin preview route, with the path proxy's
 * rule (network-bytes ticket 2018): code a body only when the client asked,
 * the application sent identity without `no-transform`, the type is
 * compressible. A body with a declared length is buffered inside the
 * gateway's shared proxy buffer budget and coded through the same bounded
 * dynamic compressor. A body without one is gzip with a sync flush per chunk
 * in a slot of the gateway's streaming pool, in compression mode `on` only.
 * With no capacity left either is sent as identity.
 *
 * A coded response carries a weak tag derived from the application's, and a
 * revalidation sends the application its own tag back, so a reload still
 * gets a 304.
 */
export interface PreviewCompressionOptions {
  counters?: PreviewCompressionCounters;
  /** The proxy buffer budget shared with the gateway's path proxy. */
  budget?: DynamicCompressionBufferBudget;
  /**
   * A slot in the gateway's streaming compressor pool for a body with no
   * declared length (`unsized-body`), or null when none is free. Without it
   * such bodies stay identity.
   */
  streamingSlot?: () => (() => void) | null;
}

export function previewCompressionHooks(
  request: IncomingMessage,
  mode: GatewayCompressionMode,
  options: PreviewCompressionOptions = {},
): Pick<PreviewForwardHooks, "upstreamHeaders" | "responseHead"> {
  const { counters, budget = dynamicProxyCompressionBufferBudget, streamingSlot } = options;
  if (mode === "off") return {};
  const acceptEncoding = headerValueToString(request.headers["accept-encoding"]);
  let preconditions: ReturnType<typeof mapIfNoneMatchForUpstream> | null = null;
  return {
    upstreamHeaders: (headers: HeaderList): HeaderList => {
      const values = headers.filter(([name]) => name.toLowerCase() === "if-none-match");
      if (!values.length) return headers;
      const carrier: Record<string, string> = {
        "if-none-match": values.map(([, value]) => value).join(", "),
      };
      preconditions = mapIfNoneMatchForUpstream(carrier);
      const rest = headers.filter(([name]) => name.toLowerCase() !== "if-none-match");
      const mapped = carrier["if-none-match"];
      return mapped === undefined ? rest : [...rest, ["if-none-match", mapped]];
    },
    responseHead: (head: PreviewResponseHead): PreviewResponseOwner | null => {
      const { headers } = head;
      if (head.status === 304) {
        if (preconditions) restoreDerivedEtag(headers, preconditions);
        return null;
      }
      const contentType = headerValueToString(headers["content-type"]);
      const cacheControl = headerValueToString(headers["cache-control"]);
      const transformAllowed = !cacheControl
        ?.toLowerCase()
        .split(",")
        .some((directive) => directive.trim() === "no-transform");
      const eventStream =
        contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
      const identity =
        normalizeContentEncoding(headerValueToString(headers["content-encoding"])) === "identity";
      if (!identity || !transformAllowed || eventStream || !isCompressibleContentType(contentType))
        return null;
      // The representation may be coded for another request, so caches key on it.
      appendHeadersVary(headers, "Accept-Encoding");
      const transformable = canTransformProxyRepresentation(
        head.method,
        head.status,
        headerValueToString(headers["content-range"]),
      );
      const length = head.contentLength;
      if (length === null) {
        // As the path proxy since network-bytes 2019: a body with no length is
        // gzip per chunk inside the streaming pool, or identity without a slot.
        if (
          !transformable ||
          mode !== "on" ||
          negotiateEncoding(acceptEncoding, ["gzip", "identity"]) !== "gzip"
        )
          return null;
        const slot = streamingSlot?.() ?? null;
        if (!slot) {
          counters?.refused();
          return null;
        }
        const etag = derivedProxyEtag(headers.etag, "gzip");
        stripTransformedRepresentationHeaders(headers);
        delete headers["content-length"];
        headers["content-encoding"] = "gzip";
        if (etag) headers.etag = etag;
        counters?.streamed();
        return { encoder: createStreamingGzip(), release: slot };
      }
      const worthCoding =
        isDynamicCompressionSizeEligible(length) &&
        negotiateEncoding(acceptEncoding) !== "identity";
      if (!transformable || !worthCoding) {
        // A HEAD describes the identity bytes, but the matching GET may be
        // coded, which digests over the coded bytes could not describe.
        if (head.method === "HEAD" && worthCoding) stripCodedContentHeaders(headers);
        return null;
      }
      const reservation = budget.tryReserve(length);
      if (!reservation) {
        counters?.refused();
        return null;
      }
      return {
        write: async (response, status, body) => {
          const prepared = await prepareCompressedBody(
            body,
            contentType,
            { mode, acceptEncoding },
            null,
          );
          if (response.destroyed) return;
          headers["content-length"] = String(prepared.body.byteLength);
          if (prepared.encoding === "identity") {
            delete headers["content-encoding"];
          } else {
            headers["content-encoding"] = prepared.encoding;
            const etag = derivedProxyEtag(headers.etag, prepared.encoding);
            stripTransformedRepresentationHeaders(headers);
            if (etag) headers.etag = etag;
            counters?.compressed(prepared.encoding, body.byteLength, prepared.body.byteLength);
          }
          response.writeHead(status, headers);
          response.end(prepared.body);
        },
        release: reservation,
      };
    },
  };
}
