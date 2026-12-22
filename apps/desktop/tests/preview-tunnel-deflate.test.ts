import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { deflateRawSync } from "node:zlib";

import {
  PREVIEW_TUNNEL_PATH,
  type PreviewAttachmentDescriptor,
} from "@orkestrator/protocol/preview-access";
import {
  decodePreviewTunnelMuxData,
  encodePreviewTunnelMuxData,
  encodePreviewTunnelMuxFrame,
  PREVIEW_TUNNEL_MUX,
  PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_SUBPROTOCOL_V2,
} from "@orkestrator/protocol/preview-tunnel-mux";
import { previewErrorFromUnknown } from "@orkestrator/protocol/preview-services";
import { PREVIEW_TUNNEL_DEFLATE_MIN_BYTES } from "@orkestrator/protocol/node/preview-tunnel-deflate";
import {
  connectPreviewWebSocket,
  type PreviewWebSocket,
} from "@orkestrator/protocol/node/preview-websocket";

import {
  createPreviewHarness,
  type PreviewHarness,
} from "../../backend/src/core/previews/test-support";
import { PreviewTunnelServer } from "../../backend/src/preview-tunnel-server";
import { connectPreviewTunnelSocket } from "../electron/preview-tunnel-client";
import {
  PreviewTunnelSession,
  previewTunnelPeerIsRemote,
} from "../electron/preview-tunnel-session";
import {
  startPreviewFixture,
  type PreviewFixture,
} from "../../../test-fixtures/preview-app/server";

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out");
    await Bun.sleep(5);
  }
}

/** The body of a chunked HTTP/1.1 message. */
function dechunk(body: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const line = body.indexOf("\r\n", offset);
    const size = Number.parseInt(body.subarray(offset, line).toString(), 16);
    if (!size) return Buffer.concat(parts);
    parts.push(body.subarray(line + 2, line + 2 + size));
    offset = line + 2 + size + 2;
  }
}

function readAll(stream: Duplex): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.once("error", reject);
  });
}

describe("tunnel per-frame deflate (network-bytes 3010)", () => {
  let harness: PreviewHarness;
  let fixture: PreviewFixture;
  let gateway: Server;
  let tunnel: PreviewTunnelServer;
  let url: string;
  let serviceId: string;
  const sessions: PreviewTunnelSession[] = [];
  const raw: PreviewWebSocket[] = [];
  /** Payload sizes of the data frames that reached a deflating client uncoded. */
  let uncodedFrames: number[] = [];

  beforeEach(async () => {
    uncodedFrames = [];
    fixture = await startPreviewFixture({ marker: "deflate-app" });
    harness = await createPreviewHarness({ env: { ORKESTRATOR_PREVIEW_TRANSPORT: "1" } });
    await harness.addLocalEnvironment("local");
    await harness.runtime.init();
    const created = await harness.runtime.registry.register({
      environmentId: "local",
      label: "app",
      targetKind: "backend-host",
      applicationPort: fixture.port,
      addressFamily: "ipv4",
    });
    if (created.kind !== "definition") throw new Error("expected definition");
    serviceId = created.definition.serviceId;
    tunnel = new PreviewTunnelServer({
      runtime: harness.runtime,
      metrics: harness.runtime.metrics,
    });
    gateway = createServer((_request, response) => response.end());
    gateway.on("upgrade", (request, socket, head) => {
      if (!tunnel.handleUpgrade(request, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(gateway.address() as AddressInfo).port}${PREVIEW_TUNNEL_PATH}`;
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.close();
    for (const ws of raw.splice(0)) ws.terminate();
    tunnel.close();
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await fixture.close();
    await harness.cleanup();
  });

  async function attachment(): Promise<PreviewAttachmentDescriptor> {
    return harness.runtime.access.createAttachment({ serviceId, surface: "desktop-tunnel" });
  }

  async function session(deflate: boolean): Promise<PreviewTunnelSession> {
    const att = await attachment();
    const ws = await connectPreviewTunnelSocket(
      { url, attachmentId: att.attachmentId, credential: att.tunnel!.credential },
      PREVIEW_TUNNEL_SUBPROTOCOL_V2,
    );
    ws.on("message", (data, binary) => {
      if (!binary || !deflate) return;
      const frame = decodePreviewTunnelMuxData(data as Buffer, true);
      if (frame && !frame.deflated) uncodedFrames.push(frame.data.length);
    });
    const created = new PreviewTunnelSession(ws, {
      attachmentId: att.attachmentId,
      credential: att.tunnel!.credential,
      idleMs: 30_000,
      deflate,
      onClosed: () => {},
    });
    sessions.push(created);
    await created.ready;
    return created;
  }

  const counter = (name: string) => harness.runtime.metrics.snapshot().counters[name] ?? 0;

  test("a remote desktop's text arrives deflated and byte-identical, credit on decoded bytes", async () => {
    const client = await session(true);
    await until(() => counter("tunnel.deflate_sessions") === 1);
    const stream = await client.openStream(undefined, performance.now());
    const body = readAll(stream);
    stream.end("GET /binary HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n");
    const response = await body;
    const split = response.indexOf("\r\n\r\n");
    const head = response.subarray(0, split).toString();
    const payload = /transfer-encoding: chunked/i.test(head)
      ? dechunk(response.subarray(split + 4))
      : response.subarray(split + 4);
    expect(head).toStartWith("HTTP/1.1 200");
    // 1 MiB: four windows, so it only completes if credit returns decoded bytes.
    expect(payload.length).toBe(1024 * 1024);
    expect(payload.length).toBeGreaterThan(4 * PREVIEW_TUNNEL_MUX.windowBytes - 1);
    const sha = /x-sha256: ([0-9a-f]{64})/i.exec(head)?.[1];
    expect(createHash("sha256").update(payload).digest("hex")).toBe(sha!);
    expect(counter("tunnel.deflated_frames")).toBeGreaterThan(16);
    const source = counter("tunnel.deflate_source_bytes");
    const wire = counter("tunnel.deflate_wire_bytes");
    // The upstream's bytes arrive in whatever reads the host's TCP makes of
    // them, and a read too short to deflate goes as it is. So a slow host may
    // send a few short frames uncoded, but every byte is one or the other.
    for (const size of uncodedFrames) expect(size).toBeLessThan(PREVIEW_TUNNEL_DEFLATE_MIN_BYTES);
    expect(source + uncodedFrames.reduce((sum, size) => sum + size, 0)).toBe(response.length);
    expect(wire * 4).toBeLessThan(source);
  });

  test("a local desktop, or one that does not ask, gets raw frames", async () => {
    const client = await session(false);
    const stream = await client.openStream(undefined, performance.now());
    const body = readAll(stream);
    stream.end("GET /conditional/app.js HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n");
    expect((await body).toString()).toContain("deflate-app padding to compress");
    expect(counter("tunnel.deflate_sessions")).toBe(0);
    expect(counter("tunnel.deflated_frames")).toBe(0);

    expect(previewTunnelPeerIsRemote(url)).toBe(false);
    expect(previewTunnelPeerIsRemote("ws://localhost:1/x")).toBe(false);
    expect(previewTunnelPeerIsRemote("wss://[::1]:1/x")).toBe(false);
    expect(previewTunnelPeerIsRemote("wss://machine.tail1234.ts.net/x")).toBe(true);
    expect(previewTunnelPeerIsRemote("ws://100.64.1.2:4000/x")).toBe(true);
    expect(previewTunnelPeerIsRemote("not a url")).toBe(false);
  });

  test("DEFLATE after an OPEN, or twice, is a protocol violation", async () => {
    for (const script of [
      ["open", "deflate"],
      ["deflate", "deflate"],
    ] as const) {
      const att = await attachment();
      const ws = await connectPreviewWebSocket({
        url,
        protocol: PREVIEW_TUNNEL_SUBPROTOCOL_V2,
        maxPayload: 1024 * 1024,
        connectTimeoutMs: 2_000,
        handshakeTimeoutMs: 2_000,
      });
      raw.push(ws);
      const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
      const ready = new Promise<void>((resolve) =>
        ws.on("message", (data, binary) => {
          if (!binary && String(data).includes('"ready"')) resolve();
        }),
      );
      ws.start();
      ws.send(
        encodePreviewTunnelMuxFrame({
          type: "hello",
          version: 2,
          attachmentId: att.attachmentId,
          credential: att.tunnel!.credential,
        }),
      );
      await ready;
      for (const step of script)
        ws.send(
          encodePreviewTunnelMuxFrame(
            step === "open" ? { type: "open", stream: 1 } : { type: "deflate" },
          ),
        );
      expect(await closed).toBe(4400);
    }
  });
});

/** A session over a scripted WebSocket that records what the client sends. */
async function scriptedSession(options: { offer: boolean; deflate: boolean }) {
  const ws = new EventEmitter() as EventEmitter & {
    isOpen: boolean;
    send: (data: string | Buffer, binary?: boolean) => boolean;
    start: () => void;
    ping: () => void;
    close: (code: number) => void;
  };
  const sent: string[] = [];
  const closed: number[] = [];
  ws.isOpen = true;
  ws.send = (data) => {
    if (typeof data === "string") sent.push(data);
    return true;
  };
  ws.start = () => {};
  ws.ping = () => {};
  ws.close = (code) => {
    closed.push(code);
    ws.isOpen = false;
    ws.emit("close", code);
  };
  const session = new PreviewTunnelSession(ws as unknown as PreviewWebSocket, {
    attachmentId: "att_test",
    credential: "credential",
    idleMs: 30_000,
    deflate: options.deflate,
    onClosed: () => {},
  });
  ws.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "ready",
        serviceId: "service",
        endpointGeneration: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...(options.offer ? { deflate: true } : {}),
      }),
    ),
    false,
  );
  await session.ready;
  const opening = session.openStream(undefined, performance.now());
  ws.emit("message", Buffer.from(JSON.stringify({ type: "open-ok", stream: 1 })), false);
  const stream = await opening;
  return { ws, session, stream, sent, closed };
}

test("a backend that does not offer deflate is never asked for it", async () => {
  const { sent, session, stream } = await scriptedSession({ offer: false, deflate: true });
  expect(sent.some((frame) => frame.includes('"deflate"'))).toBe(false);
  stream.destroy();
  session.close();
});

test("a deflated frame that inflates past its bound fails only its stream", async () => {
  const { ws, sent, session, stream, closed } = await scriptedSession({
    offer: true,
    deflate: true,
  });
  expect(sent).toContain('{"type":"deflate"}');
  const text = Buffer.from("x".repeat(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES));
  const received: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => received.push(chunk));
  ws.emit("message", encodePreviewTunnelMuxData(1, deflateRawSync(text), true), true);
  await until(() => Buffer.concat(received).length === text.length);
  expect(Buffer.concat(received).equals(text)).toBe(true);

  const failed = new Promise<Error>((resolve) => stream.once("error", resolve));
  const bomb = deflateRawSync(Buffer.alloc(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + 1));
  ws.emit("message", encodePreviewTunnelMuxData(1, bomb, true), true);
  expect(previewErrorFromUnknown(await failed)?.category).toBe("invalid-request");
  expect(closed).toEqual([]);
  expect(session.isOpen).toBe(true);
  session.close();
});
