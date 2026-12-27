import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  loopbackCertificate,
  startGatewayFront,
  trustedKeyHash,
  type GatewayFront,
  type GatewayFrontOptions,
} from "./gateway-front";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(handler: http.RequestListener, options: GatewayFrontOptions) {
  const gateway = http.createServer(handler);
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    gateway.closeAllConnections();
    gateway.close();
  });
  const { port } = gateway.address() as AddressInfo;
  const front = await startGatewayFront(`http://127.0.0.1:${port}`, options);
  cleanups.push(() => front.close());
  return front;
}

type Answer = { status: number; headers: Record<string, unknown>; stream: AsyncIterable<Buffer> };
/** One request over the front's own protocol. */
function ask(
  front: GatewayFront,
  target: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<Answer & { close(): void }> {
  const { method = "GET", body, headers = {} } = init;
  if (front.url.startsWith("https:")) {
    const session = http2.connect(front.url, { rejectUnauthorized: false });
    cleanups.push(() => session.destroy());
    const stream = session.request({ ":method": method, ":path": target, ...headers });
    stream.end(body);
    return new Promise((resolve) =>
      stream.once("response", (answered) =>
        resolve({
          status: Number(answered[":status"]),
          headers: answered,
          stream,
          close: () => stream.close(),
        }),
      ),
    );
  }
  return new Promise((resolve) => {
    const request = http.request(`${front.url}${target}`, { method, headers }, (answer) =>
      resolve({
        status: answer.statusCode!,
        headers: answer.headers,
        stream: answer,
        close: () => answer.destroy(),
      }),
    );
    request.end(body);
  });
}

/** An HTTP/1.1 answer, head included, to a path sent as it is: a client resolves its `..`. */
async function askRaw(front: GatewayFront, target: string): Promise<string> {
  const socket = net.connect({ port: Number(new URL(front.url).port), host: "127.0.0.1" });
  cleanups.push(() => socket.destroy());
  socket.write(`GET ${target} HTTP/1.0\r\nhost: x\r\nconnection: close\r\n\r\n`);
  return text(socket);
}

async function text(stream: AsyncIterable<Buffer>): Promise<string> {
  let all = "";
  for await (const chunk of stream) all += chunk.toString();
  return all;
}

describe.each([{ http2: false }, { http2: true }])("the front, %o", (options) => {
  test("passes a command on with its body and its public address", async () => {
    let seen: Record<string, unknown> = {};
    const front = await start((request, response) => {
      void text(request).then((body) => {
        const { host, "x-forwarded-proto": proto } = request.headers;
        seen = { url: request.url, method: request.method, body, host, proto };
        response.writeHead(201, { "x-answer": "yes" }).end("done");
      });
    }, options);
    const answer = await ask(front, "/__orkestrator/invoke", { method: "POST", body: '{"a":1}' });
    expect([answer.status, answer.headers["x-answer"]]).toEqual([201, "yes"]);
    expect(await text(answer.stream)).toBe("done");
    expect(seen).toEqual({
      url: "/__orkestrator/invoke",
      method: "POST",
      body: '{"a":1}',
      host: new URL(front.url).host,
      proto: options.http2 ? "https" : undefined,
    });
    expect(front.requests()).toEqual({ events: 0, invoke: 1, websocket: 0, other: 0 });
  });

  test("hands over an event frame while the answer is open, and drops it with the client", async () => {
    let send!: (frame: string) => void;
    let gone!: () => void;
    const closed = new Promise<void>((resolve) => (gone = resolve));
    const front = await start((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: 1\n\n");
      send = (frame) => void response.write(frame);
      response.once("close", gone);
    }, options);
    const answer = await ask(front, "/__orkestrator/events");
    const frames = answer.stream[Symbol.asyncIterator]();
    expect(String((await frames.next()).value)).toBe("data: 1\n\n");
    send("data: 2\n\n");
    expect(String((await frames.next()).value)).toBe("data: 2\n\n");
    expect(front.requests().events).toBe(1);
    answer.close();
    await closed;
  });

  test("serves a hashed file from the build, in the coding offered, and nothing else", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gateway-front-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "assets", "app-AbCd_123.js"), "plain");
    writeFileSync(path.join(root, "assets", "app-AbCd_123.js.br"), "coded");
    writeFileSync(path.join(root, "assets", "app-AbCd_123.js.gz"), "zipped");
    // Named as a hashed file is, so only the pattern keeps the front from serving it.
    writeFileSync(path.join(root, "secret-AbCd_123.js"), "secret");
    const front = await start((_request, response) => response.end("gateway"), {
      ...options,
      filesFrom: root,
    });
    const file = "/assets/app-AbCd_123.js";
    const coded = await ask(front, file, { headers: { "accept-encoding": "gzip, br" } });
    expect(coded.headers["content-encoding"]).toBe("br");
    expect(coded.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(await text(coded.stream)).toBe("coded");
    const zipped = await ask(front, file, { headers: { "accept-encoding": "gzip" } });
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(await text(zipped.stream)).toBe("zipped");
    const plain = await ask(front, file, { headers: { "accept-encoding": "identity" } });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(await text(plain.stream)).toBe("plain");
    expect(front.files()).toEqual(["app-AbCd_123.js", "app-AbCd_123.js", "app-AbCd_123.js"]);
    for (const other of ["/", "/assets/app-Missing_1.js"]) {
      expect(await text((await ask(front, other)).stream)).toBe("gateway");
    }
    const outside = "/assets/../secret-AbCd_123.js";
    const answered = options.http2
      ? await text((await ask(front, outside)).stream)
      : await askRaw(front, outside);
    expect(answered).toEndWith("gateway");
  });
});

test("the front presents the certificate a browser was told to trust", async () => {
  const certificate = loopbackCertificate();
  const front = await start((_request, response) => response.end(), { http2: true, certificate });
  const socket = tls.connect({ port: Number(new URL(front.url).port), rejectUnauthorized: false });
  cleanups.push(() => socket.destroy());
  await once(socket, "secureConnect");
  const { pubkey } = socket.getPeerCertificate();
  expect(createHash("sha256").update(pubkey!).digest("base64")).toBe(trustedKeyHash(certificate));
});
