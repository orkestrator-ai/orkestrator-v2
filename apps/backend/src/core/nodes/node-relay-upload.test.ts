import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";

import { relayHttp } from "./node-relay.js";
import { isNodeRoutingExcludedCommand } from "./node-routing.js";
import { grantAdmits } from "./workspace-grant-test-support.js";

// A local file uploaded to a conversation on another machine travels as one
// `upload_prompt_file` invoke, relayed by the command node when the browser
// cannot reach the leaf directly. The largest upload the composer sends
// (8 MiB, about 11 MiB once base64-encoded) must pass the relay unchanged.

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

class CapturedResponse extends Writable {
  status = 0;
  headersSent = false;
  readonly chunks: Buffer[] = [];

  writeHead(status: number): this {
    this.status = status;
    this.headersSent = true;
    return this;
  }

  setHeader(): void {}

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
}

test("the command node relays a maximum-size upload to the owning leaf byte for byte", async () => {
  expect(grantAdmits("upload_prompt_file")).toBe(true);
  expect(isNodeRoutingExcludedCommand("upload_prompt_file")).toBe(false);

  const base64Data = randomBytes(MAX_UPLOAD_BYTES).toString("base64");
  const body = Buffer.from(
    JSON.stringify({
      command: "upload_prompt_file",
      args: { environmentId: "worker", filename: "notes.bin", base64Data },
    }),
  );
  const request = Object.assign(Readable.from([body]), {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(body.length) },
  }) as unknown as IncomingMessage;
  const response = new CapturedResponse();
  const forwarded: Array<{ url: string; body: Buffer }> = [];
  const handled = await relayHttp(
    request,
    response as unknown as ServerResponse,
    new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/invoke"),
    () => ({ baseUrl: "https://leaf.test", headers: {} }),
    grantAdmits,
    (async (url: string | URL, init: RequestInit) => {
      const sent = init.body as Uint8Array;
      forwarded.push({
        url: String(url),
        body: Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength),
      });
      return Response.json({ result: { name: "notes.bin", path: "/w/notes.bin" } });
    }) as typeof fetch,
  );
  await new Promise((resolve) => setImmediate(resolve));

  expect(handled).toBe(true);
  expect(response.status).toBe(200);
  expect(forwarded).toHaveLength(1);
  expect(forwarded[0]!.url).toBe("https://leaf.test/__orkestrator/invoke");
  expect(forwarded[0]!.body.equals(body)).toBe(true);
  expect(Buffer.concat(response.chunks).toString("utf8")).toContain("/w/notes.bin");
});
