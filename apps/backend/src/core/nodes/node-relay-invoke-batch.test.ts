import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";

import { relayHttp, relayedInvokeCommands } from "./node-relay.js";

// Network-bytes ticket 2037: a relayed batch is checked entry by entry against
// the relay's allow-list, and the relayed hello says this relay does so.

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

function incoming(body: Buffer, method = "POST"): IncomingMessage {
  return Object.assign(Readable.from([body]), {
    method,
    headers: { "content-type": "application/json" },
  }) as unknown as IncomingMessage;
}

const relayUrl = new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/invoke");

async function relay(body: string, admits: (command: string) => boolean) {
  const forwarded: string[] = [];
  const response = new CapturedResponse();
  await relayHttp(
    incoming(Buffer.from(body)),
    response as unknown as ServerResponse,
    relayUrl,
    () => ({ baseUrl: "https://leaf.test", headers: {} }),
    admits,
    (async (_url: unknown, init: RequestInit) => {
      const sent = init.body as Uint8Array;
      forwarded.push(Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength).toString("utf8"));
      return Response.json({ results: [{ result: 1 }, { result: 2 }] });
    }) as typeof fetch,
  );
  await new Promise((resolve) => setImmediate(resolve));
  return { response, forwarded };
}

describe("relayed invoke batches", () => {
  test("names every entry's command, or nothing for a malformed batch", () => {
    const batch = JSON.stringify({
      batch: [{ command: "get_projects" }, { command: "get_config", args: {} }],
    });
    expect(relayedInvokeCommands(Buffer.from(batch))).toEqual(["get_projects", "get_config"]);
    expect(relayedInvokeCommands(Buffer.from('{"command":"get_projects"}'))).toEqual([
      "get_projects",
    ]);
    expect(relayedInvokeCommands(Buffer.from('{"batch":[]}'))).toBeUndefined();
    expect(relayedInvokeCommands(Buffer.from('{"batch":[{"args":{}}]}'))).toBeUndefined();
    expect(
      relayedInvokeCommands(Buffer.from('{"command":"get_config","batch":[{"command":"x"}]}')),
    ).toBeUndefined();
  });

  test("a batch whose entries are all admitted is forwarded as sent", async () => {
    const body = JSON.stringify({
      batch: [{ command: "get_projects" }, { command: "get_config" }],
    });
    const seen: string[] = [];
    const { response, forwarded } = await relay(body, (command) => {
      seen.push(command);
      return true;
    });
    expect(seen).toEqual(["get_projects", "get_config"]);
    expect(response.status).toBe(200);
    expect(forwarded).toEqual([body]);
  });

  test("one entry the relay does not admit refuses the batch before the leaf", async () => {
    const body = JSON.stringify({
      batch: [{ command: "get_projects" }, { command: "update_gateway_settings" }],
    });
    const { response, forwarded } = await relay(body, (command) => command === "get_projects");
    expect(response.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  test("the relayed hello says this relay checks batch entries", async () => {
    const response = new CapturedResponse();
    await relayHttp(
      incoming(Buffer.alloc(0), "GET"),
      response as unknown as ServerResponse,
      new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/hello"),
      () => ({ baseUrl: "https://leaf.test", headers: {} }),
      () => true,
      (async () =>
        Response.json(
          { hello: true },
          // A leaf cannot speak for the relay: its own value is dropped.
          { headers: { "x-orkestrator-relay-invoke-batch": "leaf-value" } },
        )) as unknown as typeof fetch,
    );
    expect(response.headers["x-orkestrator-relay-invoke-batch"]).toBe("1");
  });
});
