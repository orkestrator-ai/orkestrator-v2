import { describe, expect, mock, test } from "bun:test";
import path from "node:path";
import {
  activeDynamicCompressionCount,
  allocateBufferedProxySource,
  canAppendToProxySourceBuffer,
  canStartDynamicCompression,
  canTransformProxyRepresentation,
  COMPRESSION_MIN_BYTES,
  DynamicCompressionBufferBudget,
  dynamicProxyCompressionBufferSnapshot,
  isCompressibleContentType,
  isDynamicCompressionSizeEligible,
  GatewayMetricsStore,
  MAX_CONCURRENT_DYNAMIC_COMPRESSIONS,
  MAX_CONCURRENT_STREAMING_COMPRESSIONS,
  MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES,
  MAX_DYNAMIC_PROXY_BUFFERED_SOURCE_BYTES,
  OrkestratorGateway,
  parseStrictContentLengthHeader,
  releaseReservationOnResponseSettled,
  responseStatusCanHaveBody,
  shouldAbandonBufferedProxyBody,
  startProxiedEventStreamGzip,
} from "../src/gateway";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { PassThrough } from "node:stream";
import {
  constants as zlibConstants,
  createGunzip,
  createGzip,
  gunzipSync,
  gzipSync,
} from "node:zlib";

import {
  auxiliaryServers,
  createRendererRoot,
  createTempDir,
  decodeResponseBody,
  gateways,
  openCompressedEventStream,
  readGatewayMetrics,
  requestUrl,
  runScenarioScript,
  startGateway,
  waitUntil,
} from "./gateway-test-harness.js";

describe("remote gateway", () => {
  test("rejects malformed and NUL-containing static paths without throwing", async () => {
    const { info } = await startGateway();
    for (const pathname of ["%E0%A4%A", "%00asset.js"]) {
      const response = await requestUrl(`${info.url}${pathname}`, {
        headers: { authorization: `Bearer ${info.token}` },
      });
      expect(response.status).toBe(400);
      expect(response.body).toBe("Malformed path");
    }
  });

  test("covers dynamic compression MIME, size, chunk, and proxy eligibility boundaries", () => {
    for (const contentType of [
      "text/plain",
      "TEXT/CSS; charset=UTF-8",
      "application/manifest+json",
      "application/wasm",
      "application/xml",
      "application/problem+json",
      "application/example+xml",
      "image/svg+xml",
    ]) {
      expect(isCompressibleContentType(contentType), contentType).toBe(true);
    }
    for (const contentType of [
      null,
      "",
      "application/jsonp",
      "application/xml-dtd",
      "application/octet-stream",
      "font/woff2",
      "image/png",
    ]) {
      expect(isCompressibleContentType(contentType), String(contentType)).toBe(false);
    }

    expect(isDynamicCompressionSizeEligible(COMPRESSION_MIN_BYTES - 1)).toBe(false);
    expect(isDynamicCompressionSizeEligible(COMPRESSION_MIN_BYTES)).toBe(true);
    expect(isDynamicCompressionSizeEligible(MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES)).toBe(true);
    expect(isDynamicCompressionSizeEligible(MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES + 1)).toBe(false);
    expect(isDynamicCompressionSizeEligible(-1)).toBe(false);
    expect(isDynamicCompressionSizeEligible(Number.NaN)).toBe(false);
    expect(canStartDynamicCompression(-1)).toBe(false);

    expect(responseStatusCanHaveBody("GET", 200)).toBe(true);
    expect(responseStatusCanHaveBody("HEAD", 200)).toBe(false);
    expect(responseStatusCanHaveBody("GET", 199)).toBe(false);
    expect(responseStatusCanHaveBody("GET", 204)).toBe(false);
    expect(responseStatusCanHaveBody("GET", 205)).toBe(false);
    expect(responseStatusCanHaveBody("GET", 304)).toBe(false);
    expect(canTransformProxyRepresentation("GET", 200, null)).toBe(true);
    expect(canTransformProxyRepresentation("GET", 206, null)).toBe(false);
    expect(canTransformProxyRepresentation("GET", 200, "bytes 0-9/10")).toBe(false);
    expect(parseStrictContentLengthHeader(null)).toBeNull();
    expect(parseStrictContentLengthHeader("")).toBeNull();
    expect(parseStrictContentLengthHeader("01")).toBeNull();
    expect(parseStrictContentLengthHeader("-1")).toBeNull();
    expect(parseStrictContentLengthHeader("1.5")).toBeNull();
    expect(parseStrictContentLengthHeader("1024")).toBe(1024);
    expect(parseStrictContentLengthHeader(String(Number.MAX_SAFE_INTEGER + 1))).toBeNull();
  });

  test("bounds dynamic proxy source reservations by count and aggregate bytes", () => {
    const budget = new DynamicCompressionBufferBudget(2, 3 * COMPRESSION_MIN_BYTES);
    const releaseFirst = budget.tryReserve(COMPRESSION_MIN_BYTES);
    const releaseSecond = budget.tryReserve(2 * COMPRESSION_MIN_BYTES);
    expect(releaseFirst).not.toBeNull();
    expect(releaseSecond).not.toBeNull();
    expect(budget.snapshot()).toEqual({
      activeCount: 2,
      activeBytes: 3 * COMPRESSION_MIN_BYTES,
    });
    expect(budget.tryReserve(COMPRESSION_MIN_BYTES)).toBeNull();
    releaseFirst?.();
    releaseFirst?.();
    expect(budget.snapshot()).toEqual({
      activeCount: 1,
      activeBytes: 2 * COMPRESSION_MIN_BYTES,
    });
    releaseSecond?.();
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
    // Admission is decided against this instance's own ceilings. Compression
    // eligibility is the caller's concern, so a sub-threshold size that fits the
    // budget is admitted rather than silently refused.
    const releaseSmall = budget.tryReserve(COMPRESSION_MIN_BYTES - 1);
    expect(releaseSmall).not.toBeNull();
    expect(budget.snapshot().activeBytes).toBe(COMPRESSION_MIN_BYTES - 1);
    releaseSmall?.();
    const tinyBudget = new DynamicCompressionBufferBudget(1, 512);
    const releaseTiny = tinyBudget.tryReserve(256);
    expect(releaseTiny).not.toBeNull();
    expect(tinyBudget.tryReserve(257)).toBeNull();
    releaseTiny?.();
    expect(budget.tryReserve(-1)).toBeNull();
    expect(budget.tryReserve(Number.NaN)).toBeNull();
    expect(budget.tryReserve(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });

    const productionBudget = new DynamicCompressionBufferBudget();
    const releaseLarge = productionBudget.tryReserve(MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES);
    expect(releaseLarge).not.toBeNull();
    expect(productionBudget.tryReserve(MAX_DYNAMIC_COMPRESSION_SOURCE_BYTES)).toBeNull();
    expect(productionBudget.snapshot().activeBytes).toBeLessThanOrEqual(
      MAX_DYNAMIC_PROXY_BUFFERED_SOURCE_BYTES,
    );
    releaseLarge?.();

    const responseBudget = new DynamicCompressionBufferBudget(1, COMPRESSION_MIN_BYTES);
    const releaseResponse = responseBudget.tryReserve(COMPRESSION_MIN_BYTES);
    const response = new EventEmitter() as ServerResponse;
    expect(releaseResponse).not.toBeNull();
    releaseReservationOnResponseSettled(response, releaseResponse!);
    expect(responseBudget.snapshot()).toEqual({
      activeCount: 1,
      activeBytes: COMPRESSION_MIN_BYTES,
    });
    response.emit("finish");
    response.emit("close");
    expect(responseBudget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("guards the buffered proxy source allocation, bound, and abandon decision", () => {
    const allocated = allocateBufferedProxySource(COMPRESSION_MIN_BYTES);
    expect(allocated?.byteLength).toBe(COMPRESSION_MIN_BYTES);
    expect(allocateBufferedProxySource(0)?.byteLength).toBe(0);
    // An allocation the host cannot satisfy surfaces as null so the caller can
    // release its reservation and fail the request instead of throwing inside
    // an event callback.
    expect(allocateBufferedProxySource(Number.MAX_SAFE_INTEGER)).toBeNull();
    expect(allocateBufferedProxySource(-1)).toBeNull();
    expect(allocateBufferedProxySource(Number.NaN)).toBeNull();
    expect(allocateBufferedProxySource(1.5)).toBeNull();

    expect(canAppendToProxySourceBuffer(0, 1024, 1024)).toBe(true);
    expect(canAppendToProxySourceBuffer(1024, 0, 1024)).toBe(true);
    expect(canAppendToProxySourceBuffer(1024, 1, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(0, 1025, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(-1, 1, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(0, -1, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(0, 1, -1)).toBe(false);
    expect(canAppendToProxySourceBuffer(Number.NaN, 1, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(0, Number.NaN, 1024)).toBe(false);
    expect(canAppendToProxySourceBuffer(0, 1, Number.NaN)).toBe(false);

    expect(shouldAbandonBufferedProxyBody(false, false, false)).toBe(false);
    expect(shouldAbandonBufferedProxyBody(true, false, false)).toBe(true);
    expect(shouldAbandonBufferedProxyBody(false, true, false)).toBe(true);
    expect(shouldAbandonBufferedProxyBody(false, false, true)).toBe(true);
    expect(shouldAbandonBufferedProxyBody(true, true, true)).toBe(true);
  });

  test("allows configured public client origins without proxying browser traffic", async () => {
    const { info } = await startGateway({
      allowedOrigins: [
        "https://orkestrator.dev",
        "https://www.orkestrator.dev",
        "https://*.vercel.app",
      ],
    });
    const endpoint = `${info.url}__orkestrator/status`;

    const preflight = await requestUrl(endpoint, {
      method: "OPTIONS",
      headers: {
        origin: "https://orkestrator.dev",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
        "access-control-request-private-network": "true",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("https://orkestrator.dev");
    expect(preflight.headers["access-control-allow-private-network"]).toBe("true");
    // Remote renderers authenticate bridge calls with these headers, so a
    // preflight that omits one blocks every request to that bridge from the
    // browser.
    expect(preflight.headers["access-control-allow-headers"]).toBe(
      "Authorization, Content-Type, Content-Encoding, X-Orkestrator-Codex-Token, X-Orkestrator-Claude-Token, X-Orkestrator-OpenCode-Token, X-Orkestrator-Acp-Token",
    );

    const connected = await requestUrl(endpoint, {
      headers: {
        origin: "https://www.orkestrator.dev",
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(connected.status).toBe(200);
    expect(connected.json()).toEqual({ ok: true });
    expect(connected.headers["access-control-allow-origin"]).toBe("https://www.orkestrator.dev");

    const preview = await requestUrl(endpoint, {
      headers: {
        origin: "https://orkestrator-git-main-team.vercel.app",
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(preview.status).toBe(200);

    const rejected = await requestUrl(endpoint, {
      headers: {
        origin: "https://untrusted.example",
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(rejected.status).toBe(403);
    expect(rejected.json()).toEqual({ error: "Origin not allowed" });
    expect(rejected.headers["access-control-allow-origin"]).toBeUndefined();

    const unauthenticated = await requestUrl(endpoint, {
      headers: { origin: "https://www.orkestrator.dev" },
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers["access-control-allow-origin"]).toBe(
      "https://www.orkestrator.dev",
    );

    const wrongMethod = await requestUrl(endpoint, {
      method: "POST",
      headers: {
        origin: "https://www.orkestrator.dev",
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers["access-control-allow-origin"]).toBe("https://www.orkestrator.dev");

    const sameHost = await requestUrl(endpoint, {
      headers: {
        origin: new URL(info.url).origin,
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(sameHost.status).toBe(200);

    const malformed = await requestUrl(endpoint, {
      headers: {
        origin: "not an origin",
        authorization: `Bearer ${info.token}`,
      },
    });
    expect(malformed.status).toBe(403);
  });

  test("preserves bodyless and ranged proxy response semantics", async () => {
    const partial = "partial response ".repeat(128);
    const target = createServer((request, response) => {
      if (request.url === "/not-modified") {
        response.writeHead(304, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": 4096,
          etag: '"cached"',
          "content-md5": "identity-md5",
          "content-digest": "sha-256=:identity:",
          "repr-digest": "sha-256=:identity:",
          digest: "sha-256=identity",
          "accept-ranges": "bytes",
        });
        response.end();
        return;
      }
      response.writeHead(206, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(partial),
        "content-range": `bytes 0-${Buffer.byteLength(partial) - 1}/${Buffer.byteLength(partial) * 2}`,
        etag: '"partial"',
        "accept-ranges": "bytes",
      });
      response.end(partial);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({ compression: "body" });
    const headers = {
      authorization: `Bearer ${info.token}`,
      "accept-encoding": "br, gzip",
    };

    const notModified = await requestUrl(
      `${info.url}__orkestrator/proxy/loopback/${address.port}/not-modified`,
      { headers },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.rawBody.byteLength).toBe(0);
    expect(notModified.headers["content-length"]).toBe("4096");
    // RFC 9110 requires a 304 to carry the ETag a 200 would have sent, and the
    // gateway transforms nothing here, so identity-representation metadata is
    // preserved. Only the content-coded digests are dropped.
    expect(notModified.headers.etag).toBe('"cached"');
    expect(notModified.headers["accept-ranges"]).toBe("bytes");
    expect(notModified.headers["repr-digest"]).toBe("sha-256=:identity:");
    expect(notModified.headers.digest).toBe("sha-256=identity");
    expect(notModified.headers["content-md5"]).toBeUndefined();
    expect(notModified.headers["content-digest"]).toBeUndefined();
    expect(notModified.headers["content-encoding"]).toBeUndefined();
    expect(notModified.headers.vary).toContain("Accept-Encoding");

    const ranged = await requestUrl(
      `${info.url}__orkestrator/proxy/loopback/${address.port}/range`,
      { headers },
    );
    expect(ranged.status).toBe(206);
    expect(ranged.body).toBe(partial);
    expect(ranged.headers["content-length"]).toBe(String(Buffer.byteLength(partial)));
    expect(ranged.headers["content-range"]).toBe(
      `bytes 0-${Buffer.byteLength(partial) - 1}/${Buffer.byteLength(partial) * 2}`,
    );
    expect(ranged.headers.etag).toBe('"partial"');
    expect(ranged.headers["accept-ranges"]).toBe("bytes");
    expect(ranged.headers["content-encoding"]).toBeUndefined();
    expect(ranged.headers.vary).toContain("Accept-Encoding");
  });

  test("streams identity when all proxy buffer reservations are occupied and reuses released slots", async () => {
    const body = "buffer admission ".repeat(128);
    const parkedResponses: ServerResponse[] = [];
    let parkResponses = true;
    const target = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      if (!parkResponses) {
        response.end(body);
        return;
      }
      response.write(body.slice(0, Math.floor(body.length / 2)));
      parkedResponses.push(response);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({ compression: "body" });
    const endpoint = new URL(`${info.url}__orkestrator/proxy/loopback/${address.port}/parked`);
    const openedHeaders: IncomingHttpHeaders[] = [];
    const startRequest = () =>
      new Promise<{
        headers: IncomingHttpHeaders;
        rawBody: Buffer;
      }>((resolve, reject) => {
        const request = httpRequest(
          {
            hostname: endpoint.hostname,
            port: endpoint.port,
            path: endpoint.pathname,
            headers: {
              authorization: `Bearer ${info.token}`,
              "accept-encoding": "gzip",
            },
          },
          (response) => {
            openedHeaders.push(response.headers);
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            response.on("aborted", () => reject(new Error("Response aborted")));
            response.on("error", reject);
            response.on("end", () =>
              resolve({
                headers: response.headers,
                rawBody: Buffer.concat(chunks),
              }),
            );
          },
        );
        request.on("error", reject);
        request.end();
      });
    // Every buffered body needs a codec slot from a separate pool of the same
    // size once it completes. Assert the pool is idle up front so a slot leaked
    // by an earlier test fails here instead of silently flipping one of the
    // expected gzip responses to identity.
    expect(activeDynamicCompressionCount()).toBe(0);
    expect(dynamicProxyCompressionBufferSnapshot()).toEqual({ activeCount: 0, activeBytes: 0 });

    const completed = Array.from({ length: MAX_CONCURRENT_DYNAMIC_COMPRESSIONS + 1 }, () =>
      startRequest(),
    );
    await waitUntil(
      () => parkedResponses.length === MAX_CONCURRENT_DYNAMIC_COMPRESSIONS + 1,
      "Proxy targets did not all reach the parked state",
    );
    await waitUntil(
      () => openedHeaders.length === 1,
      "Overflow proxy response did not begin streaming identity",
    );
    expect(openedHeaders[0]?.["content-encoding"]).toBeUndefined();
    // The reserved byte total must be the sum of the declared Content-Lengths,
    // which is what proves the admission call is wired to the declared size
    // rather than to some other eligible constant.
    expect(dynamicProxyCompressionBufferSnapshot()).toEqual({
      activeCount: MAX_CONCURRENT_DYNAMIC_COMPRESSIONS,
      activeBytes: MAX_CONCURRENT_DYNAMIC_COMPRESSIONS * Buffer.byteLength(body),
    });

    for (const response of parkedResponses) {
      response.end(body.slice(Math.floor(body.length / 2)));
    }
    const results = await Promise.all(completed);
    expect(results.filter((result) => result.headers["content-encoding"] === "gzip")).toHaveLength(
      MAX_CONCURRENT_DYNAMIC_COMPRESSIONS,
    );
    expect(
      results.filter((result) => result.headers["content-encoding"] === undefined),
    ).toHaveLength(1);

    parkResponses = false;
    const recovered = await requestUrl(endpoint.toString(), {
      headers: {
        authorization: `Bearer ${info.token}`,
        "accept-encoding": "gzip",
      },
    });
    expect(recovered.headers["content-encoding"]).toBe("gzip");
    expect(decodeResponseBody(recovered)).toBe(body);
    await waitUntil(
      () => dynamicProxyCompressionBufferSnapshot().activeCount === 0,
      "Proxy buffer reservations were not all returned",
    );
    expect(dynamicProxyCompressionBufferSnapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("aborts a buffered proxy body that stalls and returns its reservation", async () => {
    const recoveryBody = "stall recovery ".repeat(256);
    const stalled: ServerResponse[] = [];
    const target = createServer((request, response) => {
      if (request.url === "/recovery") {
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(recoveryBody),
        });
        response.end(recoveryBody);
        return;
      }
      // Headers and a first chunk arrive, then the upstream goes silent forever.
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": 8192,
      });
      response.write("partial");
      stalled.push(response);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({
      compression: "body",
      proxyBodyIdleTimeoutMs: 150,
    });
    const headers = {
      authorization: `Bearer ${info.token}`,
      "accept-encoding": "gzip",
    };
    const endpoint = (path: string) =>
      `${info.url}__orkestrator/proxy/loopback/${address.port}${path}`;

    const stalledResult = await requestUrl(endpoint("/stall"), { headers });
    expect(stalledResult.status).toBe(502);
    expect(stalledResult.body).toContain("stalled for 150 ms");
    expect(stalled).toHaveLength(1);

    // The stalled request must not have left its slot or its bytes behind.
    await waitUntil(
      () => dynamicProxyCompressionBufferSnapshot().activeCount === 0,
      "Stalled proxy body did not release its reservation",
    );
    expect(dynamicProxyCompressionBufferSnapshot()).toEqual({ activeCount: 0, activeBytes: 0 });

    const recovery = await requestUrl(endpoint("/recovery"), { headers });
    expect(recovery.status).toBe(200);
    expect(recovery.headers["content-encoding"]).toBe("gzip");
    expect(decodeResponseBody(recovery)).toBe(recoveryBody);
  });

  test("keeps a slow but progressing proxy body alive past the idle timeout", async () => {
    const chunk = "slow drip ".repeat(64);
    const chunkCount = 30;
    const body = chunk.repeat(chunkCount);
    const target = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      let written = 0;
      // Keep a wide ratio between progress and the idle deadline so ordinary
      // host contention cannot turn a progressing source into an intentional
      // idle timeout. The total run still exceeds the deadline, so every chunk
      // must rearm it for the response to finish.
      const writeNext = () => {
        response.write(chunk);
        written += 1;
        if (written === chunkCount) {
          response.end();
          return;
        }
        setTimeout(writeNext, 20);
      };
      setTimeout(writeNext, 20);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({
      compression: "body",
      proxyBodyIdleTimeoutMs: 500,
    });

    const result = await requestUrl(
      `${info.url}__orkestrator/proxy/loopback/${address.port}/slow`,
      {
        headers: {
          authorization: `Bearer ${info.token}`,
          "accept-encoding": "gzip",
        },
      },
    );
    expect(result.status).toBe(200);
    expect(result.headers["content-encoding"]).toBe("gzip");
    expect(decodeResponseBody(result)).toBe(body);
    expect(dynamicProxyCompressionBufferSnapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("streams ineligible proxy bodies as identity without changing their metadata", async () => {
    const large = "identity proxy ".repeat(256);
    const small = "small identity";
    const target = createServer((request, response) => {
      if (request.url === "/no-transform") {
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(large),
          "cache-control": "public, No-Transform",
          etag: '"no-transform"',
        });
        response.end(large);
        return;
      }
      if (request.url === "/head") {
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(large),
          etag: '"head"',
          "content-md5": "identity-md5",
          "content-digest": "sha-256=:identity:",
          "repr-digest": "sha-256=:identity:",
          digest: "sha-256=identity",
          "accept-ranges": "bytes",
        });
        response.end(large);
        return;
      }
      if (request.url === "/chunked") {
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          etag: '"chunked"',
        });
        response.write(large.slice(0, 100));
        response.end(large.slice(100));
        return;
      }
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(small),
        etag: '"small"',
      });
      response.end(small);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({ compression: "body" });
    const headers = {
      authorization: `Bearer ${info.token}`,
      "accept-encoding": "gzip",
    };
    const endpoint = (path: string) =>
      `${info.url}__orkestrator/proxy/loopback/${address.port}${path}`;

    const noTransform = await requestUrl(endpoint("/no-transform"), { headers });
    expect(noTransform.body).toBe(large);
    expect(noTransform.headers["content-encoding"]).toBeUndefined();
    expect(noTransform.headers["content-length"]).toBe(String(Buffer.byteLength(large)));
    expect(noTransform.headers.etag).toBe('"no-transform"');
    expect(noTransform.headers.vary).toBeUndefined();

    const head = await requestUrl(endpoint("/head"), { method: "HEAD", headers });
    expect(head.rawBody.byteLength).toBe(0);
    expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(large)));
    expect(head.headers["content-encoding"]).toBeUndefined();
    // The gateway transforms nothing for a HEAD, so the identity metadata it
    // reports stays internally consistent with the identity Content-Length it
    // also reports. Accept-Ranges is honest because ranged GETs are passed
    // through untransformed.
    expect(head.headers.etag).toBe('"head"');
    expect(head.headers["accept-ranges"]).toBe("bytes");
    expect(head.headers["repr-digest"]).toBe("sha-256=:identity:");
    expect(head.headers.digest).toBe("sha-256=identity");
    // Both of these are defined over the content-coded bytes, which a
    // corresponding GET may well have compressed.
    expect(head.headers["content-md5"]).toBeUndefined();
    expect(head.headers["content-digest"]).toBeUndefined();
    expect(head.headers.vary).toContain("Accept-Encoding");

    const chunked = await requestUrl(endpoint("/chunked"), { headers });
    expect(chunked.body).toBe(large);
    expect(chunked.headers["content-encoding"]).toBeUndefined();
    expect(chunked.headers.etag).toBe('"chunked"');
    expect(chunked.headers.vary).toContain("Accept-Encoding");

    const belowThreshold = await requestUrl(endpoint("/small"), { headers });
    expect(belowThreshold.body).toBe(small);
    expect(belowThreshold.headers["content-encoding"]).toBeUndefined();
    expect(belowThreshold.headers.etag).toBe('"small"');
    expect(belowThreshold.headers.vary).toContain("Accept-Encoding");
  });

  test("returns 502 and releases admission when an eligible buffered proxy body aborts", async () => {
    const recoveryBody = "recovered ".repeat(512);
    const target = createServer((request, response) => {
      if (request.url === "/recovery") {
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(recoveryBody),
        });
        response.end(recoveryBody);
        return;
      }
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": 4096,
      });
      response.write("partial");
      setTimeout(() => response.socket?.destroy(), 10);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { info } = await startGateway({ compression: "body" });
    const endpoint = `${info.url}__orkestrator/proxy/loopback/${address.port}/buffered-abort`;
    const headers = {
      authorization: `Bearer ${info.token}`,
      "accept-encoding": "gzip",
    };

    const aborted = await requestUrl(endpoint, { headers });
    expect(aborted.status).toBe(502);
    expect(JSON.parse(aborted.body).error).toMatch(/aborted|ECONNRESET|socket hang up|closed/i);

    const recovery = await requestUrl(endpoint.replace("buffered-abort", "recovery"), { headers });
    expect(recovery.status).toBe(200);
    expect(recovery.headers["content-encoding"]).toBe("gzip");
    expect(decodeResponseBody(recovery)).toBe(recoveryBody);
  });

  test("releases a proxy buffer reservation when the downstream disconnects while buffering", async () => {
    // Abruptly dropping a socket connected to Bun's in-process test server can
    // wedge the runner, so exercise the full disconnect lifecycle in a child.
    // All eight admission slots are occupied first: the recovery response can
    // be compressed only if the disconnected request releases its reservation.
    const dataDir = await createTempDir("ork-gateway-buffer-disconnect-");
    const rendererRoot = await createRendererRoot(dataDir);
    const scriptPath = path.join(dataDir, "buffer-disconnect-scenario.ts");
    const gatewayModule = path.resolve(import.meta.dir, "../../../apps/backend/src/gateway.ts");
    await writeFile(
      scriptPath,
      `
      import { createServer, request as httpRequest } from "node:http";
      import { connect } from "node:net";
      import { OrkestratorGateway } from ${JSON.stringify(gatewayModule)};

      // A hang watchdog: the scenario waits on real signals (eight parked
      // requests, the upstream's close, the recovery response) and boots a
      // gateway beside whatever else the host is running, so it must not be
      // a few seconds. It stays below the test's own budget.
      const failTimer = setTimeout(() => {
        console.log("TIMED_OUT");
        process.exit(1);
      }, 45000);
      const recoveryBody = "disconnect recovery ".repeat(256);
      let parked = 0;
      let closed = 0;
      const target = createServer((request, response) => {
        if (request.url === "/recovery") {
          response.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": Buffer.byteLength(recoveryBody),
          });
          response.end(recoveryBody);
          return;
        }
        parked += 1;
        request.socket.once("close", () => {
          closed += 1;
        });
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": 4096,
        });
        response.write("partial");
      });
      await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
      const targetPort = target.address().port;

      const gateway = new OrkestratorGateway({
        backend: { invoke: async () => null },
        dataDir: ${JSON.stringify(dataDir)},
        rendererRoot: ${JSON.stringify(rendererRoot)},
        bindAddress: "127.0.0.1",
        port: 0,
        compression: "body",
        env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456" },
        allowNonTailscaleBind: true,
      });
      const info = await gateway.start();
      if (!info) throw new Error("Gateway did not start");
      const gatewayUrl = new URL(info.url);
      const sockets = Array.from({ length: 8 }, (_, index) => {
        const socket = connect({
          host: gatewayUrl.hostname,
          port: Number(gatewayUrl.port),
        }, () => {
          socket.write([
            "GET /__orkestrator/proxy/loopback/" + targetPort + "/park/" + index + " HTTP/1.1",
            "Host: " + gatewayUrl.host,
            "Authorization: Bearer " + info.token,
            "Accept-Encoding: gzip",
            "",
            "",
          ].join("\\r\\n"));
        });
        socket.on("error", () => undefined);
        return socket;
      });

      while (parked < 8) await Bun.sleep(5);
      sockets[0].destroy();
      while (closed < 1) await Bun.sleep(5);

      const encoding = await new Promise((resolve, reject) => {
        const request = httpRequest({
          hostname: gatewayUrl.hostname,
          port: Number(gatewayUrl.port),
          path: "/__orkestrator/proxy/loopback/" + targetPort + "/recovery",
          headers: {
            authorization: "Bearer " + info.token,
            "accept-encoding": "gzip",
          },
        }, (response) => {
          response.resume();
          response.once("end", () => resolve(response.headers["content-encoding"]));
        });
        request.once("error", reject);
        request.end();
      });

      if (encoding !== "gzip") {
        console.log("RECOVERY_ENCODING=" + String(encoding));
        process.exit(1);
      }
      clearTimeout(failTimer);
      console.log("RESERVATION_RELEASED");
      process.exit(0);
    `,
    );

    const scenario = Bun.spawn([process.execPath, scriptPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      scenario.exited,
      new Response(scenario.stdout).text(),
      new Response(scenario.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(stdout).toContain("RESERVATION_RELEASED");
    expect(exitCode).toBe(0);
  });

  test("does not double encode an already encoded proxy response", async () => {
    const body = Buffer.from("already encoded ".repeat(512));
    const encoded = gzipSync(body);
    const target = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-encoding": "gzip",
        "content-length": encoded.byteLength,
      });
      response.end(encoded);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");

    const { info } = await startGateway({ compression: "on" });
    const result = await requestUrl(
      `${info.url}__orkestrator/proxy/loopback/${address.port}/encoded`,
      {
        headers: {
          authorization: `Bearer ${info.token}`,
          "accept-encoding": "br, gzip",
        },
      },
    );
    expect(result.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(result.rawBody)).toEqual(body);
  });

  test("terminates the downstream response when an upstream proxy aborts after headers", async () => {
    const target = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
      setTimeout(() => response.socket?.destroy(), 10);
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress !== "object")
      throw new Error("Target server did not bind");

    const { info } = await startGateway();
    await expect(
      requestUrl(`${info.url}__orkestrator/proxy/loopback/${targetAddress.port}/aborted`, {
        headers: { authorization: `Bearer ${info.token}` },
      }),
    ).rejects.toThrow("Response aborted");
  });

  test("rewrites loopback proxy redirects and target cookies into the proxy namespace", async () => {
    const target = createServer((request, response) => {
      if (request.url === "/relative") {
        response.writeHead(302, { location: "/next" });
        response.end();
        return;
      }
      if (request.url === "/absolute") {
        const address = target.address();
        if (!address || typeof address !== "object") throw new Error("Target server did not bind");
        response.writeHead(302, { location: `http://127.0.0.1:${address.port}/next?x=1` });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "Access-Control-Allow-Credentials": "true",
        "set-cookie": [
          "app_session=abc123; Path=/; HttpOnly",
          "orkestrator_gateway_auth=evil; Path=/",
        ],
      });
      response.end(JSON.stringify({ cookie: request.headers.cookie ?? "" }));
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress !== "object")
      throw new Error("Target server did not bind");

    const { info } = await startGateway();
    const proxyPrefix = `/__orkestrator/proxy/loopback/${targetAddress.port}`;

    try {
      const cookieResponse = await requestUrl(
        new URL(`${proxyPrefix}/cookies`, info.url).toString(),
        {
          headers: { authorization: `Bearer ${info.token}` },
        },
      );
      expect(cookieResponse.status).toBe(200);
      expect(cookieResponse.headers["set-cookie"]).toEqual([
        `app_session=abc123; Path=${proxyPrefix}/; HttpOnly`,
      ]);
      // A proxied service must not be able to inject its own CORS policy.
      expect(cookieResponse.headers["access-control-allow-origin"]).toBeUndefined();
      expect(cookieResponse.headers["access-control-allow-credentials"]).toBeUndefined();

      const relativeRedirect = await requestUrl(
        new URL(`${proxyPrefix}/relative`, info.url).toString(),
        {
          headers: { authorization: `Bearer ${info.token}` },
        },
      );
      expect(relativeRedirect.status).toBe(302);
      expect(relativeRedirect.headers.location).toBe(`${proxyPrefix}/next`);

      const absoluteRedirect = await requestUrl(
        new URL(`${proxyPrefix}/absolute`, info.url).toString(),
        {
          headers: { authorization: `Bearer ${info.token}` },
        },
      );
      expect(absoluteRedirect.status).toBe(302);
      expect(absoluteRedirect.headers.location).toBe(`${proxyPrefix}/next?x=1`);
    } finally {
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  test("cancels the upstream request when the proxy client disconnects", async () => {
    // Abruptly dropping an in-process connection to a Bun HTTP server wedges
    // the bun:test runner even after the scenario completes, so the whole
    // disconnect scenario runs in a subprocess and reports over stdout.
    const dataDir = await createTempDir("ork-gateway-disconnect-");
    const rendererRoot = await createRendererRoot(dataDir);
    const scriptPath = path.join(dataDir, "disconnect-scenario.ts");
    const gatewayModule = path.resolve(import.meta.dir, "../../../apps/backend/src/gateway.ts");
    await writeFile(
      scriptPath,
      `
      import { createServer } from "node:http";
      import { connect } from "node:net";
      import { OrkestratorGateway } from ${JSON.stringify(gatewayModule)};

      setTimeout(() => { console.log("TIMED_OUT"); process.exit(1); }, 8000);

      const target = createServer((request, response) => {
        request.socket.once("close", () => {
          console.log("UPSTREAM_CLOSED");
          process.exit(0);
        });
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.write("streaming");
      });
      await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
      const targetPort = target.address().port;

      const gateway = new OrkestratorGateway({
        backend: { invoke: async () => null },
        dataDir: ${JSON.stringify(dataDir)},
        rendererRoot: ${JSON.stringify(rendererRoot)},
        bindAddress: "127.0.0.1",
        port: 0,
        env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456" },
        allowNonTailscaleBind: true,
      });
      const info = await gateway.start();
      if (!info) throw new Error("Gateway did not start");
      const gatewayUrl = new URL(info.url);

      const socket = connect({ host: gatewayUrl.hostname, port: Number(gatewayUrl.port) }, () => {
        socket.write([
          "GET /__orkestrator/proxy/loopback/" + targetPort + "/stream HTTP/1.1",
          "Host: " + gatewayUrl.host,
          "Authorization: Bearer " + info.token,
          "",
          "",
        ].join("\\r\\n"));
      });
      socket.once("data", () => socket.destroy());
    `,
    );

    const scenario = Bun.spawn([process.execPath, scriptPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      scenario.exited,
      new Response(scenario.stdout).text(),
      new Response(scenario.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(stdout).toContain("UPSTREAM_CLOSED");
    expect(exitCode).toBe(0);
  });

  for (const streaming of [false, true]) {
    test(`a client disconnect after its upstream finished leaves the next request on that socket alone (${streaming ? "streaming" : "buffered"})`, async () => {
      // Runs in a child for the same reason as the disconnect test above. Request A's
      // upstream has ended while the gateway still compresses its body, so A's
      // keep-alive socket is back in the pool when A's client leaves. Request B
      // takes that socket and must not inherit A's disconnect.
      const dataDir = await createTempDir("ork-gateway-pooled-disconnect-");
      const rendererRoot = await createRendererRoot(dataDir);
      const scriptPath = path.join(dataDir, "pooled-disconnect-scenario.ts");
      const gatewayModule = path.resolve(import.meta.dir, "../../../apps/backend/src/gateway.ts");
      await writeFile(
        scriptPath,
        `
      import { randomBytes } from "node:crypto";
      import { createRequire } from "node:module";
      import { createServer, request as httpRequest, ServerResponse } from "node:http";
      import { connect } from "node:net";

      // The buffered case needs request A still in the gateway's codec when A's
      // client leaves. A large body was once slow enough to hold it there, but
      // Bun 1.5's zlib gzips 16 MB before request B arrives, so A was always
      // answered first. Hold the codec explicitly instead: the gateway's
      // one-shot gzip (promisified at load, so patched before the gateway is
      // imported) waits until A's client has gone. The real codec still runs.
      let codecHeld = false;
      let releaseCodec = () => {};
      const zlib = createRequire(import.meta.url)("node:zlib");
      const originalGzip = zlib.gzip;
      zlib.gzip = function (buffer, ...rest) {
        if (!${streaming} && buffer?.byteLength >= 1024 * 1024) {
          codecHeld = true;
          let resume = () => {};
          new Promise((resolve) => { resume = resolve; }).then(() => originalGzip.call(this, buffer, ...rest));
          releaseCodec = () => { releaseCodec = () => {}; resume(); };
          return;
        }
        return originalGzip.call(this, buffer, ...rest);
      };
      const { OrkestratorGateway } = await import(${JSON.stringify(gatewayModule)});
      // Started once the gateway is loaded: on a starved host loading it takes
      // longer than the whole scenario. A load that hangs is ended by the
      // parent's limit on this process (runScenarioScript).
      setTimeout(() => { console.log("TIMED_OUT"); process.exit(1); }, 25000);

      const body = randomBytes(${streaming ? 256 * 1024 : 12 * 1024 * 1024}).toString("base64");
      let downstreamFinished = false;
      // A's streaming response must still be unable to finish when A leaves.
      // Two things hold it, and which one does depends on the host's loopback
      // socket buffers, not on the gateway: when the coded body fits in them,
      // the gateway reaches end() and the hook below defers it; when it does
      // not, the paused client's backpressure stops the gateway's writes before
      // end(), so the hook never runs. Either one is the precondition.
      let downstreamDelayed = false;
      let downstreamBlocked = false;
      // Delay downstream finalization to model a slow drain independently of
      // kernel socket-buffer sizes. The actual HTTP upstream and pool stay real.
      // Held until A has left, not for a fixed time: on a starved host a second
      // could pass before B arrived, and A was then answered first every time.
      let releaseEnd = () => {};
      const originalEnd = ServerResponse.prototype.end;
      ServerResponse.prototype.end = function (...args) {
        if (${streaming} && this.socket?.localPort === Number(gatewayUrl.port) && this.req.url?.endsWith("/big")) {
          downstreamDelayed = true;
          releaseEnd = () => {
            releaseEnd = () => {};
            if (!this.destroyed) originalEnd.apply(this, args);
          };
          return this;
        }
        return originalEnd.apply(this, args);
      };
      const originalWriteHead = ServerResponse.prototype.writeHead;
      ServerResponse.prototype.writeHead = function (...args) {
        if (this.socket?.localPort === Number(gatewayUrl.port) && this.req.url?.endsWith("/big")) {
          this.once("finish", () => { downstreamFinished = true; });
          // Record backpressure on A's response: a write the socket refused
          // holds the body until the paused client reads, which it never does.
          const originalWrite = this.write;
          this.write = function (...writeArgs) {
            const accepted = originalWrite.apply(this, writeArgs);
            if (!accepted) downstreamBlocked = true;
            return accepted;
          };
          this.on("drain", () => { downstreamBlocked = false; });
        }
        return originalWriteHead.apply(this, args);
      };
      let onBig = () => {};
      let onHeld = () => {};
      let bigPort = 0;
      let heldPort = 0;
      let releaseHeld = () => {};
      const target = createServer((request, response) => {
        if (request.url === "/big") {
          bigPort = request.socket.remotePort;
          response.writeHead(200, {
            "content-type": ${JSON.stringify(streaming ? "text/event-stream" : "text/javascript")},
            "content-length": Buffer.byteLength(body),
          });
          response.end(body, () => onBig());
          return;
        }
        heldPort = request.socket.remotePort;
        releaseHeld = () => {
          response.writeHead(200, { "content-type": "application/octet-stream" });
          response.end("held");
        };
        onHeld();
      });
      await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
      const targetPort = target.address().port;

      const gateway = new OrkestratorGateway({
        backend: { invoke: async () => null },
        dataDir: ${JSON.stringify(dataDir)},
        rendererRoot: ${JSON.stringify(rendererRoot)},
        bindAddress: "127.0.0.1",
        port: 0,
        compression: ${JSON.stringify(streaming ? "on" : "body")},
        env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456" },
        allowNonTailscaleBind: true,
      });
      const info = await gateway.start();
      if (!info) throw new Error("Gateway did not start");
      const gatewayUrl = new URL(info.url);

      // Timing decides whether the scenario's preconditions hold, never its verdict.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        let answered = false;
        downstreamFinished = false;
        downstreamDelayed = false;
        downstreamBlocked = false;
        releaseCodec();
        codecHeld = false;
        const finishedBig = new Promise((resolve) => { onBig = resolve; });
        const clientA = connect({ host: gatewayUrl.hostname, port: Number(gatewayUrl.port) }, () => {
          clientA.write([
            "GET /__orkestrator/proxy/loopback/" + targetPort + "/big HTTP/1.1",
            "Host: " + gatewayUrl.host,
            "Authorization: Bearer " + info.token,
            "Accept-Encoding: gzip",
            "",
            "",
          ].join("\\r\\n"));
        });
        if (${streaming}) clientA.pause();
        clientA.on("data", () => { answered = true; });
        clientA.on("error", () => undefined);
        await finishedBig;
        // The gateway must have taken in all of A's body and be held on A's side
        // before B asks for a socket; how long that takes depends on the host.
        const heldBy = Date.now() + 5000;
        while (
          !(${streaming} ? downstreamDelayed || downstreamBlocked : codecHeld) &&
          Date.now() < heldBy
        ) {
          await Bun.sleep(5);
        }
        await Bun.sleep(100);

        const heldArrived = new Promise((resolve) => { onHeld = resolve; });
        const clientB = new Promise((resolve, reject) => {
          const request = httpRequest({
            hostname: gatewayUrl.hostname,
            port: Number(gatewayUrl.port),
            path: "/__orkestrator/proxy/loopback/" + targetPort + "/held",
            headers: { authorization: "Bearer " + info.token },
          }, (response) => {
            let text = "";
            response.on("data", (chunk) => { text += chunk; });
            response.once("end", () => resolve({ status: response.statusCode, text }));
          });
          request.once("error", reject);
          request.end();
        });
        await heldArrived;
        // Checked synchronously before A leaves, so neither hold can lapse in between.
        const preconditions = heldPort === bigPort && !answered && !downstreamFinished && (${streaming} ? downstreamDelayed || downstreamBlocked : codecHeld);
        clientA.destroy();
        await Bun.sleep(50);
        // A's codec finishes only now, after its client left.
        releaseCodec();
        releaseEnd();
        releaseHeld();
        const result = await clientB;
        if (!preconditions) continue;
        console.log(result.status === 200 && result.text === "held"
          ? "SECOND_REQUEST_SERVED"
          : "SECOND_REQUEST_FAILED " + result.status + " " + result.text);
        process.exit(0);
      }
      console.log("PRECONDITIONS_NEVER_HELD");
      process.exit(1);
    `,
      );

      const { exitCode, stdout, stderr } = await runScenarioScript(scriptPath);
      expect(stderr).toBe("");
      expect(stdout).toContain("SECOND_REQUEST_SERVED");
      expect(exitCode).toBe(0);
    });
  }

  test("a scenario child whose import never finishes is killed, not left running", async () => {
    const dataDir = await createTempDir("ork-gateway-stalled-import-");
    await writeFile(
      path.join(dataDir, "stalled-module.ts"),
      "setInterval(() => {}, 1_000);\nawait new Promise(() => {});\nexport {};\n",
    );
    const scriptPath = path.join(dataDir, "stalled-scenario.ts");
    await writeFile(
      scriptPath,
      'await import("./stalled-module.ts");\nsetTimeout(() => process.exit(1), 1);\n',
    );
    // It rejects only after the child has exited.
    await expect(runScenarioScript(scriptPath, 1_000)).rejects.toThrow(
      "did not exit within 1000 ms and was killed (SIGKILL)",
    );
  });

  test("serves renderer requests through a configured dev server proxy", async () => {
    const devServer = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`dev:${request.url}`);
    });
    await new Promise<void>((resolve) => devServer.listen(0, "127.0.0.1", resolve));
    const devAddress = devServer.address();
    if (!devAddress || typeof devAddress !== "object") throw new Error("Dev server did not bind");

    const dataDir = await createTempDir("ork-gateway-dev-");
    const rendererRoot = path.join(dataDir, "dist");
    await mkdir(rendererRoot);

    const gateway = new OrkestratorGateway({
      backend: { invoke: mock(async () => null) },
      dataDir,
      rendererRoot,
      rendererDevServerUrl: `http://127.0.0.1:${devAddress.port}`,
      bindAddress: "127.0.0.1",
      port: 0,
      env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456" },
      allowNonTailscaleBind: true,
    });
    gateways.push(gateway);
    const info = await gateway.start();

    try {
      const response = await requestUrl(`${info!.url}src/main.tsx?dev=1`, {
        headers: { authorization: `Bearer ${info!.token}` },
      });
      expect(response.status).toBe(200);
      expect(response.body).toBe("dev:/src/main.tsx?dev=1");
    } finally {
      await new Promise<void>((resolve) => devServer.close(() => resolve()));
    }
  });

  test("stops promptly and disconnects an active streaming proxy response", async () => {
    const target = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("streaming");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress !== "object")
      throw new Error("Target server did not bind");

    const { gateway, info } = await startGateway();
    const request = httpRequest(
      `${info.url}__orkestrator/proxy/loopback/${targetAddress.port}/stream`,
      {
        headers: { authorization: `Bearer ${info.token}` },
      },
    );
    let resolveResponseClosed: () => void = () => undefined;
    const responseClosed = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    const responseStarted = new Promise<void>((resolve, reject) => {
      request.once("response", (response) => {
        response.once("close", resolveResponseClosed);
        response.once("data", () => resolve());
        response.once("error", reject);
      });
      request.once("error", reject);
    });
    request.end();

    try {
      await responseStarted;
      await Promise.race([
        gateway.stop(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Gateway stop timed out")), 1_000),
        ),
      ]);
      await expect(responseClosed).resolves.toBeUndefined();
    } finally {
      request.destroy();
      target.closeAllConnections();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  test("destroys the SSE compressor when writeHead fails and releases its lease", () => {
    const metrics = new GatewayMetricsStore("on");
    const releaseLease = metrics.tryStartStreamingCompression("proxied");
    expect(releaseLease).toBeFunction();
    const compressor = createGzip();
    const recordedFailures: number[] = [];

    expect(() =>
      startProxiedEventStreamGzip({
        proxyResponse: new PassThrough(),
        response: {
          writeHead: () => {
            throw new Error("writeHead failed");
          },
        } as unknown as ServerResponse,
        responseStatus: 200,
        responseHeaders: { etag: '"identity"' },
        recordSourceBytes: () => undefined,
        recordEncodedBytes: () => undefined,
        recordFailure: () => recordedFailures.push(1),
        releaseLease: releaseLease!,
        onError: () => undefined,
        onFinish: () => undefined,
        compressor,
      }),
    ).toThrow("writeHead failed");

    expect(compressor.destroyed).toBe(true);
    expect(recordedFailures).toEqual([]);
    releaseLease?.();
    expect(metrics.snapshot().compression).toMatchObject({
      streamingActive: 0,
      streamingFailures: 0,
    });
  });

  test("counts only codec faults as proxied SSE compression failures", async () => {
    const metrics = new GatewayMetricsStore("on");
    const source = new PassThrough();
    const downstream = new PassThrough();
    source.on("error", () => undefined);
    downstream.on("error", () => undefined);
    Object.assign(downstream, { writeHead: () => undefined, flushHeaders: () => undefined });
    const failures: Error[] = [];
    const pipelineErrors: Error[] = [];

    const compressor = startProxiedEventStreamGzip({
      proxyResponse: source,
      response: downstream as unknown as ServerResponse,
      responseStatus: 200,
      responseHeaders: {},
      recordSourceBytes: (bytes) => metrics.recordStreamingCompressionSourceBytes(bytes),
      recordEncodedBytes: (bytes) => metrics.recordStreamingCompressionEncodedBytes(bytes),
      recordFailure: () => metrics.recordStreamingCompressionFailure(),
      releaseLease: metrics.tryStartStreamingCompression("proxied") ?? (() => undefined),
      onError: (error) => pipelineErrors.push(error),
      onFinish: () => undefined,
    });

    source.write("data: hello\n\n");
    await waitUntil(
      () =>
        metrics.snapshot().compression.streamingSourceBytes > 0 &&
        metrics.snapshot().compression.streamingEncodedBytes > 0,
      "Proxied SSE compression bytes were not recorded",
    );
    expect(metrics.snapshot().compression.streamingFailures).toBe(0);

    downstream.destroy();
    await waitUntil(
      () => pipelineErrors.length === 1,
      "Client disconnect did not finish the pipeline",
    );
    expect(metrics.snapshot().compression).toMatchObject({
      streamingActive: 0,
      streamingFailures: 0,
    });
    expect(compressor.destroyed).toBe(true);

    const failingSource = new PassThrough();
    const failingDownstream = new PassThrough();
    failingSource.on("error", () => undefined);
    failingDownstream.on("error", () => undefined);
    Object.assign(failingDownstream, {
      writeHead: () => undefined,
      flushHeaders: () => undefined,
    });
    const failingCompressor = startProxiedEventStreamGzip({
      proxyResponse: failingSource,
      response: failingDownstream as unknown as ServerResponse,
      responseStatus: 200,
      responseHeaders: {},
      recordSourceBytes: () => undefined,
      recordEncodedBytes: () => undefined,
      recordFailure: () => metrics.recordStreamingCompressionFailure(),
      releaseLease: metrics.tryStartStreamingCompression("proxied") ?? (() => undefined),
      onError: (error) => failures.push(error),
      onFinish: () => undefined,
    });
    failingCompressor.destroy(new Error("codec failed"));
    await waitUntil(
      () => metrics.snapshot().compression.streamingFailures === 1,
      "Codec failure was not recorded",
    );
    await waitUntil(() => failures.length === 1, "Codec failure did not fail the proxy");
    expect(failingCompressor.destroyed).toBe(true);
    expect(metrics.snapshot().compression.streamingActive).toBe(0);
  });

  test("compresses a proxied event stream, records bytes, and ignores client disconnects", async () => {
    const target = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        etag: '"sse"',
      });
      response.write("data: first\n\n");
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { gateway, info } = await startGateway({ compression: "on" });
    const endpoint = new URL(`${info.url}__orkestrator/proxy/loopback/${address.port}/events`);

    const { promise: firstFrame, resolve, reject } = Promise.withResolvers<string>();
    const downstream = httpRequest(
      {
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: endpoint.pathname,
        headers: {
          authorization: `Bearer ${info.token}`,
          "accept-encoding": "gzip",
        },
      },
      (response) => {
        expect(response.headers["content-encoding"]).toBe("gzip");
        expect(response.headers.etag).toBeUndefined();
        const decoder = createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
        response.pipe(decoder);
        decoder.once("data", (chunk) => resolve(chunk.toString("utf8")));
        decoder.once("error", reject);
      },
    );
    downstream.once("error", reject);
    downstream.end();

    await expect(firstFrame).resolves.toContain("data: first");
    const openMetrics = await readGatewayMetrics(info);
    expect(openMetrics.compression).toMatchObject({
      streamingActive: 1,
      streamingStarted: 1,
      streamingDeclined: 0,
      streamingFailures: 0,
    });
    expect(openMetrics.compression.streamingSourceBytes).toBeGreaterThan(0);
    expect(openMetrics.compression.streamingEncodedBytes).toBeGreaterThan(0);

    downstream.destroy();
    await waitUntil(
      () =>
        (
          gateway as unknown as {
            metrics: { snapshot(): { compression: { streamingActive: number } } };
          }
        ).metrics.snapshot().compression.streamingActive === 0,
      "Proxied SSE lease was not released after disconnect",
    );
    expect((await readGatewayMetrics(info)).compression).toMatchObject({
      streamingActive: 0,
      streamingFailures: 0,
    });
  });

  test("falls back to identity for proxied SSE when the streaming compression pool is full", async () => {
    const target = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
      });
      response.write("data: identity-fallback\n\n");
    });
    auxiliaryServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const address = target.address();
    if (!address || typeof address !== "object") throw new Error("Target server did not bind");
    const { gateway, info } = await startGateway({ compression: "on" });
    const occupied = [];
    for (let index = 0; index < MAX_CONCURRENT_STREAMING_COMPRESSIONS; index += 1) {
      occupied.push(await openCompressedEventStream(gateway, info));
    }

    const endpoint = new URL(`${info.url}__orkestrator/proxy/loopback/${address.port}/events`);
    const identity = await new Promise<{ encoding: string | undefined; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            hostname: endpoint.hostname,
            port: endpoint.port,
            path: endpoint.pathname,
            headers: {
              authorization: `Bearer ${info.token}`,
              "accept-encoding": "gzip",
            },
          },
          (response) => {
            response.once("data", (chunk) => {
              resolve({
                encoding: response.headers["content-encoding"],
                body: Buffer.from(chunk).toString("utf8"),
              });
              request.destroy();
            });
            response.once("error", reject);
          },
        );
        request.on("error", reject);
        request.end();
      },
    );

    expect(identity.encoding).toBeUndefined();
    expect(identity.body).toContain("data: identity-fallback");
    expect((await readGatewayMetrics(info)).compression).toMatchObject({
      streamingActive: MAX_CONCURRENT_STREAMING_COMPRESSIONS,
      streamingDeclined: 1,
    });
    for (const stream of occupied) stream.close();
  });
});
