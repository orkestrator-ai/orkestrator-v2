/**
 * The client hop of the command node's relay is compressed the way the
 * gateway compresses its own responses (plan item 2009, G-1), and a relayed
 * invoke body is forwarded as read (G-6).
 */
import { describe, expect, mock, test } from "bun:test";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  createGunzip,
  createGzip,
  deflateSync,
  gunzipSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";

import type { BackendId } from "@orkestrator/protocol/federation";
import { MULTIPLEXED_RELAY_EVENTS_PATH } from "@orkestrator/protocol/multiplexed-relay-events";

import {
  dynamicProxyCompressionBufferBudget,
  MAX_CONCURRENT_STREAMING_COMPRESSIONS,
  type GatewayMetricsStore,
} from "../src/gateway-support-core.js";
import { auxiliaryServers, requestUrl, startGateway, waitUntil } from "./gateway-test-harness.js";

const LEAF = "bk_leaf" as BackendId;

type Seen = { url: string; headers: IncomingHttpHeaders; body: Buffer };

async function fakeLeaf(
  handler: (request: IncomingMessage, response: ServerResponse, body: Buffer) => void,
) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      seen.push({ url: request.url ?? "", headers: request.headers, body });
      handler(request, response, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  auxiliaryServers.push(server);
  const port = (server.address() as { port: number }).port;
  return { baseUrl: `http://127.0.0.1:${port}`, seen };
}

async function commandFor(baseUrl: string, target: { localNetwork?: boolean } = {}) {
  return startGateway({
    nodeHooks: {
      isPortalOriginAllowed: mock(() => false),
      noteControllerContact: mock(() => undefined),
      relayTarget: (nodeId: string) =>
        nodeId === LEAF ? { baseUrl, headers: {}, ...target } : null,
      relayWorkspaceOpen: () => true,
    },
  });
}

const invokeUrl = (base: string) =>
  new URL(`/__orkestrator/nodes/${LEAF}/__orkestrator/invoke`, base).toString();

function relayedInvoke(
  base: string,
  token: string,
  acceptEncoding: string | null,
  body = JSON.stringify({ command: "get_projects", args: {} }),
) {
  return requestUrl(invokeUrl(base), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(acceptEncoding === null ? {} : { "accept-encoding": acceptEncoding }),
    },
    body,
  });
}

function decoded(response: { headers: IncomingHttpHeaders; rawBody: Buffer }): string {
  const encoding = response.headers["content-encoding"];
  if (encoding === "gzip") return gunzipSync(response.rawBody).toString("utf8");
  if (encoding === "br") return brotliDecompressSync(response.rawBody).toString("utf8");
  expect(encoding).toBeUndefined();
  return response.rawBody.toString("utf8");
}

const LARGE = JSON.stringify({ result: { text: "relayed transcript line\n".repeat(4096) } });

describe("relayed buffered responses (G-1)", () => {
  test("keeps gateway Origin variation alongside leaf and compression variation", async () => {
    let leafVary: string | undefined;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": Buffer.byteLength(LARGE),
        "cache-control": "public, max-age=60",
        ...(leafVary ? { vary: leafVary } : {}),
      });
      response.end(LARGE);
    });
    const { info } = await commandFor(leaf.baseUrl);
    const url = new URL(
      `/__orkestrator/nodes/${LEAF}/__orkestrator/proxy/loopback/1234/a`,
      info.url,
    );
    const origin = url.origin;
    const read = (encoding: string) =>
      requestUrl(url.href, {
        headers: { authorization: `Bearer ${info.token}`, origin, "accept-encoding": encoding },
      });

    for (const encoding of ["identity", "gzip"]) {
      const reply = await read(encoding);
      expect(reply.status).toBe(200);
      expect(reply.headers["access-control-allow-origin"]).toBe(origin);
      expect(reply.headers.vary).toBe("Origin, Accept-Encoding");
      expect(reply.headers["content-encoding"] ?? "identity").toBe(encoding);
    }
    leafVary = "accept-language, origin";
    expect((await read("gzip")).headers.vary).toBe("Origin, accept-language, Accept-Encoding");
    leafVary = "*";
    expect((await read("gzip")).headers.vary).toBe("*");
  });

  test("revalidates a compressed preview with its relay validator", async () => {
    const leafTag = 'W/"asset,revision|ork:s:gzip"';
    const leaf = await fakeLeaf((request, response) => {
      const headers = { etag: leafTag, "cache-control": "public, max-age=0" };
      if (request.headers["if-none-match"] === leafTag) {
        response.writeHead(304, headers).end();
        return;
      }
      response.writeHead(200, {
        ...headers,
        "content-type": "application/javascript",
        "content-length": Buffer.byteLength(LARGE),
      });
      response.end(LARGE);
    });
    const { info } = await commandFor(leaf.baseUrl);
    const url = new URL(
      `/__orkestrator/nodes/${LEAF}/__orkestrator/proxy/loopback/1234/a.js`,
      info.url,
    );
    const headers = { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" };
    const first = await requestUrl(url.href, { headers });
    expect(first.status).toBe(200);
    expect(first.headers["content-encoding"]).toBe("gzip");
    expect(decoded(first)).toBe(LARGE);
    expect(first.headers.etag).toBe('W/"asset,revision|ork:s:gzip|ork-relay:w:gzip"');
    const revalidated = await requestUrl(url.href, {
      headers: { ...headers, "if-none-match": first.headers.etag! },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.etag).toBe(first.headers.etag);
    expect(revalidated.headers.vary).toBe("Accept-Encoding");
    expect(revalidated.rawBody.byteLength).toBe(0);
    expect(leaf.seen.at(-1)?.headers["if-none-match"]).toBe(leafTag);
  });

  test("a JSON answer over the threshold is compressed for a client that asked, and decodes to the leaf's body", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(LARGE),
      });
      response.end(LARGE);
    });
    const { info } = await commandFor(leaf.baseUrl);

    const gzip = await relayedInvoke(info.url, info.token, "gzip");
    expect(gzip.status).toBe(200);
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(gzip.headers.vary).toContain("Accept-Encoding");
    expect(gzip.rawBody.byteLength).toBeLessThan(Buffer.byteLength(LARGE) / 10);
    expect(Number(gzip.headers["content-length"])).toBe(gzip.rawBody.byteLength);
    expect(decoded(gzip)).toBe(LARGE);

    const br = await relayedInvoke(info.url, info.token, "br, gzip");
    expect(br.headers["content-encoding"]).toBe("br");
    expect(decoded(br)).toBe(LARGE);

    for (const identity of ["identity", null]) {
      const plain = await relayedInvoke(info.url, info.token, identity);
      expect(plain.status).toBe(200);
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.body).toBe(LARGE);
      expect(plain.headers.vary).toBe("Accept-Encoding");
    }
  });

  test("identity fallback under buffer exhaustion preserves Vary", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(LARGE),
        "cache-control": "public, max-age=60",
        vary: "Origin",
      });
      response.end(LARGE);
    });
    const { info } = await commandFor(leaf.baseUrl);
    const release = dynamicProxyCompressionBufferBudget.tryReserve(64 * 1024 * 1024);
    expect(release).not.toBeNull();
    try {
      const plain = await relayedInvoke(info.url, info.token, "gzip");
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.headers.vary).toBe("Origin, Accept-Encoding");
      expect(plain.body).toBe(LARGE);
    } finally {
      release?.();
    }
  });

  test("a body the leaf compressed reaches a client that takes the coding byte for byte", async () => {
    let coding: "gzip" | "br" = "gzip";
    let coded = Buffer.alloc(0);
    const leaf = await fakeLeaf((_request, response) => {
      // Levels the command node never uses, so equal bytes prove no second encode.
      coded =
        coding === "gzip"
          ? gzipSync(LARGE, { level: 1 })
          : brotliCompressSync(LARGE, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": coding,
        "content-length": coded.byteLength,
        vary: "Origin",
      });
      response.end(coded);
    });
    const { gateway, info } = await commandFor(leaf.baseUrl);
    for (coding of ["gzip", "br"] as const) {
      const relayed = await relayedInvoke(info.url, info.token, "gzip, br");
      expect(relayed.status).toBe(200);
      expect(relayed.headers["content-encoding"]).toBe(coding);
      expect(relayed.headers["content-length"]).toBe(String(coded.byteLength));
      expect(relayed.headers.vary).toBe("Origin, Accept-Encoding");
      expect(relayed.rawBody.equals(coded)).toBe(true);
      expect(decoded(relayed)).toBe(LARGE);
    }
    const { metrics } = (gateway as unknown as { context: { metrics: GatewayMetricsStore } })
      .context;
    expect(metrics.snapshot().compression.streamingActive).toBe(0);
  });

  test("a client that does not take the leaf's coding never receives it", async () => {
    let coding = "gzip";
    let compress: (source: string) => Buffer = gzipSync;
    const leaf = await fakeLeaf((_request, response) => {
      const coded = compress(LARGE);
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": coding,
        "content-length": coded.byteLength,
      });
      response.end(coded);
    });
    const { info } = await commandFor(leaf.baseUrl);
    for (const [leafCoding, encode] of [
      ["gzip", gzipSync],
      ["br", brotliCompressSync],
      ["deflate", deflateSync],
      ["zstd", zstdCompressSync],
    ] as const) {
      coding = leafCoding;
      compress = encode;
      for (const accept of ["identity", null]) {
        const plain = await relayedInvoke(info.url, info.token, accept);
        expect(plain.headers["content-encoding"]).toBeUndefined();
        expect(plain.body).toBe(LARGE);
      }
      // It takes one coding, not this one: decoded here and coded as asked.
      const other = leafCoding === "gzip" ? "br" : "gzip";
      const recoded = await relayedInvoke(info.url, info.token, `${other}, ${leafCoding};q=0`);
      expect(recoded.headers["content-encoding"]).toBe(other);
      expect(decoded(recoded)).toBe(LARGE);
    }
  });

  test("a coded body the relay cannot decode reaches only a client that takes the coding", async () => {
    const coded = brotliCompressSync(LARGE);
    let answer: { status: number; coding: string; body: Buffer };
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(answer.status, {
        "content-type": "application/json",
        "content-encoding": answer.coding,
        "content-length": answer.body.byteLength,
        ...(answer.status === 206
          ? { "content-range": `bytes 0-${answer.body.byteLength - 1}/${coded.byteLength}` }
          : {}),
      });
      response.end(answer.body);
    });
    const { info } = await commandFor(leaf.baseUrl);
    const cases = [
      // Part of a coded body has no decoding of its own.
      [{ status: 206, coding: "br", body: coded.subarray(0, 40) }, "gzip, br"],
      [{ status: 206, coding: "zstd", body: Buffer.from("part") }, "gzip, zstd"],
      // Codings this relay does not know, one of them two layers.
      [{ status: 200, coding: "x-custom", body: Buffer.from("opaque") }, "gzip, x-custom"],
      [{ status: 200, coding: "gzip, br", body: Buffer.from("stacked") }, "gzip, br"],
    ] as const;
    for (const [next, accepting] of cases) {
      answer = next;
      const refused = await relayedInvoke(info.url, info.token, "gzip");
      expect(refused.status).toBe(502);
      expect(refused.headers["content-encoding"]).toBeUndefined();
      expect(refused.headers["content-range"]).toBeUndefined();
      expect(refused.json()).toEqual({
        error: "The node answered in an encoding this client cannot read.",
      });
      const accepted = await relayedInvoke(info.url, info.token, accepting);
      expect(accepted.status).toBe(next.status);
      expect(accepted.headers["content-encoding"]).toBe(next.coding);
      expect(accepted.headers.vary).toContain("Accept-Encoding");
      expect(accepted.rawBody.equals(next.body)).toBe(true);
    }
  });

  test("a corrupt coded body is never relayed as if it were whole", async () => {
    let truncate = false;
    const leaf = await fakeLeaf((_request, response) => {
      const coded = gzipSync(LARGE);
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": coded.byteLength,
      });
      if (truncate) {
        response.write(coded.subarray(0, coded.byteLength / 2));
        setTimeout(() => response.socket?.destroy(), 20);
      } else response.end(Buffer.alloc(coded.byteLength, 1));
    });
    const { info } = await commandFor(leaf.baseUrl);
    // Decoding it here fails, before anything was sent.
    const corrupt = await relayedInvoke(info.url, info.token, "br");
    expect(corrupt.status).toBe(502);
    expect(corrupt.headers["content-encoding"]).toBeUndefined();
    // Passed through, the head is already out: the connection drops short.
    truncate = true;
    await expect(relayedInvoke(info.url, info.token, "gzip")).rejects.toThrow();
  });

  test("a small answer, an uncompressible one and a no-transform one go out as they came", async () => {
    let type = "application/json";
    let payload: Buffer = Buffer.from('{"result":{"ok":true}}');
    let noTransform = false;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, {
        "content-type": type,
        "content-length": payload.byteLength,
        ...(noTransform ? { "cache-control": "no-transform" } : {}),
      });
      response.end(payload);
    });
    const { info } = await commandFor(leaf.baseUrl);
    const small = await relayedInvoke(info.url, info.token, "gzip");
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body).toBe('{"result":{"ok":true}}');

    // A buffered body the leaf marked `no-transform` passes untouched.
    type = "application/json";
    payload = Buffer.from(JSON.stringify({ result: "x".repeat(8 * 1024) }));
    noTransform = true;
    const marked = await relayedInvoke(info.url, info.token, "gzip");
    expect(marked.headers["content-encoding"]).toBeUndefined();
    expect(marked.rawBody.equals(payload)).toBe(true);
    noTransform = false;

    type = "image/png";
    payload = Buffer.alloc(64 * 1024, 7);
    const image = await relayedInvoke(info.url, info.token, "gzip");
    expect(image.headers["content-encoding"]).toBeUndefined();
    expect(image.rawBody.equals(payload)).toBe(true);
  });

  test("never sends a content-encoding that does not match its bytes, on errors and on a truncated leaf answer", async () => {
    let mode: "error" | "truncated" = "error";
    const leaf = await fakeLeaf((_request, response) => {
      if (mode === "error") {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "x".repeat(8192) }));
        return;
      }
      // Promises more than it sends, then drops the connection.
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(LARGE),
      });
      response.write(LARGE.slice(0, 4096));
      setTimeout(() => response.socket?.destroy(), 20);
    });
    const { info } = await commandFor(leaf.baseUrl);

    const error = await relayedInvoke(info.url, info.token, "gzip");
    expect(error.status).toBe(500);
    // Whatever it carries, the header describes the bytes.
    expect(JSON.parse(decoded(error))).toEqual({ error: "x".repeat(8192) });

    mode = "truncated";
    const truncated = await relayedInvoke(info.url, info.token, "gzip");
    expect(truncated.status).toBe(502);
    expect(truncated.headers["content-encoding"]).toBeUndefined();
    expect(truncated.json()).toEqual({
      error: "The node did not answer through the command node.",
    });
  });

  test("a leaf on this machine or its LAN is asked for identity; another leaf gets the client's accept-encoding", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"result":null}');
    });
    const local = await commandFor(leaf.baseUrl, { localNetwork: true });
    await relayedInvoke(local.info.url, local.info.token, "gzip, br");
    expect(leaf.seen.at(-1)?.headers["accept-encoding"]).toBe("identity");

    const remote = await commandFor(leaf.baseUrl, { localNetwork: false });
    await relayedInvoke(remote.info.url, remote.info.token, "gzip, br");
    expect(leaf.seen.at(-1)?.headers["accept-encoding"]).toBe("gzip, br");
  });
});

/** The head a leaf gateway writes on its event stream (`gateway-handlers.ts`). */
const LEAF_EVENT_STREAM_HEAD = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
};

/** Opens a raw relayed stream and gunzips it as it arrives. */
function openRawStream(url: string, token: string, acceptEncoding: string) {
  const text: string[] = [];
  let encoding: string | undefined;
  let cacheControl: string | undefined;
  let status = 0;
  const request = httpRequest(
    url,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "text/event-stream",
        "accept-encoding": acceptEncoding,
      },
    },
    (response) => {
      status = response.statusCode ?? 0;
      encoding = response.headers["content-encoding"];
      cacheControl = response.headers["cache-control"];
      const source = encoding === "gzip" ? response.pipe(createGunzip()) : response;
      source.on("data", (chunk: Buffer) => text.push(chunk.toString("utf8")));
      source.on("error", () => undefined);
    },
  );
  request.on("error", () => undefined);
  request.end();
  return {
    text: () => text.join(""),
    encoding: () => encoding,
    cacheControl: () => cacheControl,
    status: () => status,
    close: () => request.destroy(),
  };
}

describe("relayed streams (G-1)", () => {
  test("a relayed event stream is gzip and delivers each frame without waiting for the next", async () => {
    let leafResponse: ServerResponse | null = null;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, LEAF_EVENT_STREAM_HEAD);
      response.write('data: {"event":"one","payload":1}\n\n');
      leafResponse = response;
    });
    const { info } = await commandFor(leaf.baseUrl);
    const stream = openRawStream(
      new URL(`/__orkestrator/nodes/${LEAF}/__orkestrator/events`, info.url).toString(),
      info.token,
      "gzip",
    );
    await waitUntil(() => stream.text().includes('"one"'), "the first frame arrived alone");
    expect(stream.status()).toBe(200);
    // The leaf's `no-transform` stream is gzip on the client hop, as the leaf
    // itself would serve it, and still tells anything downstream not to touch it.
    expect(stream.encoding()).toBe("gzip");
    expect(stream.cacheControl()).toBe("no-store, no-transform");
    leafResponse!.write('data: {"event":"two","payload":2}\n\n');
    await waitUntil(() => stream.text().includes('"two"'), "the second frame arrived");
    expect(stream.text()).toBe(
      'data: {"event":"one","payload":1}\n\ndata: {"event":"two","payload":2}\n\n',
    );
    stream.close();
  });

  test("a client that did not ask for gzip gets the stream identity", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, LEAF_EVENT_STREAM_HEAD);
      response.write('data: {"event":"one","payload":1}\n\n');
    });
    const { info } = await commandFor(leaf.baseUrl);
    const stream = openRawStream(
      new URL(`/__orkestrator/nodes/${LEAF}/__orkestrator/events`, info.url).toString(),
      info.token,
      "identity",
    );
    await waitUntil(() => stream.text().includes('"one"'), "the frame arrived");
    expect(stream.encoding()).toBeUndefined();
    stream.close();
  });

  test("loopback SSE respects the application's no-transform directive", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, LEAF_EVENT_STREAM_HEAD);
      response.end("data: one\n\n");
    });
    const { info } = await commandFor(leaf.baseUrl);
    const response = await requestUrl(
      new URL(
        `/__orkestrator/nodes/${LEAF}/__orkestrator/proxy/loopback/1234/`,
        info.url,
      ).toString(),
      { headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" } },
    );
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("no-store, no-transform");
    expect(response.body).toBe("data: one\n\n");
  });

  test("an unknown-length pre-encoded loopback body passes through and delivers bytes before EOF", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      const gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
      gzip.pipe(response);
      response.once("close", () => gzip.destroy());
      gzip.write("first preview chunk");
    });
    const { gateway, info } = await commandFor(leaf.baseUrl);
    const { metrics } = (gateway as unknown as { context: { metrics: GatewayMetricsStore } })
      .context;
    const stream = openRawStream(
      new URL(
        `/__orkestrator/nodes/${LEAF}/__orkestrator/proxy/loopback/1234/`,
        info.url,
      ).toString(),
      info.token,
      "gzip",
    );
    try {
      await waitUntil(
        () => stream.text().includes("first preview chunk"),
        "initial stream bytes never arrived",
      );
      expect(stream.encoding()).toBe("gzip");
      expect(stream.status()).toBe(200);
      // The gzip is the leaf's own: no compressor slot is used here.
      expect(metrics.snapshot().compression.streamingActive).toBe(0);
    } finally {
      stream.close();
    }
  });

  test("an unknown-length identity text body is gzip per chunk, and identity with no free slot", async () => {
    let leafResponse: ServerResponse | null = null;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.write("<p>first</p>");
      leafResponse = response;
    });
    const { gateway, info } = await commandFor(leaf.baseUrl);
    const { metrics } = (gateway as unknown as { context: { metrics: GatewayMetricsStore } })
      .context;
    const url = new URL(
      `/__orkestrator/nodes/${LEAF}/__orkestrator/proxy/loopback/1234/`,
      info.url,
    ).toString();
    const stream = openRawStream(url, info.token, "gzip");
    try {
      await waitUntil(() => stream.text() === "<p>first</p>", "first chunk never arrived");
      expect(stream.encoding()).toBe("gzip");
      expect(metrics.snapshot().compression.streamingByKind["unsized-body"]).toEqual({
        started: 1,
        declined: 0,
      });
      // The second chunk arrives without waiting for the end.
      (leafResponse as ServerResponse | null)?.write("<p>second</p>");
      await waitUntil(
        () => stream.text() === "<p>first</p><p>second</p>",
        "second chunk never arrived",
      );

      const held: Array<() => void> = [];
      while (
        metrics.snapshot().compression.streamingActive < MAX_CONCURRENT_STREAMING_COMPRESSIONS
      ) {
        const release = metrics.tryStartStreamingCompression("events");
        if (!release) break;
        held.push(release);
      }
      const identity = openRawStream(url, info.token, "gzip");
      try {
        await waitUntil(() => identity.text() === "<p>first</p>", "identity chunk never arrived");
        expect(identity.encoding()).toBeUndefined();
        expect(metrics.snapshot().compression.streamingByKind["unsized-body"].declined).toBe(1);
      } finally {
        identity.close();
        for (const release of held) release();
      }
    } finally {
      stream.close();
    }
  });

  test("a coded event stream passes through frame by frame without a compressor slot", async () => {
    let gzip: ReturnType<typeof createGzip> | null = null;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { ...LEAF_EVENT_STREAM_HEAD, "content-encoding": "gzip" });
      gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
      gzip.pipe(response);
      gzip.write('data: {"event":"one"}\n\n');
    });
    const { gateway, info } = await commandFor(leaf.baseUrl);
    const { metrics } = (gateway as unknown as { context: { metrics: GatewayMetricsStore } })
      .context;
    const url = new URL(`/__orkestrator/nodes/${LEAF}/__orkestrator/events`, info.url).toString();
    const stream = openRawStream(url, info.token, "gzip");
    await waitUntil(() => stream.text().includes('"one"'), "the first frame");
    expect(stream.encoding()).toBe("gzip");
    expect(stream.cacheControl()).toBe("no-store, no-transform");
    expect(metrics.snapshot().compression.streamingActive).toBe(0);
    gzip!.write('data: {"event":"two"}\n\n');
    await waitUntil(() => stream.text().includes('"two"'), "the next frame alone");
    stream.close();
    gzip!.destroy();

    // A client without gzip still gets each frame, decoded here.
    const plain = openRawStream(url, info.token, "br");
    await waitUntil(() => plain.text().includes('"one"'), "the first decoded frame");
    expect(plain.encoding()).toBeUndefined();
    gzip!.write('data: {"event":"two"}\n\n');
    await waitUntil(() => plain.text().includes('"two"'), "the next decoded frame alone");
    plain.close();
    gzip!.destroy();
  });

  test("streaming slots fall back to identity and recover on disconnect and clean EOF", async () => {
    let finite = false;
    const payload = 'data: {"event":"one","payload":1}\n\n';
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, LEAF_EVENT_STREAM_HEAD);
      if (finite) response.end(payload);
      else response.write(payload);
    });
    const { gateway, info } = await commandFor(leaf.baseUrl);
    const { metrics } = (gateway as unknown as { context: { metrics: GatewayMetricsStore } })
      .context;
    const url = new URL(`/__orkestrator/nodes/${LEAF}/__orkestrator/events`, info.url).toString();
    const open = () => openRawStream(url, info.token, "gzip");
    const streams = Array.from({ length: MAX_CONCURRENT_STREAMING_COMPRESSIONS }, open);
    try {
      await waitUntil(
        () => streams.every((stream) => stream.text() === payload),
        "gzip streams opened",
      );
      expect(streams.every((stream) => stream.encoding() === "gzip")).toBe(true);
      expect(metrics.snapshot().compression.streamingActive).toBe(
        MAX_CONCURRENT_STREAMING_COMPRESSIONS,
      );
      finite = true;
      const headers = { authorization: `Bearer ${info.token}`, "accept-encoding": "gzip" };
      const identity = await requestUrl(url, { headers });
      expect(identity.body).toBe(payload);
      expect(identity.headers["content-encoding"]).toBeUndefined();
      expect(identity.headers.vary).toBe("Accept-Encoding");

      streams[0]!.close();
      await waitUntil(
        () =>
          metrics.snapshot().compression.streamingActive ===
          MAX_CONCURRENT_STREAMING_COMPRESSIONS - 1,
        "disconnect released a slot",
      );
      const gzip = await requestUrl(url, { headers });
      expect(gzip.headers["content-encoding"]).toBe("gzip");
      // A strict decoder requires the final gzip trailer.
      expect(gunzipSync(gzip.rawBody).toString()).toBe(payload);
      await waitUntil(
        () =>
          metrics.snapshot().compression.streamingActive ===
          MAX_CONCURRENT_STREAMING_COMPRESSIONS - 1,
        "EOF released the slot",
      );
    } finally {
      for (const stream of streams) stream.close();
    }
  });

  test("the multiplexed leaf stream is gzip with every frame flushed", async () => {
    let leafResponse: ServerResponse | null = null;
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, LEAF_EVENT_STREAM_HEAD);
      response.write(
        'id: g:1\ndata: {"event":"gateway.connected","payload":{"status":"fresh"}}\n\n',
      );
      leafResponse = response;
    });
    const { info } = await commandFor(leaf.baseUrl);
    const stream = openRawStream(
      `${info.url.replace(/\/$/, "")}${MULTIPLEXED_RELAY_EVENTS_PATH}?nodes=${LEAF}&workspace.${LEAF}=w`,
      info.token,
      "gzip",
    );
    await waitUntil(() => stream.text().includes("gateway.connected"), "the leaf's first frame");
    expect(stream.encoding()).toBe("gzip");
    leafResponse!.write('id: g:2\ndata: {"event":"environment-changed","payload":{}}\n\n');
    await waitUntil(() => stream.text().includes("environment-changed"), "the next frame alone");
    stream.close();
  });
});

describe("relayed invoke bodies (G-6)", () => {
  test("a large body reaches the leaf byte-identical", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"result":null}');
    });
    const { info } = await commandFor(leaf.baseUrl);
    const body = JSON.stringify({
      command: "get_projects",
      args: { text: "é ✓ payload ".repeat(400_000) },
    });
    const relayed = await relayedInvoke(info.url, info.token, "identity", body);
    expect(relayed.status).toBe(200);
    expect(leaf.seen.at(-1)?.body.equals(Buffer.from(body))).toBe(true);
  });

  test("malformed and disallowed invokes are refused before the leaf sees them", async () => {
    const leaf = await fakeLeaf((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"result":null}');
    });
    const { info } = await commandFor(leaf.baseUrl);
    expect((await relayedInvoke(info.url, info.token, null, "not json")).status).toBe(400);
    expect((await relayedInvoke(info.url, info.token, null, '{"args":{}}')).status).toBe(400);
    expect(
      (await relayedInvoke(info.url, info.token, null, '{"command":"get_projects","args":}'))
        .status,
    ).toBe(400);
    // A second `command` key is what the leaf would run, so it is what is checked.
    expect(
      (
        await relayedInvoke(
          info.url,
          info.token,
          null,
          '{"command":"get_projects","args":{},"comm\\u0061nd":"create_client_grant"}',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await relayedInvoke(
          info.url,
          info.token,
          null,
          '{"command":"get_projects","args":{},"command":"create_client_grant"}',
        )
      ).status,
    ).toBe(403);
    expect(leaf.seen).toHaveLength(0);
  });

  test.each(["", "000"])(
    "an oversized Content-Length with prefix %j gets a 413 without an upload",
    async (prefix) => {
      const leaf = await fakeLeaf((_request, response) => response.end());
      const { info } = await commandFor(leaf.baseUrl);
      const declared = await requestUrl(invokeUrl(info.url), {
        method: "POST",
        headers: {
          authorization: `Bearer ${info.token}`,
          "content-length": prefix + String(49 * 1024 * 1024),
        },
      });
      expect(declared.status).toBe(413);
      expect(declared.json()).toEqual({ error: "The relayed request is too large." });
      expect(leaf.seen).toHaveLength(0);
    },
  );

  test("an in-flight chunked upload gets a complete 413 after crossing the limit", async () => {
    const leaf = await fakeLeaf((_request, response) => response.end());
    const { info } = await commandFor(leaf.baseUrl);
    const chunk = Buffer.alloc(1024 * 1024, "x");
    const refused = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let receivedRefusal = false;
      const request = httpRequest(
        invokeUrl(info.url),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (response) => {
          receivedRefusal = response.statusCode === 413;
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (text: string) => {
            body += text;
          });
          response.once("aborted", () => reject(new Error("Incomplete relay refusal")));
          response.once("error", reject);
          response.once("end", () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.once("error", (error: NodeJS.ErrnoException) => {
        if (!receivedRefusal || (error.code !== "EPIPE" && error.code !== "ECONNRESET")) {
          reject(error);
        }
      });
      // Keep only one chunk outstanding until the limit; then cross it while
      // there is still a suffix and a terminating chunk on the wire.
      let remaining = 48;
      const writeNext = (error?: Error | null) => {
        if (error) return;
        if (remaining-- > 0) request.write(chunk, writeNext);
        else {
          request.write(chunk.subarray(0, 1));
          request.end(chunk);
        }
      };
      request.setTimeout(3_000, () => request.destroy(new Error("Relay refusal timed out")));
      writeNext();
    });
    expect(refused.status).toBe(413);
    expect(JSON.parse(refused.body)).toEqual({ error: "The relayed request is too large." });
    expect(leaf.seen).toHaveLength(0);
  });
});

/**
 * The record of a slow relay. The gateway writes it when its response
 * finishes, which can be after the client has read the whole reply. It writes
 * one a minute for each command, so a test that wants a record relays a command
 * no other test in this file does: on a loaded host any of them may be slow.
 */
async function slowRelay(
  records: () => ReadonlyArray<{ event: string; fields?: Record<string, unknown> }>,
  outcome: string,
) {
  const find = () =>
    records().find((r) => r.event === "relay.slow" && r.fields?.outcome === outcome)?.fields;
  await waitUntil(() => find() !== undefined, `no ${outcome} relay was recorded`);
  return find();
}

test("a slow relayed read joins the leaf timing without logging arguments or body", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const { activeRead } = await import("@orkestrator/protocol/node/open-timing");
  const openId = crypto.randomUUID();
  const leaf = await startGateway({
    backend: {
      invoke: async () => {
        await Bun.sleep(170);
        const timing = activeRead.getStore();
        if (timing) timing.providerMs = 40;
        return { value: LARGE, private: "sensitive-result" };
      },
      hasCommand: () => true,
    },
  });
  const { info } = await startGateway({
    nodeHooks: {
      isPortalOriginAllowed: mock(() => false),
      noteControllerContact: mock(() => undefined),
      relayTarget: () => ({
        baseUrl: leaf.info.url,
        headers: { authorization: "Bearer " + leaf.info.token },
      }),
      relayWorkspaceOpen: () => true,
    },
  });
  const logs = captureLogs();
  try {
    const reply = await relayedInvoke(
      info.url,
      info.token,
      "gzip",
      JSON.stringify({
        command: "get_pane_layout",
        args: { environmentId: "sensitive-argument" },
        openId,
      }),
    );
    expect(reply.status).toBe(200);
    expect(JSON.parse(decoded(reply)).result.private).toBe("sensitive-result");
    const relay = await slowRelay(() => logs.records(), "answered");
    const owner = logs.records().find((r) => r.event === "read.slow");
    expect(owner?.fields).toMatchObject({ openId, command: "get_pane_layout", providerMs: 40 });
    // The leaf coded it, and the relay sent those bytes on: no slot was asked for.
    expect(relay).toMatchObject({ openId, mode: "pipe", coding: "gzip" });
    expect(relay?.noSlot).toBeUndefined();
    expect(logs.lines.join("")).not.toContain("sensitive-");
  } finally {
    logs.restore();
  }
});

test("an identity relay and a failed leaf report what they observed, not defaults", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const { createServer } = await import("node:http");
  const leaf = await startGateway({
    backend: {
      invoke: async () => {
        await Bun.sleep(170);
        return { value: "ok" };
      },
      hasCommand: () => true,
    },
  });
  // A leaf that accepts the request, stalls, then drops the connection.
  const dropping = createServer((request) => {
    setTimeout(() => request.socket.destroy(), 200);
  });
  await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
  const address = dropping.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  let target = leaf.info.url;
  const { info } = await startGateway({
    nodeHooks: {
      isPortalOriginAllowed: mock(() => false),
      noteControllerContact: mock(() => undefined),
      relayTarget: () => ({
        baseUrl: target,
        headers: { authorization: "Bearer " + leaf.info.token },
      }),
      relayWorkspaceOpen: () => true,
    },
  });
  const logs = captureLogs();
  try {
    // A client that asks for identity goes through the plain pipe.
    const piped = await relayedInvoke(
      info.url,
      info.token,
      "identity",
      JSON.stringify({ command: "get_environment", args: {} }),
    );
    expect(piped.status).toBe(200);
    const pipe = await slowRelay(() => logs.records(), "answered");
    expect(pipe).toMatchObject({ command: "get_environment", mode: "pipe", coding: "identity" });
    expect(pipe?.bufferMs).toBeUndefined();
    expect(pipe?.bufferedBytes).toBeUndefined();
    expect(pipe?.upstreamMs as number).toBeGreaterThanOrEqual(150);

    target = `http://127.0.0.1:${address.port}/`;
    const failed = await relayedInvoke(
      info.url,
      info.token,
      "gzip",
      JSON.stringify({ command: "get_environments", args: {} }),
    );
    expect(failed.status).toBe(502);
    const failure = await slowRelay(() => logs.records(), "upstream-failed");
    expect(failure?.upstreamMs as number).toBeGreaterThanOrEqual(180);
    expect(failure?.writeMs as number).toBeLessThan(100);
    expect(failure?.coding).toBeUndefined();
  } finally {
    logs.restore();
    dropping.closeAllConnections();
    await new Promise<void>((resolve) => dropping.close(() => resolve()));
  }
});
