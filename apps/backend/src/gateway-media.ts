import type { IncomingMessage, ServerResponse } from "node:http";
import { TRANSCRIPT_MEDIA_STREAM_MAX_HOST_BYTES } from "@orkestrator/protocol/transcript-artifact-commands";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GatewayNodeHooks } from "./gateway-support-core.js";
import {
  MEDIA_CONTENT_SECURITY_POLICY,
  MEDIA_RANGE_RESPONSE_MAX_BYTES,
  MEDIA_MAX_CONCURRENT_RESPONSES,
  MEDIA_MAX_RESPONSES_PER_CAPABILITY,
} from "./core/transcript-artifacts/index.js";

const VIDEO = /^video\/(?:webm|mp4|quicktime|ogg|x-matroska)$/;
const ROUTE = /^\/__orkestrator\/(media|media-relay)\/([A-Za-z0-9_-]{43})$/;
/** The longest a relayed response may go without moving a byte. */
export const MEDIA_RELAY_STALL_MS = 30_000;

/** An element presents only a file capability. Host and origin checks run
 * first. Neither cookies nor caller-supplied headers authorize the leaf hop. */
export class GatewayMedia {
  private active = 0;
  private readonly byKey = new Map<string, number>();

  constructor(private readonly stallMs = MEDIA_RELAY_STALL_MS) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    hooks?: GatewayNodeHooks,
  ) {
    const match = ROUTE.exec(url.pathname);
    if (!match) return false;
    const key = match[2]!;
    response.setHeader("cache-control", "private, no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("content-security-policy", MEDIA_CONTENT_SECURITY_POLICY);
    response.setHeader("cross-origin-resource-policy", "cross-origin");
    const end = (status: number) => {
      response.writeHead(status);
      response.end();
      return true;
    };
    if (url.search) return end(404);
    if (request.method !== "GET" && request.method !== "HEAD") return end(405);
    if (match[1] === "media") {
      const server = hooks?.mediaServer?.();
      if (!server?.serveMedia) return end(404);
      await server.serveMedia(request, response, key);
      return true;
    }
    const entry = hooks?.mediaRelay?.(key);
    if (!entry) return end(404);
    const target = hooks?.relayTarget?.(entry.nodeId);
    if (!target) return end(503);
    const count = this.byKey.get(key) ?? 0;
    if (
      this.active >= MEDIA_MAX_CONCURRENT_RESPONSES ||
      count >= MEDIA_MAX_RESPONSES_PER_CAPABILITY
    )
      return end(503);

    this.active++;
    this.byKey.set(key, count + 1);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const timeout = setTimeout(cancel, this.stallMs);
    response.once("close", cancel);
    try {
      const upstream = await fetch(
        new URL("/__orkestrator/media/" + entry.capability, target.baseUrl),
        {
          method: request.method,
          headers: {
            ...target.headers,
            "accept-encoding": "identity",
            // An empty Range is still a Range: the leaf answers it 416, as the
            // direct route does, rather than sending the whole file.
            ...(request.headers.range !== undefined ? { range: request.headers.range } : {}),
          },
          redirect: "error",
          signal: abort.signal,
        },
      );
      timeout.refresh();
      // Serve only the known video representations on the application origin.
      // Never forward a leaf's HTML, cookies, redirects or arbitrary headers.
      const type = upstream.headers.get("content-type") ?? "";
      const length = upstream.headers.get("content-length") ?? "";
      const range = upstream.headers.get("content-range") ?? "";
      if (upstream.status === 416 && /^bytes \*\/\d+$/.test(range)) {
        response.setHeader("content-range", range);
        response.setHeader("accept-ranges", "bytes");
        return end(416);
      }
      if (upstream.status !== 200 && upstream.status !== 206)
        return end([404, 410, 503].includes(upstream.status) ? upstream.status : 502);
      if (
        Number(length) > TRANSCRIPT_MEDIA_STREAM_MAX_HOST_BYTES ||
        !VIDEO.test(type) ||
        !/^\d+$/.test(length) ||
        upstream.headers.has("content-encoding")
      )
        return end(502);
      if (upstream.status === 206) {
        const span = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (
          !span ||
          Number(span[2]) - Number(span[1]) + 1 !== Number(length) ||
          Number(span[2]) >= Number(span[3]) ||
          Number(span[3]) > TRANSCRIPT_MEDIA_STREAM_MAX_HOST_BYTES ||
          Number(length) > MEDIA_RANGE_RESPONSE_MAX_BYTES
        )
          return end(502);
        response.setHeader("content-range", range);
      }
      response.writeHead(upstream.status, {
        "content-type": type,
        "accept-ranges": "bytes",
        "content-length": length,
      });
      if (request.method === "HEAD" || !upstream.body) response.end();
      else {
        const stream = Readable.fromWeb(
          upstream.body as unknown as import("node:stream/web").ReadableStream,
        );
        // A long video can take hours. Bound each stall, including a client
        // that stopped draining, without imposing a total playback deadline.
        await pipeline(
          stream,
          async function* (chunks) {
            for await (const chunk of chunks) {
              timeout.refresh();
              yield chunk;
            }
          },
          response,
          { signal: abort.signal },
        );
      }
      return true;
    } catch {
      if (!response.headersSent && !response.destroyed) return end(502);
      response.destroy();
      return true;
    } finally {
      clearTimeout(timeout);
      response.off("close", cancel);
      cancel();
      this.active--;
      const remaining = this.byKey.get(key)! - 1;
      if (remaining) this.byKey.set(key, remaining);
      else this.byKey.delete(key);
    }
  }
}
