import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";

import {
  DEFAULT_PREVIEW_FORWARD_LIMITS,
  forwardPreviewRequest,
} from "@orkestrator/protocol/node/preview-forward";
import type { PreviewHeaderPolicy } from "@orkestrator/protocol/preview-header-policy";

import {
  startPreviewFixture,
  type PreviewFixture,
} from "../../../test-fixtures/preview-app/server";
import {
  DynamicCompressionBufferBudget,
  type GatewayCompressionMode,
} from "../src/gateway-internals";
import { previewCompressionHooks } from "../src/preview-response-compression";

// A module large enough to code: about 24 KiB of repetitive JavaScript.
const MODULE = `export const rows = [\n${Array.from(
  { length: 400 },
  (_, index) => `  { id: ${index}, label: "row ${index}", visible: ${index % 3 === 0} },`,
).join("\n")}\n];\n`;

/** A dev server that answers with declared lengths, as Vite's does. */
function lengthServer(): Server {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    const send = (status: number, headers: Record<string, string>, body: Buffer | string) => {
      const bytes = Buffer.from(body);
      response.writeHead(status, { ...headers, "content-length": String(bytes.byteLength) });
      response.end(request.method === "HEAD" ? undefined : bytes);
    };
    if (path === "/src/rows.js") {
      if (request.headers["if-none-match"] === 'W/"rows-1"') {
        response.writeHead(304, { etag: 'W/"rows-1"' });
        response.end();
        return;
      }
      send(200, { "content-type": "text/javascript", etag: 'W/"rows-1"' }, MODULE);
      return;
    }
    if (path === "/coded.js") {
      send(
        200,
        { "content-type": "text/javascript", "content-encoding": "gzip" },
        gzipSync(MODULE),
      );
      return;
    }
    if (path === "/no-transform.js") {
      send(200, { "content-type": "text/javascript", "cache-control": "no-transform" }, MODULE);
      return;
    }
    if (path === "/image.png") {
      send(200, { "content-type": "image/png" }, Buffer.alloc(8 * 1024, 7));
      return;
    }
    send(404, { "content-type": "text/plain" }, "missing");
  });
}

interface Exchange {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  chunks: number;
}

describe("private-origin preview compression (network-bytes 2018)", () => {
  let upstream: Server;
  let upstreamPort: number;
  let fixture: PreviewFixture;
  let ingress: Server;
  let ingressPort: number;
  let mode: GatewayCompressionMode;
  let budget: DynamicCompressionBufferBudget;
  let slotReleased: ReturnType<typeof Promise.withResolvers<void>>;
  let slotsFree: number;
  let slotsHeld: number;
  let target: "length" | "fixture";
  const counts = { compressed: 0, streamed: 0, refused: 0 };
  const openUpstreams = new Set<Socket>();

  beforeEach(async () => {
    upstream = lengthServer();
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    fixture = await startPreviewFixture({ marker: "fixture-2018" });
    mode = "on";
    budget = new DynamicCompressionBufferBudget();
    slotReleased = Promise.withResolvers<void>();
    slotsFree = 4;
    slotsHeld = 0;
    target = "length";
    Object.assign(counts, { compressed: 0, streamed: 0, refused: 0 });
    ingress = createServer((request, response) => {
      const port = target === "length" ? upstreamPort : fixture.port;
      const policy: PreviewHeaderPolicy = {
        privateAuthority: `localhost:${port}`,
        privateOrigins: [`http://localhost:${port}`, `http://127.0.0.1:${port}`],
        publicOrigin: `http://127.0.0.1:${ingressPort}`,
      };
      void forwardPreviewRequest(request, response, policy, DEFAULT_PREVIEW_FORWARD_LIMITS, {
        connect: async () => {
          const socket = connect(port, "127.0.0.1");
          openUpstreams.add(socket);
          socket.on("close", () => openUpstreams.delete(socket));
          await new Promise((resolve) => socket.once("connect", resolve));
          return socket;
        },
        ...previewCompressionHooks(request, mode, {
          budget,
          counters: {
            compressed: () => (counts.compressed += 1),
            streamed: () => (counts.streamed += 1),
            refused: () => (counts.refused += 1),
          },
          streamingSlot: () => {
            if (slotsFree === 0) return null;
            slotsFree -= 1;
            slotsHeld += 1;
            let released = false;
            return () => {
              if (released) return;
              released = true;
              slotsFree += 1;
              slotsHeld -= 1;
              slotReleased.resolve();
            };
          },
        }),
      });
    });
    await new Promise<void>((resolve) => ingress.listen(0, "127.0.0.1", resolve));
    ingressPort = (ingress.address() as AddressInfo).port;
  });

  afterEach(async () => {
    fixture.releaseStalled();
    ingress.closeAllConnections();
    await new Promise<void>((resolve) => ingress.close(() => resolve()));
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    for (const socket of openUpstreams) socket.destroy();
    await fixture.close();
  });

  function get(
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    onFirstChunk?: (chunk: Buffer) => void,
  ): Promise<Exchange> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        { host: "127.0.0.1", port: ingressPort, path, method, headers, agent: false },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            if (chunks.length === 1) onFirstChunk?.(chunk);
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
              chunks: chunks.length,
            }),
          );
          response.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end();
    });
  }

  test("a module with a length is coded when asked, identity when not, with Vary either way", async () => {
    const br = await get("/src/rows.js", { "accept-encoding": "br, gzip" });
    expect(br.status).toBe(200);
    expect(br.headers["content-encoding"]).toBe("br");
    expect(Number(br.headers["content-length"])).toBe(br.body.byteLength);
    expect(brotliDecompressSync(br.body).toString()).toBe(MODULE);
    expect(String(br.headers.vary)).toContain("Accept-Encoding");
    expect(br.headers.etag).toBe('W/"rows-1|ork:w:br"');
    expect(br.body.byteLength * 4).toBeLessThan(Buffer.byteLength(MODULE));

    const gzip = await get("/src/rows.js", { "accept-encoding": "gzip" });
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gzip.body).toString()).toBe(MODULE);

    const identity = await get("/src/rows.js");
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(identity.body.toString()).toBe(MODULE);
    expect(identity.headers.etag).toBe('W/"rows-1"');
    expect(String(identity.headers.vary)).toContain("Accept-Encoding");

    expect(counts.compressed).toBe(2);
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("a reload revalidates to 304 with the derived tag the client holds", async () => {
    const first = await get("/src/rows.js", { "accept-encoding": "gzip" });
    const held = String(first.headers.etag);
    expect(held).toBe('W/"rows-1|ork:w:gzip"');
    const reload = await get("/src/rows.js", {
      "accept-encoding": "gzip",
      "if-none-match": held,
    });
    expect(reload.status).toBe(304);
    expect(reload.headers.etag).toBe(held);
    expect(reload.body.byteLength).toBe(0);
  });

  test("coded, no-transform and binary responses pass through untouched", async () => {
    const coded = await get("/coded.js", { "accept-encoding": "gzip, br" });
    expect(coded.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(coded.body).toString()).toBe(MODULE);
    expect(coded.body.equals(gzipSync(MODULE))).toBe(true);

    const noTransform = await get("/no-transform.js", { "accept-encoding": "gzip, br" });
    expect(noTransform.headers["content-encoding"]).toBeUndefined();
    expect(noTransform.body.toString()).toBe(MODULE);

    const image = await get("/image.png", { "accept-encoding": "gzip, br" });
    expect(image.headers["content-encoding"]).toBeUndefined();
    expect(image.body.byteLength).toBe(8 * 1024);
    expect(counts.compressed).toBe(0);
  });

  test("with the buffer budget full a module goes out identity, and mode off changes nothing", async () => {
    const hold = budget.tryReserve(64 * 1024 * 1024)!;
    const full = await get("/src/rows.js", { "accept-encoding": "gzip" });
    expect(full.headers["content-encoding"]).toBeUndefined();
    expect(full.body.toString()).toBe(MODULE);
    expect(counts.refused).toBe(1);
    hold();

    mode = "off";
    const off = await get("/src/rows.js", { "accept-encoding": "gzip" });
    expect(off.headers["content-encoding"]).toBeUndefined();
    expect(off.headers.vary).toBeUndefined();
    expect(off.headers.etag).toBe('W/"rows-1"');
  });

  test("a HEAD keeps the identity length and never claims a coding", async () => {
    const head = await get("/src/rows.js", { "accept-encoding": "gzip" }, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers["content-encoding"]).toBeUndefined();
    expect(Number(head.headers["content-length"])).toBe(Buffer.byteLength(MODULE));
  });

  test("the fixture's chunked module is gzip per chunk in a streaming slot, and revalidates", async () => {
    target = "fixture";
    const module = await get("/conditional/app.js", { "accept-encoding": "gzip, br" });
    expect(module.status).toBe(200);
    expect(module.headers["content-encoding"]).toBe("gzip");
    expect(module.headers["content-length"]).toBeUndefined();
    const decoded = gunzipSync(module.body).toString();
    expect(decoded).toContain("fixture-2018 padding to compress");
    expect(module.body.byteLength * 4).toBeLessThan(Buffer.byteLength(decoded));
    expect(module.headers.etag).toBe('W/"js-fixture-2018|ork:w:gzip"');
    expect(counts.streamed).toBe(1);
    expect(slotsHeld).toBe(0);

    const reload = await get("/conditional/app.js", {
      "accept-encoding": "gzip",
      "if-none-match": String(module.headers.etag),
    });
    expect(reload.status).toBe(304);
    expect(reload.headers.etag).toBe('W/"js-fixture-2018|ork:w:gzip"');
  });

  test("a chunked page's first chunk arrives coded before the upstream ends", async () => {
    target = "fixture";
    let first: Buffer | null = null;
    const page = get("/chunked", { "accept-encoding": "gzip" }, "GET", (chunk) => {
      first = chunk;
    });
    for (let attempt = 0; attempt < 100 && !first; attempt += 1) await Bun.sleep(10);
    expect(first).not.toBeNull();
    expect(slotsHeld).toBe(1);
    fixture.releaseStalled();
    const done = await page;
    expect(done.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(done.body).toString()).toContain('<p id="second">second</p>');
    expect(slotsHeld).toBe(0);
  });

  test("a client abort releases the streaming gzip slot", async () => {
    target = "fixture";
    const closed = Promise.withResolvers<void>();
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: ingressPort,
        path: "/chunked",
        headers: { "accept-encoding": "gzip" },
        agent: false,
      },
      (response) => {
        response.once("data", () => request.destroy());
        response.once("error", () => {});
        response.once("close", closed.resolve);
      },
    );
    request.once("error", closed.reject);
    request.end();
    try {
      await closed.promise;
      expect(counts.streamed).toBe(1);
      await slotReleased.promise;
      expect(slotsHeld).toBe(0);
      expect(slotsFree).toBe(4);
    } finally {
      request.destroy();
    }
  });

  test("with no streaming slot, or in body mode, a chunked body stays identity", async () => {
    target = "fixture";
    slotsFree = 0;
    const noSlot = await get("/conditional/app.js", { "accept-encoding": "gzip" });
    expect(noSlot.headers["content-encoding"]).toBeUndefined();
    expect(noSlot.body.toString()).toContain("fixture-2018 padding to compress");
    expect(counts.refused).toBe(1);

    slotsFree = 4;
    mode = "body";
    const body = await get("/conditional/app.js", { "accept-encoding": "gzip" });
    expect(body.headers["content-encoding"]).toBeUndefined();
    expect(body.headers.etag).toBe('W/"js-fixture-2018"');
    expect(counts.streamed).toBe(0);
  });
});
