import { describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";

import { relayHttp, type RelayTarget } from "./node-relay.js";

// Network-bytes ticket 2017: a relayed invoke may arrive gzip-coded. The relay
// decodes it to apply its allowlist, and forwards it coded only to a leaf that
// advertises `coded-invoke-bodies`.

class CapturedResponse extends Writable {
  status = 0;
  headers: Record<string, string> = {};
  headersSent = false;
  readonly chunks: Buffer[] = [];

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headersSent = true;
    Object.assign(this.headers, headers);
    return this;
  }

  setHeader(name: string, value: unknown): void {
    this.headers[name] = String(value);
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function incoming(body: Buffer, headers: Record<string, string>): IncomingMessage {
  return Object.assign(Readable.from([body]), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
  }) as unknown as IncomingMessage;
}

const relayUrl = new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/invoke");

async function relay(
  body: Buffer,
  headers: Record<string, string>,
  target: Partial<RelayTarget> = {},
  admits: (command: string) => boolean = () => true,
) {
  const forwarded: Array<{ headers: Headers; body: Buffer }> = [];
  const response = new CapturedResponse();
  const handled = await relayHttp(
    incoming(body, headers),
    response as unknown as ServerResponse,
    relayUrl,
    () => ({ baseUrl: "https://leaf.test", headers: {}, ...target }),
    admits,
    (async (_url: unknown, init: RequestInit) => {
      const sent = init.body as Uint8Array;
      forwarded.push({
        headers: new Headers(init.headers),
        body: Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength),
      });
      return new Response(JSON.stringify({ result: "ok" }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  );
  await new Promise((resolve) => setImmediate(resolve));
  return { handled, response, forwarded };
}

// Base64 of random bytes: gzip brings it back to about the bytes' own size,
// well within the ratio a relay accepts.
const invokeJson = JSON.stringify({
  command: "get_projects",
  args: { contentBase64: randomBytes(24 * 1024).toString("base64") },
});

describe("relayed coded invoke bodies", () => {
  test("advertises the command node's support on relayed hello", async () => {
    const response = new CapturedResponse();
    await relayHttp(
      Object.assign(incoming(Buffer.alloc(0), {}), { method: "GET" }),
      response as unknown as ServerResponse,
      new URL("__orkestrator/hello", relayUrl.href.replace("/__orkestrator/invoke", "/")),
      () => ({ baseUrl: "https://leaf.test", headers: {} }),
      () => true,
      (async () =>
        Response.json(
          { hello: true },
          {
            headers: { "x-orkestrator-relay-coded-invoke": "leaf-value" },
          },
        )) as unknown as typeof fetch,
    );
    expect(response.headers["x-orkestrator-relay-coded-invoke"]).toBe("gzip");
    expect(response.headers["access-control-expose-headers"]).toBe(
      "x-orkestrator-relay-coded-invoke, x-orkestrator-relay-invoke-batch",
    );
  });

  test("does not forward if the response closes while gzip decoding is pending", async () => {
    const body = gzipSync(invokeJson);
    const request = incoming(body, { "content-encoding": "gzip" });
    const response = new CapturedResponse();
    const fetchLeaf = mock(async () => Response.json({ result: "ok" }));
    request.once("end", () => {
      // Yield through the body reader's continuations without giving the
      // native gzip callback an event-loop turn.
      void (async () => {
        for (let hop = 0; hop < 8; hop++) await Promise.resolve();
        response.emit("close");
      })();
    });
    await relayHttp(
      request,
      response as unknown as ServerResponse,
      relayUrl,
      () => ({ baseUrl: "https://leaf.test", headers: {} }),
      () => true,
      fetchLeaf as unknown as typeof fetch,
    );
    expect(fetchLeaf).not.toHaveBeenCalled();
    expect(response.headersSent).toBe(false);
  });

  test("checks every command in a gzip-coded batch before forwarding", async () => {
    const json = JSON.stringify({
      batch: [{ command: "get_projects" }, { command: "get_config" }],
    });
    const coded = gzipSync(json);
    const headers = { "content-encoding": "gzip" };
    const seen: string[] = [];
    const admitted = await relay(coded, headers, { codedInvokeBodies: true }, (command) => {
      seen.push(command);
      return true;
    });
    expect(seen).toEqual(["get_projects", "get_config"]);
    expect(admitted.response.status).toBe(200);
    expect(admitted.forwarded).toHaveLength(1);
    expect(admitted.forwarded[0]?.body.equals(coded)).toBe(true);

    const refused = await relay(coded, headers, {}, (command) => command === "get_projects");
    expect(refused.response.status).toBe(403);
    expect(refused.forwarded).toEqual([]);
  });

  test("a capable leaf gets the coded bytes and their coding", async () => {
    const coded = gzipSync(invokeJson);
    const { response, forwarded } = await relay(
      coded,
      { "content-encoding": "gzip" },
      { codedInvokeBodies: true },
    );
    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.headers.get("content-encoding")).toBe("gzip");
    expect(forwarded[0]!.body.equals(coded)).toBe(true);
    expect(gunzipSync(forwarded[0]!.body).toString("utf8")).toBe(invokeJson);
  });

  test("a leaf without the capability gets the decoded body and no coding", async () => {
    const { response, forwarded } = await relay(gzipSync(invokeJson), {
      "content-encoding": "gzip",
    });
    expect(response.status).toBe(200);
    expect(forwarded[0]!.headers.has("content-encoding")).toBe(false);
    expect(forwarded[0]!.body.toString("utf8")).toBe(invokeJson);
  });

  test("the allowlist reads the decoded command", async () => {
    const { response, forwarded } = await relay(
      gzipSync(invokeJson),
      { "content-encoding": "gzip" },
      { codedInvokeBodies: true },
      (command) => command !== "get_projects",
    );
    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });

  test("a corrupt coded body is refused before reaching the leaf", async () => {
    const coded = gzipSync(invokeJson);
    const { response, forwarded } = await relay(
      coded.subarray(0, coded.byteLength - 8),
      { "content-encoding": "gzip" },
      { codedInvokeBodies: true },
    );
    expect(response.status).toBe(400);
    expect(JSON.parse(response.text())).toEqual({ error: "Malformed coded request body" });
    expect(forwarded).toHaveLength(0);
  });

  test("a body that decodes past the coded ratio is refused with 413", async () => {
    const bomb = gzipSync(
      JSON.stringify({ command: "get_projects", args: { pad: "a".repeat(8 * 1024 * 1024) } }),
      { level: 9 },
    );
    const { response, forwarded } = await relay(
      bomb,
      { "content-encoding": "gzip" },
      { codedInvokeBodies: true },
    );
    expect(response.status).toBe(413);
    expect(forwarded).toHaveLength(0);
  });

  test("an unsupported coding is refused with 415", async () => {
    const { response, forwarded } = await relay(Buffer.from(invokeJson), {
      "content-encoding": "br",
    });
    expect(response.status).toBe(415);
    expect(forwarded).toHaveLength(0);
  });

  test("an identity body is forwarded as it came", async () => {
    const { response, forwarded } = await relay(Buffer.from(invokeJson), {});
    expect(response.status).toBe(200);
    expect(forwarded[0]!.headers.has("content-encoding")).toBe(false);
    expect(forwarded[0]!.body.toString("utf8")).toBe(invokeJson);
  });
});
