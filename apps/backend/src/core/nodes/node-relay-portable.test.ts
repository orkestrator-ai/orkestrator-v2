import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { gzipSync } from "node:zlib";

import { relayHttp, type RelayTarget } from "./node-relay.js";

// A workspace caller can reach a portable worker through its command node's
// HTTP relay without going through `NodeLink.request`. The relay must apply the
// same portable dispatch check to every entry before anything is forwarded.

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

function incoming(body: Buffer, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from([body]), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
  }) as unknown as IncomingMessage;
}

const relayUrl = new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/invoke");
const secret = "fixture-provider-key";

async function relay(body: Buffer, target: RelayTarget, headers: Record<string, string> = {}) {
  const forwarded: string[] = [];
  const sentHeaders: Array<Record<string, string>> = [];
  const response = new CapturedResponse();
  await relayHttp(
    incoming(body, headers),
    response as unknown as ServerResponse,
    relayUrl,
    () => target,
    () => true,
    (async (_url: unknown, init: RequestInit) => {
      sentHeaders.push(init.headers as Record<string, string>);
      const sent = init.body as Uint8Array;
      forwarded.push(Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength).toString("latin1"));
      return Response.json({ result: null });
    }) as typeof fetch,
  );
  await new Promise((resolve) => setImmediate(resolve));
  return { response, forwarded, sentHeaders };
}

const worker: RelayTarget = { baseUrl: "https://worker.test", headers: {}, portableWorker: true };
const setter = {
  command: "set_opencode_provider_api_key",
  args: { providerId: "fixture", key: secret },
};

describe("relaying to a portable worker", () => {
  test("the relay never serves as a GitHub transfer route, even with forged trust", async () => {
    for (const command of [
      "set_worker_github_access",
      "start_github_cli_login",
      "set_github_token",
      "connect_linear",
      "create_credential_connection",
    ]) {
      const { response, forwarded } = await relay(
        Buffer.from(JSON.stringify({ command, args: { trusted: true, token: secret } })),
        worker,
      );
      expect(response.status).toBe(403);
      expect(forwarded).toEqual([]);
    }
  });

  test("refuses a single credential setter before forwarding it", async () => {
    const { response, forwarded } = await relay(Buffer.from(JSON.stringify(setter)), worker);
    expect(response.status).toBe(403);
    expect(response.text()).toContain("Portable workers cannot receive");
    expect(response.text()).not.toContain(secret);
    expect(forwarded).toEqual([]);
  });

  test("refuses a batch that hides one setter among ordinary reads", async () => {
    const body = JSON.stringify({ batch: [{ command: "get_projects" }, setter] });
    const { response, forwarded } = await relay(Buffer.from(body), worker);
    expect(response.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  test("refuses a gzip-coded setter, checked on the decoded body", async () => {
    const { response, forwarded } = await relay(
      gzipSync(JSON.stringify({ command: "connect_linear", args: { apiKey: secret } })),
      { ...worker, codedInvokeBodies: true },
      { "content-encoding": "gzip" },
    );
    expect(response.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  test("refuses a credential approval that would save the value on the worker", async () => {
    const body = JSON.stringify({
      command: "approve_credential_request",
      args: { source: { kind: "value", value: "dev", saveAs: { name: "kept" } } },
    });
    const { response, forwarded } = await relay(Buffer.from(body), worker);
    expect(response.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  test("still forwards ordinary workspace commands to the worker", async () => {
    const body = JSON.stringify({
      batch: [{ command: "get_projects" }, { command: "get_config" }],
    });
    const { response, forwarded } = await relay(Buffer.from(body), worker);
    expect(response.status).toBe(200);
    expect(forwarded).toEqual([body]);
  });

  test("leaves an ordinary node's setter to the node's own policy", async () => {
    const body = JSON.stringify(setter);
    const { response, forwarded } = await relay(Buffer.from(body), {
      baseUrl: "https://leaf.test",
      headers: {},
    });
    expect(response.status).toBe(200);
    expect(forwarded).toEqual([body]);
  });
});

describe("relaying a diagnostics read", () => {
  // The leaf admits get_node_diagnostics only with the link proof of its
  // attached controller. A relayed request carries this node's credential, so
  // a client's own controller and link headers must never travel with it.
  test("drops the controller and link headers a client supplies", async () => {
    const body = JSON.stringify({ command: "get_node_diagnostics", args: {} });
    const { sentHeaders } = await relay(
      Buffer.from(body),
      { baseUrl: "https://leaf.test", headers: {} },
      {
        "x-orkestrator-controller": "bk_desk",
        "x-orkestrator-node-link": "orklink_" + "A".repeat(43),
      },
    );
    expect(sentHeaders).toHaveLength(1);
    const names = Object.keys(sentHeaders[0]!).map((name) => name.toLowerCase());
    expect(names).not.toContain("x-orkestrator-controller");
    expect(names).not.toContain("x-orkestrator-node-link");
  });
});
