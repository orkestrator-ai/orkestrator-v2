import { afterEach, describe, expect, jest, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { constants as zlibConstants, deflateRawSync } from "node:zlib";

import {
  acceptPreviewWebSocket,
  connectPreviewWebSocket,
  PreviewWebSocket,
  PreviewWebSocketHandshakeError,
  webSocketAccept,
} from "./preview-websocket.js";

const servers: Server[] = [];
const endpoints: PreviewWebSocket[] = [];
/** Upgraded sockets a test answers by hand; `closeAllConnections` does not reach them. */
const upgraded: Duplex[] = [];

afterEach(async () => {
  for (const endpoint of endpoints.splice(0)) endpoint.terminate();
  for (const socket of upgraded.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

/**
 * Wakes its waiters whenever an event may have changed what they wait for.
 * Tests wait on the socket and endpoint events themselves rather than on a
 * fixed number of short sleeps, which a starved worker used up before the
 * bytes arrived (flake 10123). The test's own timeout is the hang watchdog.
 */
function signal() {
  let waiters: Array<() => void> = [];
  return {
    notify(): void {
      const woken = waiters;
      waiters = [];
      for (const resolve of woken) resolve();
    },
    async until(condition: () => boolean): Promise<void> {
      while (!condition()) await new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

async function echoServer(maxPayload = 1024): Promise<{
  port: number;
  accepted: PreviewWebSocket[];
  /** Resolves once the server has accepted its first WebSocket. */
  firstAccepted: Promise<PreviewWebSocket>;
}> {
  const accepted: PreviewWebSocket[] = [];
  let onAccepted!: (ws: PreviewWebSocket) => void;
  const firstAccepted = new Promise<PreviewWebSocket>((resolve) => (onAccepted = resolve));
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    const ws = acceptPreviewWebSocket(request, socket, head, { protocol: "test.v1", maxPayload });
    if (!ws) return;
    accepted.push(ws);
    endpoints.push(ws);
    ws.on("message", (data, binary) => ws.send(data, binary));
    ws.start();
    onAccepted(ws);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, accepted, firstAccepted };
}

async function client(port: number, maxPayload = 1024): Promise<PreviewWebSocket> {
  const ws = await connectPreviewWebSocket({
    url: `ws://127.0.0.1:${port}/`,
    protocol: "test.v1",
    maxPayload,
    connectTimeoutMs: 1_000,
    handshakeTimeoutMs: 1_000,
  });
  endpoints.push(ws);
  return ws;
}

function frame(
  opcode: number,
  payload: Buffer,
  options: { fin?: boolean; mask?: boolean; rsv1?: boolean } = {},
): Buffer {
  const mask = options.mask ?? true;
  const first = ((options.fin ?? true) ? 0x80 : 0) | (options.rsv1 ? 0x40 : 0) | opcode;
  const maskBit = mask ? 0x80 : 0;
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([first, maskBit | payload.length]);
  else if (payload.length < 65_536) {
    header = Buffer.from([first, maskBit | 126, 0, 0]);
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  if (!mask) return Buffer.concat([header, payload]);
  const key = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ key[index % 4]!));
  return Buffer.concat([header, key, masked]);
}

async function rawClient(port: number): Promise<{
  socket: Socket;
  received: () => Buffer;
  /** Resolves once `length` frame bytes have arrived or the socket has closed. */
  receivedAtLeast: (length: number) => Promise<void>;
}> {
  const socket = connect(port, "127.0.0.1");
  const arrived = signal();
  let ended = false;
  let received = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    arrived.notify();
  });
  socket.on("close", () => {
    ended = true;
    arrived.notify();
  });
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(
    "GET / HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nsec-websocket-protocol: test.v1\r\n\r\n",
  );
  await arrived.until(() => ended || received.includes("\r\n\r\n"));
  const end = received.indexOf("\r\n\r\n") + 4;
  expect(received.subarray(0, end).toString()).toContain(
    `Sec-WebSocket-Accept: ${webSocketAccept("dGhlIHNhbXBsZSBub25jZQ==")}`,
  );
  received = received.subarray(end);
  return {
    socket,
    received: () => received,
    receivedAtLeast: (length) => arrived.until(() => ended || received.length >= length),
  };
}

/** A server endpoint whose peer reads only when released, one write at a time. */
function slowPeer() {
  const received: Buffer[] = [];
  let held = true;
  let pending: (() => void) | undefined;
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      const flush = () => {
        received.push(chunk);
        callback();
      };
      if (held) pending = flush;
      else flush();
    },
  });
  const ws = new PreviewWebSocket(socket, { role: "server", maxPayload: 1024 });
  return {
    socket,
    ws,
    received: () => Buffer.concat(received),
    release() {
      held = false;
      const flush = pending;
      pending = undefined;
      flush?.();
    },
  };
}

/** Let stream write callbacks, which run on the next tick, settle. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => process.nextTick(resolve));
}

/** Real Bun TCP sockets with the receiving socket paused before any writes. */
async function tcpSlowPeer(closeDrainTimeoutMs = 2_000) {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const receiver = connect((server.address() as AddressInfo).port, "127.0.0.1");
  receiver.on("error", () => undefined);
  receiver.pause();
  const sender = await accepted;
  const ws = new PreviewWebSocket(sender, {
    role: "server",
    maxPayload: 64 * 1024,
    closeTimeoutMs: 100,
    closeDrainTimeoutMs,
  });
  const peer = new PreviewWebSocket(receiver, { role: "client", maxPayload: 64 * 1024 });
  return {
    ws,
    peer,
    async dispose() {
      ws.terminate();
      peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("preview websocket close over real TCP", () => {
  test("a paused TCP peer receives every queued byte before EOF and normal close", async () => {
    const pair = await tcpSlowPeer();
    try {
      const body = Buffer.alloc(16 * 1024 * 1024);
      for (let index = 0; index < body.length; index += 1) body[index] = index % 251;
      const received: Buffer[] = [];
      const events: string[] = [];
      pair.peer.on("message", (data, binary) => {
        if (binary) received.push(data);
        else events.push(data.toString());
      });
      const closed = new Promise<number>((resolve) => pair.peer.once("close", resolve));
      for (let offset = 0; offset < body.length; offset += 64 * 1024)
        pair.ws.send(body.subarray(offset, offset + 64 * 1024), true);
      pair.ws.send("eof", false);
      pair.ws.close(1000);
      // Wait for kernel write callbacks too: the TCP send buffer must really
      // be full, rather than merely observing synchronous writableLength.
      await Bun.sleep(200);
      expect(pair.ws.bufferedBytes).toBeGreaterThan(0);
      expect(pair.ws.socket.destroyed).toBe(false);
      pair.peer.start();
      expect(await closed).toBe(1000);
      expect(Buffer.concat(received)).toEqual(body);
      expect(events).toEqual(["eof"]);
    } finally {
      await pair.dispose();
    }
  });

  test("a TCP peer that never resumes is terminated at the drain deadline", async () => {
    const pair = await tcpSlowPeer(600);
    try {
      const closed: number[] = [];
      pair.ws.on("close", (code) => closed.push(code));
      const chunk = Buffer.alloc(64 * 1024, 0x62);
      for (let index = 0; index < 256; index += 1) pair.ws.send(chunk, true);
      pair.ws.close(1000);
      await Bun.sleep(200);
      expect(pair.ws.bufferedBytes).toBeGreaterThan(0);
      expect(pair.ws.socket.destroyed).toBe(false);
      await new Promise<void>((resolve) => pair.ws.once("close", () => resolve()));
      expect(pair.ws.socket.destroyed).toBe(true);
      expect(closed).toEqual([1000]);
    } finally {
      await pair.dispose();
    }
  });
});

describe("preview websocket close with a slow reader", () => {
  test("queued data reaches a slow reader before the close grace starts", async () => {
    jest.useFakeTimers();
    const peer = slowPeer();
    try {
      const payload = Buffer.alloc(64 * 1024, 0x61);
      peer.ws.send(payload, true);
      peer.ws.close(1000);
      // Far beyond the 2-second handshake grace, but within the drain bound.
      jest.advanceTimersByTime(10_000);
      expect(peer.socket.destroyed).toBe(false);
      peer.release();
      await settle();
      const bytes = peer.received();
      expect(bytes.subarray(10, 10 + payload.length).equals(payload)).toBe(true);
      expect(bytes.subarray(10 + payload.length)).toEqual(Buffer.from([0x88, 2, 0x03, 0xe8]));
      // The grace now runs from the flushed close frame.
      jest.advanceTimersByTime(1_999);
      expect(peer.socket.destroyed).toBe(false);
      jest.advanceTimersByTime(1);
      expect(peer.socket.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
      peer.ws.terminate();
    }
  });

  test("a reader that stopped is cut off at the close drain bound", () => {
    jest.useFakeTimers();
    const peer = slowPeer();
    const closed: number[] = [];
    peer.ws.on("close", (code) => closed.push(code));
    try {
      peer.ws.send(Buffer.alloc(64 * 1024, 0x61), true);
      peer.ws.close(1000);
      jest.advanceTimersByTime(29_999);
      expect(peer.socket.destroyed).toBe(false);
      jest.advanceTimersByTime(1);
      expect(peer.socket.destroyed).toBe(true);
      expect(closed).toEqual([1000]);
    } finally {
      jest.useRealTimers();
      peer.ws.terminate();
    }
  });

  test("a close the peer starts also waits for queued data to reach it", async () => {
    jest.useFakeTimers();
    const peer = slowPeer();
    try {
      const payload = Buffer.alloc(64 * 1024, 0x61);
      peer.ws.start();
      peer.ws.send(payload, true);
      peer.socket.push(frame(0x8, Buffer.from([0x03, 0xe8])));
      await settle();
      jest.advanceTimersByTime(10_000);
      expect(peer.socket.destroyed).toBe(false);
      peer.release();
      await settle();
      expect(peer.received().subarray(10 + payload.length)).toEqual(
        Buffer.from([0x88, 2, 0x03, 0xe8]),
      );
      jest.advanceTimersByTime(2_000);
      expect(peer.socket.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
      peer.ws.terminate();
    }
  });
});

describe("preview websocket", () => {
  test("echoes text and binary between client and server", async () => {
    const { port } = await echoServer();
    const ws = await client(port);
    const messages: Array<[string, boolean]> = [];
    const arrived = signal();
    ws.on("message", (data, binary) => {
      messages.push([binary ? data.toString("hex") : data.toString(), binary]);
      arrived.notify();
    });
    ws.start();
    ws.send("hello");
    ws.send(Buffer.from([0xde, 0xad]));
    await arrived.until(() => messages.length >= 2);
    expect(messages).toEqual([
      ["hello", false],
      ["dead", true],
    ]);
  });

  test("reassembles fragmented messages and answers pings", async () => {
    const { port } = await echoServer();
    const raw = await rawClient(port);
    raw.socket.write(
      Buffer.concat([
        frame(0x1, Buffer.from("he"), { fin: false }),
        frame(0x9, Buffer.from("p")),
        frame(0x0, Buffer.from("llo")),
      ]),
    );
    await raw.receivedAtLeast(10);
    const bytes = raw.received();
    // pong first (control frames may interleave), then the reassembled echo.
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0x8a, 0x01, 0x70]));
    expect(bytes.subarray(3)).toEqual(Buffer.from([0x81, 0x05, ...Buffer.from("hello")]));
    raw.socket.destroy();
  });

  test("unmasked client frames and oversize messages close the connection", async () => {
    const { port } = await echoServer(8);
    const unmasked = await rawClient(port);
    unmasked.socket.write(frame(0x1, Buffer.from("x"), { mask: false }));
    await unmasked.receivedAtLeast(4);
    expect(unmasked.received().readUInt16BE(2)).toBe(1002);
    const big = await rawClient(port);
    big.socket.write(frame(0x2, Buffer.alloc(9)));
    await big.receivedAtLeast(4);
    expect(big.received().readUInt16BE(2)).toBe(1009);
    unmasked.socket.destroy();
    big.socket.destroy();
  });

  test("64-bit payload lengths round-trip in both directions", async () => {
    const { port } = await echoServer(200_000);
    const payload = Buffer.alloc(70_000);
    for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
    // Raw frame with the 127 length form decodes on the server; the echo is
    // encoded with the same form.
    const raw = await rawClient(port);
    raw.socket.write(frame(0x2, payload));
    await raw.receivedAtLeast(10 + payload.length);
    const bytes = raw.received();
    expect(bytes[0]).toBe(0x82);
    expect(bytes[1]).toBe(127);
    expect(bytes.readBigUInt64BE(2)).toBe(BigInt(payload.length));
    expect(bytes.subarray(10).equals(payload)).toBe(true);
    raw.socket.destroy();
    // Endpoint to endpoint (client frames are masked).
    const ws = await client(port, 200_000);
    const echoed = new Promise<Buffer>((resolve) => ws.on("message", (data) => resolve(data)));
    ws.start();
    ws.send(payload);
    expect((await echoed).equals(payload)).toBe(true);
  });

  test("a close frame with a one-byte payload is a protocol error", async () => {
    const { port } = await echoServer();
    const raw = await rawClient(port);
    raw.socket.write(frame(0x8, Buffer.from([0x03])));
    await raw.receivedAtLeast(4);
    const bytes = raw.received();
    expect(bytes[0]).toBe(0x88);
    expect(bytes.readUInt16BE(2)).toBe(1002);
    raw.socket.destroy();
  });

  test("close handshake reports the peer's code", async () => {
    const { port, firstAccepted } = await echoServer();
    const ws = await client(port);
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.start();
    (await firstAccepted).close(4410, "revoked");
    expect(await closed).toBe(4410);
  });

  test("handshake rejects a mismatched subprotocol or status", async () => {
    const server = createServer((_request, response) => response.end("nope"));
    server.on("upgrade", (_request, socket) =>
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const error = await client((server.address() as AddressInfo).port).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(PreviewWebSocketHandshakeError);
    expect((error as PreviewWebSocketHandshakeError).status).toBe(403);
  });
});

const AGREED = "permessage-deflate; server_no_context_takeover; client_no_context_takeover";

/** One message's payload as a sender without context takeover writes it. */
function deflated(payload: Buffer): Buffer {
  const coded = deflateRawSync(payload, { finishFlush: zlibConstants.Z_SYNC_FLUSH });
  return coded.subarray(0, coded.length - 4);
}

/**
 * A server that answers the upgrade with `extensions` and then writes `frames`.
 * It ends the connection once the client's close frame arrives, as a real
 * server does. Left unanswered, each close costs the client's 2 s grace, and
 * four refusals in one test outlasted Bun's 5 s limit (flake 10123).
 */
async function deflateServer(extensions: string | null, frames: Buffer[] = []) {
  let offered: string | undefined;
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    offered = request.headers["sec-websocket-extensions"];
    upgraded.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      if ((chunk[0]! & 0x0f) === 0x8) socket.end();
    });
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${webSocketAccept(String(request.headers["sec-websocket-key"]))}`,
        "Sec-WebSocket-Protocol: test.v1",
        ...(extensions === null ? [] : [`Sec-WebSocket-Extensions: ${extensions}`]),
        "",
        "",
      ].join("\r\n"),
    );
    if (frames.length) socket.write(Buffer.concat(frames));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, offered: () => offered };
}

async function inflatingClient(port: number, inflate = true, maxPayload = 64 * 1024) {
  const ws = await connectPreviewWebSocket({
    url: `ws://127.0.0.1:${port}/`,
    protocol: "test.v1",
    maxPayload,
    connectTimeoutMs: 1_000,
    handshakeTimeoutMs: 1_000,
    inflate,
  });
  endpoints.push(ws);
  const messages: Array<[string, boolean]> = [];
  const changed = signal();
  let closeCode: number | null = null;
  ws.on("message", (data, binary) => {
    messages.push([data.toString(), binary]);
    changed.notify();
  });
  ws.on("close", (code) => {
    closeCode = code;
    changed.notify();
  });
  return { ws, messages, changed, closeCode: () => closeCode };
}

/** The code the client closed with after `frames`. */
async function refusal(extensions: string | null, frames: Buffer[], inflate = true) {
  const { port } = await deflateServer(extensions, frames);
  const { ws, messages, changed, closeCode } = await inflatingClient(port, inflate, 1024);
  ws.start();
  await changed.until(() => closeCode() !== null);
  expect(messages).toEqual([]);
  return closeCode();
}

describe("preview websocket permessage-deflate (client, receive only)", () => {
  test("inflates each message alone, whole or fragmented, beside plain ones", async () => {
    const text = "Compiling module ".repeat(200);
    const coded = deflated(Buffer.from(text));
    const server = (opcode: number, payload: Buffer, options = {}) =>
      frame(opcode, payload, { mask: false, ...options });
    const { port, offered } = await deflateServer(AGREED, [
      server(0x2, coded, { rsv1: true }),
      server(0x1, Buffer.from("plain")),
      server(0x1, coded.subarray(0, 10), { rsv1: true, fin: false }),
      server(0x9, Buffer.from("p")),
      server(0x0, coded.subarray(10)),
      server(0x1, deflated(Buffer.alloc(0)), { rsv1: true }),
    ]);
    const { ws, messages, changed } = await inflatingClient(port);
    ws.start();
    await changed.until(() => messages.length === 4);
    expect(offered()).toBe(AGREED);
    expect(messages).toEqual([
      [text, true],
      ["plain", false],
      [text, false],
      ["", false],
    ]);
    expect(ws.isOpen).toBe(true);
  });

  test("a message that inflates past the payload bound closes with 1009", async () => {
    // The frame itself is under the bound: only the inflated size is not.
    const bomb = deflated(Buffer.alloc(100 * 1024));
    expect(bomb.length).toBeLessThan(1024);
    expect(await refusal(AGREED, [frame(0x2, bomb, { mask: false, rsv1: true })])).toBe(1009);
  });

  test("a message of exactly the payload bound arrives though deflating made it larger", async () => {
    const maxPayload = 256 * 1024;
    const payload = randomBytes(maxPayload);
    const coded = deflated(payload);
    expect(coded.length).toBeGreaterThan(maxPayload);
    const rest = { mask: false, fin: false };
    const { port } = await deflateServer(AGREED, [
      frame(0x2, coded, { mask: false, rsv1: true }),
      frame(0x2, coded.subarray(0, 1000), { ...rest, rsv1: true }),
      frame(0x0, coded.subarray(1000, 200_000), rest),
      frame(0x0, coded.subarray(200_000), { mask: false }),
      // The same message again, so nothing of the last one is still counted.
      frame(0x2, coded, { mask: false, rsv1: true }),
    ]);
    const { ws, messages, changed, closeCode } = await inflatingClient(port, true, maxPayload);
    const received: Buffer[] = [];
    ws.on("message", (data) => received.push(data));
    ws.start();
    await changed.until(() => messages.length === 3 || closeCode() !== null);
    expect(closeCode()).toBeNull();
    expect(received.map((data) => data.equals(payload))).toEqual([true, true, true]);
  });

  test("the room for deflate's overhead admits no larger message", async () => {
    const whole = (payload: Buffer, rsv1: boolean) => [frame(0x2, payload, { mask: false, rsv1 })];
    const fragmented = (payload: Buffer, rsv1: boolean) => [
      frame(0x2, payload.subarray(0, 600), { mask: false, rsv1, fin: false }),
      frame(0x0, payload.subarray(600), { mask: false }),
    ];
    // One byte over the bound, and past what even the wire may carry. A
    // message that is not deflated has no such room.
    const sent = [deflated(randomBytes(1025)), deflated(randomBytes(4096))]
      .flatMap((coded) => [whole(coded, true), fragmented(coded, true)])
      .concat([whole(randomBytes(1025), false), fragmented(randomBytes(1025), false)]);
    const codes = await Promise.all(sent.map((frames) => refusal(AGREED, frames)));
    expect(codes).toEqual(sent.map(() => 1009));
  });

  test("corrupt deflate data closes with 1007", async () => {
    const corrupt = frame(0x2, Buffer.from([0xff, 0xff, 0xff, 0xff]), { mask: false, rsv1: true });
    expect(await refusal(AGREED, [corrupt])).toBe(1007);
  });

  test("RSV1 is refused where it was not negotiated or does not belong", async () => {
    const coded = deflated(Buffer.from("text"));
    const marked = (opcode: number) => frame(opcode, coded, { mask: false, rsv1: true });
    expect(await refusal(null, [marked(0x1)])).toBe(1002);
    expect(await refusal(null, [marked(0x1)], false)).toBe(1002);
    expect(await refusal(AGREED, [marked(0x9)])).toBe(1002);
    expect(await refusal(AGREED, [marked(0x0)])).toBe(1002);
  });

  test("a server that declines is used uncompressed, and nothing is offered unasked", async () => {
    const plain = frame(0x1, Buffer.from("plain"), { mask: false });
    for (const inflate of [true, false]) {
      const { port, offered } = await deflateServer(null, [plain]);
      const { ws, messages, changed } = await inflatingClient(port, inflate);
      ws.start();
      await changed.until(() => messages.length === 1);
      expect(messages).toEqual([["plain", false]]);
      expect(offered()).toBe(inflate ? AGREED : undefined);
    }
  });

  test("an answer this client cannot honour fails the handshake", async () => {
    for (const answer of [
      "permessage-deflate",
      "permessage-deflate; server_no_context_takeover; client_max_window_bits=9",
      "x-other; server_no_context_takeover",
    ]) {
      const { port } = await deflateServer(answer);
      const error = await inflatingClient(port).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(PreviewWebSocketHandshakeError);
    }
  });
});
