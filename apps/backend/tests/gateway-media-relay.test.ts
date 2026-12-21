import { afterEach, expect, test } from "bun:test";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { parseBackendId, type BackendId } from "@orkestrator/protocol/federation";
import { GatewayMedia } from "../src/gateway-media.js";
import type { GatewayNodeHooks } from "../src/gateway-support-core.js";
import {
  MEDIA_MAX_CONCURRENT_RESPONSES,
  MEDIA_MAX_RESPONSES_PER_CAPABILITY,
} from "../src/core/transcript-artifacts/index.js";

const leafId = parseBackendId("leaf");
const servers: Server[] = [];
const pending: Array<() => void> = [];

afterEach(async () => {
  for (const release of pending.splice(0)) release();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const key = (seed: string) => seed.repeat(43).slice(0, 43);

/** A command gateway reduced to the media route, relaying to `leaf`. */
async function relay(
  leaf: (request: IncomingMessage, response: ServerResponse) => void,
  options: { stallMs?: number; target?: boolean } = {},
) {
  const leafUrl = await listen(leaf);
  const media = new GatewayMedia(options.stallMs);
  const hooks: GatewayNodeHooks = {
    isPortalOriginAllowed: () => false,
    noteControllerContact: () => {},
    mediaRelay: (alias) =>
      alias.startsWith("u") ? null : { nodeId: leafId, capability: key("c") },
    relayTarget: (id: BackendId) =>
      options.target === false || id !== leafId ? null : { baseUrl: leafUrl, headers: {} },
  } as GatewayNodeHooks;
  const url = await listen((request, response) => {
    void media.handle(request, response, new URL(request.url!, "http://x"), hooks);
  });
  return (alias = key("a")) => `${url}__orkestrator/media-relay/${alias}`;
}

function get(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>(
    (resolve, reject) => {
      const request = httpRequest(url, { headers }, (response) => {
        let body = "";
        response.setEncoding("latin1");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode!, headers: response.headers, body }),
        );
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end();
    },
  );
}

/** Starts a request and resolves once the response headers arrive. */
function open(url: string) {
  return new Promise<{ status: number; abort: () => void }>((resolve, reject) => {
    const request = httpRequest(url, (response) =>
      resolve({ status: response.statusCode!, abort: () => request.destroy() }),
    );
    request.on("error", () => undefined);
    request.on("close", () => reject(new Error("closed before headers")));
    request.end();
  });
}

function video(response: ServerResponse, extra: Record<string, string> = {}) {
  response.writeHead(200, { "content-type": "video/webm", "content-length": "4", ...extra });
  response.end("abcd");
}

test("a well-formed relayed response streams with only the known headers", async () => {
  const url = await relay((_, response) => video(response, { "set-cookie": "a=b", "x-leaf": "1" }));
  const answer = await get(url());
  expect(answer.status).toBe(200);
  expect(answer.body).toBe("abcd");
  expect(answer.headers["set-cookie"]).toBeUndefined();
  expect(answer.headers["x-leaf"]).toBeUndefined();
});

test("an empty Range reaches the leaf rather than becoming a whole-file request", async () => {
  let seen: string | undefined;
  const url = await relay((request, response) => {
    seen = request.headers.range;
    response.writeHead(416, { "content-range": "bytes */4" });
    response.end();
  });
  const answer = await get(url(), { range: "" });
  expect(seen).toBe("");
  expect(answer.status).toBe(416);
  expect(answer.headers["content-range"]).toBe("bytes */4");
});

test("an unknown alias is 404 and a disconnected node is 503", async () => {
  const url = await relay((_, response) => video(response));
  expect((await get(url(key("u")))).status).toBe(404);
  const offline = await relay((_, response) => video(response), { target: false });
  expect((await get(offline())).status).toBe(503);
});

test("upstream answers that are not a bounded video representation become 502", async () => {
  const cases: Array<(response: ServerResponse) => void> = [
    (r) => video(r, { "content-type": "text/html" }),
    (r) => video(r, { "content-type": "video/webm; codecs=vp9" }),
    (r) => {
      const body = gzipSync("abcd");
      r.writeHead(200, {
        "content-type": "video/webm",
        "content-encoding": "gzip",
        "content-length": String(body.length),
      });
      r.end(body);
    },
    (r) => {
      r.writeHead(200, { "content-type": "video/webm", "transfer-encoding": "chunked" });
      r.end("abcd");
    },
    (r) => {
      r.writeHead(206, { "content-type": "video/webm", "content-length": "4" });
      r.end("abcd");
    },
    (r) => {
      r.writeHead(206, {
        "content-type": "video/webm",
        "content-length": "4",
        "content-range": "bytes 0-9/100",
      });
      r.end("abcd");
    },
    (r) => {
      r.writeHead(206, {
        "content-type": "video/webm",
        "content-length": "4",
        "content-range": "bytes 0-3/3",
      });
      r.end("abcd");
    },
    (r) => {
      r.writeHead(416, { "content-range": "bytes 0-3/4" });
      r.end();
    },
    (r) => {
      r.writeHead(302, { location: "http://example.com/" });
      r.end();
    },
    (r) => {
      r.writeHead(500);
      r.end();
    },
  ];
  for (const [index, reply] of cases.entries()) {
    const url = await relay((_, response) => reply(response));
    expect({ index, status: (await get(url())).status }).toEqual({ index, status: 502 });
  }
});

test("missing, gone and unavailable upstream answers keep their status", async () => {
  for (const status of [404, 410, 503]) {
    const url = await relay((_, response) => {
      response.writeHead(status);
      response.end();
    });
    expect((await get(url())).status).toBe(status);
  }
});

test("per-alias and global limits refuse extra streams and release their slots", async () => {
  const url = await relay((_, response) => {
    response.writeHead(200, { "content-type": "video/webm", "content-length": "10" });
    response.write("ab");
    pending.push(() => response.destroy());
  });
  const held = [];
  for (let index = 0; index < MEDIA_MAX_RESPONSES_PER_CAPABILITY; index++)
    held.push(await open(url()));
  expect(held.every((stream) => stream.status === 200)).toBe(true);
  expect((await open(url())).status).toBe(503);
  held.pop()!.abort();
  // The slot comes back once the gateway sees the disconnect.
  let reopened = await open(url());
  for (let tries = 0; tries < 50 && reopened.status === 503; tries++) {
    await Bun.sleep(20);
    reopened = await open(url());
  }
  expect(reopened.status).toBe(200);
  held.push(reopened);

  while (held.length < MEDIA_MAX_CONCURRENT_RESPONSES) {
    const stream = await open(url(key("k" + held.length)));
    expect(stream.status).toBe(200);
    held.push(stream);
  }
  // One more on a fresh alias would exceed the global bound.
  expect((await open(url(key("z")))).status).toBe(503);
});

test("a stalled upstream is aborted and a client disconnect cancels the upstream", async () => {
  const stalled = await relay(
    (_, response) => {
      pending.push(() => response.destroy());
    },
    { stallMs: 100 },
  );
  const started = Date.now();
  expect((await get(stalled())).status).toBe(502);
  expect(Date.now() - started).toBeLessThan(5_000);

  let leafResponseClosed = false;
  const slow = await relay((_, response) => {
    response.on("close", () => (leafResponseClosed = true));
    response.writeHead(200, { "content-type": "video/webm", "content-length": "1000" });
    response.write("x");
    pending.push(() => response.destroy());
  });
  const stream = await open(slow());
  stream.abort();
  for (let tries = 0; tries < 100 && !leafResponseClosed; tries++) await Bun.sleep(20);
  expect(leafResponseClosed).toBe(true);
});
