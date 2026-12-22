import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import type { Gzip } from "node:zlib";

import {
  relayTiming,
  openIdentityEventStream,
  writeHeldRelayBytes,
  type RelayClientEncoder,
  type RelayEventSink,
} from "./core/nodes/index.js";
import { headerValueToString } from "./gateway-internals.js";
import {
  derivedProxyEtag,
  mapIfNoneMatchForUpstream,
  restoreDerivedEtag,
  type MappedPreconditions,
} from "./gateway-proxy-etag.js";
import {
  createStreamingGzip,
  appendVary,
  dynamicProxyCompressionBufferBudget,
  isCompressibleContentType,
  negotiateEncoding,
  prepareCompressedBody,
  responseCompressionContexts,
  staticEncodingQuality,
  writePreparedBodyHead,
  type GatewayMetricsStore,
} from "./gateway-support-core.js";
import { stripTransformedRepresentationHeaders } from "./gateway-support-extra.js";

/**
 * The client hop of the command node's relay (`node-relay.ts`,
 * `node-event-multiplexer.ts`), compressed the way the gateway compresses its
 * own responses (G-1 of the 2026-12-05 efficiency review):
 *
 * - a whole body goes through `prepareCompressedBody`, so it honours the
 *   client's `accept-encoding`, the gateway's compression mode, the size
 *   bounds and the eight dynamic compression slots;
 * - an event stream, or a compressible body that declares no length, is gzip
 *   with a sync flush per write, inside the shared streaming compressor
 *   slots; a stream that gets no slot is identity.
 *
 * Every `content-encoding` written here is this node's own, over bytes the
 * relay holds decoded. A body the leaf already sent in a coding this client
 * accepts never gets here: `passThrough` admits it and the relay sends it as
 * it came. One encoder serves one response, whose negotiated context the
 * gateway recorded on arrival.
 */
export function createRelayClientEncoder(
  metrics: GatewayMetricsStore,
  response: ServerResponse,
): RelayClientEncoder {
  const context = () => responseCompressionContexts.get(response);
  let previewPreconditions: MappedPreconditions | undefined;
  const mergeVary = (headers: Record<string, string>, byEncoding = false) => {
    const existing = headerValueToString(response.getHeader("vary"));
    const vary = appendVary(existing ?? null, headers.vary ?? "");
    if (vary.split(",").some((field) => field.trim() === "*")) headers.vary = "*";
    else if (byEncoding) headers.vary = appendVary(vary, "Accept-Encoding");
    else if (vary) headers.vary = vary;
  };
  return {
    prepareRequest(path, headers) {
      if (path.startsWith("/__orkestrator/proxy/loopback/")) {
        previewPreconditions = mapIfNoneMatchForUpstream(headers, "relay");
      }
    },
    prepareResponse(status, headers) {
      if (status === 304 && previewPreconditions) {
        const previousTag = headers.etag;
        restoreDerivedEtag(headers, previewPreconditions);
        const negotiated = context();
        mergeVary(
          headers,
          headers.etag !== previousTag || Boolean(negotiated && negotiated.mode !== "off"),
        );
      } else {
        mergeVary(headers);
      }
    },
    get acceptsCoding() {
      const negotiated = context();
      return (
        !!negotiated &&
        negotiated.mode !== "off" &&
        negotiateEncoding(negotiated.acceptEncoding) !== "identity"
      );
    },
    passThrough(coding, headers, streaming) {
      const negotiated = context();
      if (
        !negotiated ||
        negotiated.mode === "off" ||
        (streaming && negotiated.mode !== "on") ||
        (coding !== "gzip" && coding !== "br") ||
        negotiateEncoding(negotiated.acceptEncoding, [coding, "identity"]) !== coding
      ) {
        return false;
      }
      mergeVary(headers, true);
      return true;
    },
    passThroughUndecodable(coding, headers) {
      const negotiated = context();
      if (
        !negotiated ||
        !coding
          .split(",")
          .every((name) => staticEncodingQuality(negotiated.acceptEncoding, name.trim()) > 0)
      ) {
        return false;
      }
      mergeVary(headers, true);
      return true;
    },
    negotiateBody(contentType, headers) {
      const negotiated = context();
      if (!negotiated || negotiated.mode === "off" || !isCompressibleContentType(contentType)) {
        return false;
      }
      // An unrepresentable preview validator is still usable on the identity path.
      if (
        previewPreconditions &&
        headers.etag &&
        !derivedProxyEtag(headers.etag, "gzip", "relay")
      ) {
        return false;
      }
      mergeVary(headers, true);
      return negotiateEncoding(negotiated.acceptEncoding) !== "identity";
    },
    reserveBody: (bytes) => dynamicProxyCompressionBufferBudget.tryReserve(bytes),
    async sendBody(target, status, headers, body, contentType) {
      const timing = relayTiming(target);
      if (timing) {
        timing.bytes = body.byteLength;
        timing.encodeAt = performance.now();
      }
      const prepared = await prepareCompressedBody(body, contentType, context());
      if (timing) {
        timing.writeAt = performance.now();
        timing.noSlot = !!prepared.noSlot;
        timing.coding = prepared.encoding;
      }
      if (target.destroyed) return;
      const out: OutgoingHttpHeaders = { ...headers };
      // Validators and digests computed over the leaf's identity bytes cannot
      // describe a body coded here.
      if (prepared.encoding !== "identity") {
        const etag = previewPreconditions
          ? derivedProxyEtag(out.etag, prepared.encoding, "relay")
          : null;
        stripTransformedRepresentationHeaders(out);
        if (etag) out.etag = etag;
      }
      // negotiateBody already set Vary, including preserving a wildcard.
      writePreparedBodyHead(target, status, out, { ...prepared, variesByEncoding: false });
      if (await writeHeldRelayBytes(target, prepared.body)) target.end();
    },
    openEventStream(target, status, headers) {
      const negotiated = context();
      const out: Record<string, string> = { ...headers };
      delete out["content-length"];
      delete out["content-encoding"];
      mergeVary(out, negotiated?.mode === "on");
      return openGzipOrIdentityStream(target, status, out, "relayed", null);
    },
    openBodyStream(target, status, headers) {
      // `negotiateBody` already set Vary, including preserving a wildcard.
      const out: Record<string, string> = { ...headers };
      delete out["content-length"];
      delete out["content-encoding"];
      const etag = previewPreconditions ? derivedProxyEtag(out.etag, "gzip", "relay") : null;
      return openGzipOrIdentityStream(target, status, out, "unsized-body", etag);
    },
  };

  function openGzipOrIdentityStream(
    target: ServerResponse,
    status: number,
    out: Record<string, string>,
    kind: "relayed" | "unsized-body",
    etag: string | null,
  ): RelayEventSink {
    const negotiated = context();
    const wantsGzip =
      negotiated?.mode === "on" &&
      negotiateEncoding(negotiated.acceptEncoding, ["gzip", "identity"]) === "gzip";
    const release = wantsGzip ? metrics.tryStartStreamingCompression(kind) : null;
    const timing = relayTiming(target);
    if (timing) {
      timing.noSlot = !!wantsGzip && !release;
      timing.coding = release ? "gzip" : "identity";
    }
    if (!release) {
      return openIdentityEventStream(target, status, out);
    }
    out["content-encoding"] = "gzip";
    try {
      // Validators and digests over the leaf's identity bytes cannot describe
      // the coded stream; a loopback preview keeps a tag derived for it.
      stripTransformedRepresentationHeaders(out);
      if (etag) out.etag = etag;
      target.writeHead(status, out);
      target.flushHeaders();
      return new GzipRelaySink(target, metrics, release);
    } catch (error) {
      release();
      throw error;
    }
  }
}

/** How long a closing compressed relay stream may take to flush what it was given. */
const RELAY_SINK_CLOSE_GRACE_MS = 1_000;

/**
 * Gzip over one response, flushed after every write (`Z_SYNC_FLUSH`), so a
 * relayed frame reaches the client as soon as it arrives. Its streaming slot
 * is released once, when the response ends or closes.
 */
class GzipRelaySink implements RelayEventSink {
  private readonly compressor: Gzip;
  private waiting: Promise<void> | null = null;
  private released = false;
  private grace: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly response: ServerResponse,
    private readonly metrics: GatewayMetricsStore,
    private readonly releaseSlot: () => void,
  ) {
    // No `finishFlush`: a relayed stream that ends cleanly needs the gzip
    // trailer, or a strict decoder fails the whole body at its end.
    this.compressor = createStreamingGzip();
    this.compressor.on("data", (chunk: Buffer) =>
      this.metrics.recordStreamingCompressionEncodedBytes(chunk.byteLength),
    );
    // Codec faults only; a client that leaves ends the pipeline with an error too.
    this.compressor.once("error", () => {
      if (!this.response.destroyed) this.metrics.recordStreamingCompressionFailure();
    });
    pipeline(this.compressor, response, () => this.release());
    response.once("close", () => this.release());
  }

  write(chunk: Uint8Array | string): boolean {
    if (this.released || this.compressor.destroyed) return false;
    this.metrics.recordStreamingCompressionSourceBytes(
      typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength,
    );
    return this.compressor.write(chunk);
  }

  get writableLength(): number {
    return (
      this.compressor.writableLength + this.compressor.readableLength + this.response.writableLength
    );
  }

  get needsDrain(): boolean {
    return this.compressor.writableNeedDrain || this.response.writableNeedDrain;
  }

  drained(): Promise<void> {
    if (this.released || this.compressor.destroyed || this.response.destroyed || !this.needsDrain) {
      return Promise.resolve();
    }
    this.waiting ??= new Promise<void>((resolve) => {
      const done = () => {
        this.compressor.off("drain", done);
        this.compressor.off("close", done);
        this.response.off("drain", done);
        this.response.off("close", done);
        this.waiting = null;
        resolve();
      };
      this.compressor.on("drain", done);
      this.compressor.on("close", done);
      this.response.on("drain", done);
      this.response.on("close", done);
    });
    return this.waiting;
  }

  end(): void {
    if (!this.compressor.writableEnded && !this.compressor.destroyed) this.compressor.end();
  }

  close(): void {
    if (this.response.destroyed) {
      this.destroy();
      return;
    }
    if (!this.grace) {
      // Cleared by the response's own close (constructor), or by finishing.
      this.grace = setTimeout(() => this.destroy(), RELAY_SINK_CLOSE_GRACE_MS);
      this.grace.unref?.();
      this.response.once("finish", () => this.destroy());
    }
    this.end();
  }

  destroy(): void {
    this.compressor.destroy();
    if (!this.response.destroyed) this.response.destroy();
    this.release();
  }

  private release(): void {
    if (this.grace) clearTimeout(this.grace);
    this.grace = null;
    if (this.released) return;
    this.released = true;
    this.releaseSlot();
  }
}
