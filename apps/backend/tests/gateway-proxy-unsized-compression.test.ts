import { describe, expect, test } from "bun:test";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { constants as zlibConstants, createGunzip } from "node:zlib";

import { GatewayMetricsStore, MAX_CONCURRENT_STREAMING_COMPRESSIONS } from "../src/gateway";
import { auxiliaryServers, requestUrl, startGateway, waitUntil } from "./gateway-test-harness.js";

// Network-bytes ticket 2019: the path proxy compresses a compressible
// response that declares no length, inside the streaming slots, and still
// delivers every chunk as it arrives.

async function chunkedUpstream(
  handler: (response: ServerResponse) => void,
): Promise<{ port: number; responses: ServerResponse[] }> {
  const responses: ServerResponse[] = [];
  const target = createServer((_request, response) => {
    responses.push(response);
    handler(response);
  });
  auxiliaryServers.push(target);
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const address = target.address();
  if (!address || typeof address !== "object") throw new Error("Target server did not bind");
  return { port: address.port, responses };
}

function openProxied(url: string, token: string) {
  let headers: IncomingHttpHeaders = {};
  const text: string[] = [];
  let ended = false;
  const request = httpRequest(url, {
    headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
  });
  request.on("response", (response) => {
    headers = response.headers;
    const source =
      response.headers["content-encoding"] === "gzip"
        ? response.pipe(createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH }))
        : response;
    source.on("data", (chunk: Buffer) => text.push(chunk.toString("utf8")));
    source.on("end", () => {
      ended = true;
    });
    source.on("error", () => undefined);
  });
  request.on("error", () => undefined);
  request.end();
  return {
    headers: () => headers,
    text: () => text.join(""),
    ended: () => ended,
    close: () => request.destroy(),
  };
}

function metricsOf(gateway: unknown): GatewayMetricsStore {
  return (gateway as { metrics: GatewayMetricsStore }).metrics;
}

describe("proxied responses without a length", () => {
  test("a chunked text response is compressed and delivered chunk by chunk", async () => {
    const upstream = await chunkedUpstream((response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: '"v1"' });
      response.write("<p id=first>first</p>");
    });
    const { gateway, info } = await startGateway({ compression: "on" });
    const stream = openProxied(
      `${info.url}__orkestrator/proxy/loopback/${upstream.port}/page`,
      info.token,
    );
    try {
      await waitUntil(() => stream.text() === "<p id=first>first</p>", "first chunk");
      expect(stream.headers()["content-encoding"]).toBe("gzip");
      expect(stream.headers()["content-length"]).toBeUndefined();
      expect(stream.headers().vary).toContain("Accept-Encoding");
      // The application's tag describes identity bytes; a derived weak tag is kept.
      expect(stream.headers().etag).toBe('W/"v1|ork:s:gzip"');
      expect(metricsOf(gateway).snapshot().compression.streamingByKind["unsized-body"]).toEqual({
        started: 1,
        declined: 0,
      });

      upstream.responses[0]!.write("<p id=second>second</p>");
      await waitUntil(
        () => stream.text() === "<p id=first>first</p><p id=second>second</p>",
        "second chunk without waiting for the end",
      );
      upstream.responses[0]!.end("<p>end</p>");
      await waitUntil(() => stream.ended(), "the stream never ended with its gzip trailer");
      await waitUntil(
        () => metricsOf(gateway).snapshot().compression.streamingActive === 0,
        "the slot was not released",
      );
    } finally {
      stream.close();
    }
  });

  test("with no free slot, or when the client did not ask, it is identity", async () => {
    const upstream = await chunkedUpstream((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ value: "x".repeat(4_096) }));
    });
    const { gateway, info } = await startGateway({ compression: "on" });
    const url = `${info.url}__orkestrator/proxy/loopback/${upstream.port}/data`;

    const unasked = await requestUrl(url, {
      headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "identity" },
    });
    expect(unasked.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(unasked.body)).toEqual({ value: "x".repeat(4_096) });

    const metrics = metricsOf(gateway);
    const held = Array.from({ length: MAX_CONCURRENT_STREAMING_COMPRESSIONS }, () =>
      metrics.tryStartStreamingCompression("events"),
    );
    try {
      const full = await requestUrl(url, {
        headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" },
      });
      expect(full.headers["content-encoding"]).toBeUndefined();
      expect(full.headers.vary).toContain("Accept-Encoding");
      expect(JSON.parse(full.body)).toEqual({ value: "x".repeat(4_096) });
      expect(metrics.snapshot().compression.streamingByKind["unsized-body"].declined).toBe(1);
    } finally {
      for (const release of held) release?.();
    }
  });

  test("a binary, already coded or no-transform response is passed through", async () => {
    const upstream = await chunkedUpstream((response) => {
      const path = (response.req.url ?? "").split("/").at(-1);
      if (path === "binary") response.writeHead(200, { "content-type": "image/png" });
      else if (path === "pinned")
        response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-transform" });
      response.end("plain bytes");
    });
    const { gateway, info } = await startGateway({ compression: "on" });
    for (const path of ["binary", "pinned"]) {
      const response = await requestUrl(
        `${info.url}__orkestrator/proxy/loopback/${upstream.port}/${path}`,
        { headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" } },
      );
      expect([path, response.headers["content-encoding"]]).toEqual([path, undefined]);
      expect(response.body).toBe("plain bytes");
    }
    expect(metricsOf(gateway).snapshot().compression.streamingByKind["unsized-body"]).toEqual({
      started: 0,
      declined: 0,
    });
  });

  test("the body compression mode leaves it identity", async () => {
    const upstream = await chunkedUpstream((response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("y".repeat(8_192));
    });
    const { info } = await startGateway({ compression: "body" });
    const response = await requestUrl(
      `${info.url}__orkestrator/proxy/loopback/${upstream.port}/text`,
      { headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" } },
    );
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe("y".repeat(8_192));
  });
});
