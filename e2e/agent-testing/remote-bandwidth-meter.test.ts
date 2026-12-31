import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import {
  MAX_QUEUED_BYTES,
  MAX_REQUEST_HEAD_BYTES,
  PACKET_BYTES,
  RequestStream,
  ShapedPipe,
  bytesPerMs,
  categorize,
  commandOf,
  drawLosses,
  heldBack,
  linkDelta,
  numericDelta,
  percentile,
  seededRandom,
  startCountingLink,
  type CountingLink,
  type LinkCategory,
  type LinkShape,
  type Segment,
} from "./remote-bandwidth-meter";

// The test preload replaces the global with happy-dom's, which applies a page's
// same-origin policy to these loopback requests.
const fetch = Bun.fetch;

let link: CountingLink | undefined;
let gateway: http.Server | net.Server | undefined;
const clientSockets = new Set<net.Socket>();
afterEach(async () => {
  for (const socket of Array.from(clientSockets)) socket.destroy();
  clientSockets.clear();
  await link?.close();
  link = undefined;
  if (gateway && "closeAllConnections" in gateway) gateway.closeAllConnections();
  await new Promise<void>((resolve) => (gateway ? gateway.close(() => resolve()) : resolve()));
  gateway = undefined;
});

/** A raw TCP client of the link, so a test chooses exactly how its bytes are split. */
async function rawClient(url: string): Promise<{
  socket: net.Socket;
  received: () => Buffer;
  ended: Promise<void>;
  /** Writes each part on its own, waiting between them so TCP cannot coalesce them. */
  writeParts: (parts: string[]) => Promise<void>;
  /** Resolves once `bytes` have arrived in total. */
  receivedAtLeast: (bytes: number) => Promise<void>;
}> {
  const { port } = new URL(url);
  const socket = net.connect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true });
  socket.setNoDelay(true);
  clientSockets.add(socket);
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  const chunks: Buffer[] = [];
  let total = 0;
  const waiters: Array<{ bytes: number; resolve: () => void }> = [];
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    total += chunk.byteLength;
    for (const waiter of waiters.splice(0)) {
      if (total >= waiter.bytes) waiter.resolve();
      else waiters.push(waiter);
    }
  });
  const ended = new Promise<void>((resolve) => socket.once("end", () => resolve()));
  return {
    socket,
    received: () => Buffer.concat(chunks),
    ended,
    async writeParts(parts) {
      for (const part of parts) {
        socket.write(part);
        await Bun.sleep(15);
      }
    },
    receivedAtLeast: (bytes) =>
      new Promise<void>((resolve) => {
        if (total >= bytes) resolve();
        else waiters.push({ bytes, resolve });
      }),
  };
}

/** A gateway that answers every request with a fixed response, keeping the connection. */
async function startRawGateway(respond: (request: string) => string, closeAfter = false) {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let held = "";
    // Half-open, so a test sees the relay's end of stream; tracked, so teardown can close it.
    clientSockets.add(socket);
    socket.once("close", () => clientSockets.delete(socket));
    socket.once("end", () => socket.end());
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      held += chunk.toString("latin1");
      for (;;) {
        const end = held.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = held.slice(0, end);
        const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? "0");
        if (held.length < end + 4 + length) return;
        held = held.slice(end + 4 + length);
        socket.write(respond(head));
        if (closeAfter) {
          socket.end();
          return;
        }
      }
    });
  });
  gateway = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function response(body: string, headers = ""): string {
  return `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n${headers}\r\n${body}`;
}

/** Bytes per class of what a parser released. */
function bytesBy(segments: Segment[]): Partial<Record<LinkCategory, number>> {
  const totals: Partial<Record<LinkCategory, number>> = {};
  for (const segment of segments) {
    totals[segment.category] = (totals[segment.category] ?? 0) + segment.bytes.byteLength;
  }
  return totals;
}

async function startGateway(): Promise<string> {
  gateway = http.createServer((request, response) => {
    if (request.url?.startsWith("/__orkestrator/events")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${"e".repeat(1_000)}\n\n`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
    response.end(JSON.stringify({ result: "r".repeat(500) }));
  });
  await new Promise<void>((resolve) => gateway!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
}

describe("classification", () => {
  test("gateway routes map to their class; anything else is other", () => {
    expect(categorize("/__orkestrator/events?since=4")).toBe("events");
    expect(categorize("/__orkestrator/invoke")).toBe("invoke");
    expect(categorize("/__orkestrator/terminal", true)).toBe("websocket");
    expect(categorize("/src/main.tsx")).toBe("other");
  });

  test("an invoke body names its command, never more", () => {
    expect(commandOf(Buffer.from('{"command":"get_projects","args":{"secret":"x"}}'))).toBe(
      "get_projects",
    );
    expect(commandOf(Buffer.from('{"args":{}}'))).toBeUndefined();
  });

  test("kbit/s are 1,000 bits, as the in-process baseline's throttle counts them", () => {
    expect(bytesPerMs(512)).toBe(64);
    expect(bytesPerMs(64)).toBe(8);
    expect(bytesPerMs(0)).toBe(0);
    expect(bytesPerMs(undefined)).toBe(0);
  });
});

describe("request stream", () => {
  function feedAll(stream: RequestStream, parts: string[]): Segment[] {
    return parts.flatMap((part) => stream.feed(Buffer.from(part, "latin1")));
  }

  test("a request head split anywhere is held whole, then classified", () => {
    const requests: LinkCategory[] = [];
    const stream = new RequestStream({ onRequest: (category) => requests.push(category) });
    const head = "POST /__orkestrator/invoke HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n";
    const parts = [
      "PO",
      "ST /__orkestr",
      "ator/invoke HTTP/1.1\r",
      "\nhost: x\r\ncontent-length: 0\r\n\r",
      "\n",
    ];
    const released = parts.map((part) => stream.feed(Buffer.from(part)));
    // Nothing leaves before the head is complete; then all of it, as an invoke.
    expect(released.slice(0, -1).every((segments) => segments.length === 0)).toBe(true);
    expect(bytesBy(released.flat())).toEqual({ invoke: head.length });
    expect(requests).toEqual(["invoke"]);
  });

  test("an Upgrade header split across writes still makes the connection a WebSocket", () => {
    const stream = new RequestStream();
    const segments = feedAll(stream, [
      "GET /__orkestrator/terminal HTTP/1.1\r\nUpgr",
      "ade: webso",
      "cket\r\nConnection: Upgrade\r\n\r\n",
      "\x81\x05frame",
    ]);
    expect(stream.category).toBe("websocket");
    expect(Object.keys(bytesBy(segments))).toEqual(["websocket"]);
  });

  test("an invoke's command field split across body writes is still named", () => {
    const commands: string[] = [];
    const stream = new RequestStream({ onCommand: (name) => commands.push(name) });
    const body = '{"command":"get_projects","args":{}}';
    feedAll(stream, [
      `POST /__orkestrator/invoke HTTP/1.1\r\ncontent-length: ${body.length}\r\n\r\n{"comm`,
      'and":"get_pro',
      'jects","args":{}}',
    ]);
    expect(stream.command).toBe("get_projects");
    expect(commands).toEqual(["get_projects"]);
  });

  test("a body that looks like a request line never starts a request", () => {
    const requests: LinkCategory[] = [];
    const stream = new RequestStream({ onRequest: (category) => requests.push(category) });
    const body = "GET /__orkestrator/events HTTP/1.1\r\n\r\n";
    feedAll(stream, [
      `POST /__orkestrator/invoke HTTP/1.1\r\ncontent-length: ${body.length}\r\n\r\n`,
      body,
    ]);
    expect(requests).toEqual(["invoke"]);
    expect(stream.category).toBe("invoke");
  });

  test("sequential keep-alive requests are each charged to their own class", () => {
    const stream = new RequestStream();
    const body = '{"command":"get_projects"}';
    const invoke = `POST /__orkestrator/invoke HTTP/1.1\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
    const asset = "GET /src/main.tsx HTTP/1.1\r\nhost: x\r\n\r\n";
    // The second head arrives in the same write as the end of the first body.
    const segments = feedAll(stream, [
      invoke.slice(0, 60),
      invoke.slice(60) + asset.slice(0, 10),
      asset.slice(10),
    ]);
    expect(bytesBy(segments)).toEqual({ invoke: invoke.length, other: asset.length });
    expect(stream.category).toBe("other");
    expect(stream.command).toBeUndefined();
  });

  test("a chunked body is framed by its chunks, trailer included", () => {
    const requests: LinkCategory[] = [];
    const stream = new RequestStream({ onRequest: (category) => requests.push(category) });
    const invoke =
      "POST /__orkestrator/invoke HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\n" +
      '7\r\n{"comma\r\n13;ext=1\r\nnd":"get_projects"}\r\n0\r\nx-trailer: y\r\n\r\n';
    const next = "GET /__orkestrator/events HTTP/1.1\r\n\r\n";
    const text = invoke + next;
    const segments = feedAll(stream, text.match(/[\s\S]{1,9}/g)!);
    expect(requests).toEqual(["invoke", "events"]);
    expect(stream.command).toBeUndefined();
    expect(bytesBy(segments)).toEqual({ invoke: invoke.length, events: next.length });
  });

  test("a head past the bound is released as it stands, never held without limit", () => {
    const stream = new RequestStream();
    const segments = stream.feed(
      Buffer.from(`GET /x HTTP/1.1\r\nx-long: ${"a".repeat(MAX_REQUEST_HEAD_BYTES)}`),
    );
    expect(segments).toHaveLength(1);
    expect(stream.feed(Buffer.from("more"))).toEqual([
      { bytes: Buffer.from("more"), category: "other" },
    ]);
  });

  test("an encrypted connection is passed on at once and never read as requests", () => {
    const seen: LinkCategory[] = [];
    const stream = new RequestStream({ onRequest: (category) => seen.push(category) });
    const hello = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00]);
    const later = Buffer.from("GET / HTTP/1.1\r\n\r\n");
    expect(stream.feed(hello)).toEqual([{ bytes: hello, category: "other" }]);
    expect(stream.feed(later)).toEqual([{ bytes: later, category: "other" }]);
    expect(seen).toEqual([]);
  });

  test("a partial head is released when the client ends its side", () => {
    const stream = new RequestStream();
    expect(stream.feed(Buffer.from("GET /x HT"))).toEqual([]);
    expect(stream.flush()).toEqual([{ bytes: Buffer.from("GET /x HT"), category: "other" }]);
    expect(stream.flush()).toEqual([]);
  });
});

describe("counting link", () => {
  test("counts each class's wire bytes, headers included", async () => {
    link = await startCountingLink(await startGateway());
    const before = link.snapshot();
    const invoke = await fetch(`${link.url}/__orkestrator/invoke`, {
      method: "POST",
      body: JSON.stringify({ command: "get_projects", args: {} }),
    });
    const invokeBody = await invoke.text();
    const events = await (await fetch(`${link.url}/__orkestrator/events`)).text();
    const delta = linkDelta(before, link.snapshot());
    expect(delta.requests.invoke).toBe(1);
    expect(delta.requests.events).toBe(1);
    // Body plus status line and headers.
    expect(delta.down.invoke).toBeGreaterThan(invokeBody.length);
    expect(delta.down.events).toBeGreaterThan(events.length);
    expect(delta.up.invoke).toBeGreaterThan(0);
    expect(delta.commands.get_projects?.requests).toBe(1);
    expect(delta.commands.get_projects?.down).toBe(delta.down.invoke);
    expect(delta.downBytes).toBe(delta.down.invoke + delta.down.events + delta.down.other);
    expect(link.snapshot().lastStreamDelivery).toBeGreaterThan(0);
  });

  test("the queue peak covers one window at a time", async () => {
    link = await startCountingLink(await startGateway(), { latencyMs: 5 });
    await (await fetch(`${link.url}/__orkestrator/events`)).text();
    expect(link.snapshot().peakQueuedBytes).toBeGreaterThan(0);
    link.resetPeak();
    expect(link.snapshot().peakQueuedBytes).toBe(0);
  });

  test("a shaped link delivers at its rate and latency", async () => {
    link = await startCountingLink(await startGateway(), { kbps: 64, latencyMs: 30 });
    const startedAt = Date.now();
    // About 1.2 KB down at 64 kbit/s (8,000 B/s) plus 30 ms each way.
    await (await fetch(`${link.url}/__orkestrator/events`)).text();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
    link.shape({});
    const unshapedAt = Date.now();
    await (await fetch(`${link.url}/__orkestrator/events`)).text();
    expect(Date.now() - unshapedAt).toBeLessThan(150);
  });

  test("requests and commands split across TCP writes are counted exactly", async () => {
    const answer = response('{"result":"ok"}');
    link = await startCountingLink(await startRawGateway(() => answer));
    const client = await rawClient(link.url);
    const before = link.snapshot();
    const body = '{"command":"get_projects","args":{}}';
    await client.writeParts([
      "POST /__orkes",
      `trator/invoke HTTP/1.1\r\nhost: x\r\ncontent-len`,
      `gth: ${body.length}\r\n\r\n{"comm`,
      body.slice(6),
    ]);
    await client.receivedAtLeast(answer.length);
    const delta = linkDelta(before, link.snapshot());
    expect(delta.requests).toEqual({ events: 0, invoke: 1, websocket: 0, other: 0 });
    expect(delta.commands).toEqual({ get_projects: { requests: 1, down: answer.length } });
    expect(delta.down.invoke).toBe(answer.length);
  });

  test("an invoke then an asset on one keep-alive connection are charged apart", async () => {
    const invokeAnswer = response(`{"result":"${"r".repeat(300)}"}`);
    const assetAnswer = response("a".repeat(700));
    link = await startCountingLink(
      await startRawGateway((head) => (head.includes("/invoke") ? invokeAnswer : assetAnswer)),
    );
    const before = link.snapshot();
    const client = await rawClient(link.url);
    const body = '{"command":"get_projects"}';
    const invoke = `POST /__orkestrator/invoke HTTP/1.1\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
    const asset = "GET /src/main.tsx HTTP/1.1\r\nhost: x\r\n\r\n";
    await client.writeParts([invoke]);
    await client.receivedAtLeast(invokeAnswer.length);
    await client.writeParts([asset]);
    await client.receivedAtLeast(invokeAnswer.length + assetAnswer.length);
    const delta = linkDelta(before, link.snapshot());
    expect(delta.connections).toBe(1);
    expect(delta.requests).toEqual({ events: 0, invoke: 1, websocket: 0, other: 1 });
    expect(delta.down.invoke).toBe(invokeAnswer.length);
    expect(delta.down.other).toBe(assetAnswer.length);
    expect(delta.up.invoke).toBe(invoke.length);
    expect(delta.up.other).toBe(asset.length);
    expect(delta.commands.get_projects).toEqual({ requests: 1, down: invokeAnswer.length });
  });

  test("a finite response with Connection: close arrives whole before the link closes", async () => {
    const answer = response("b".repeat(20_000), "connection: close\r\n");
    link = await startCountingLink(await startRawGateway(() => answer, true), {
      kbps: 2_000,
      latencyMs: 30,
    });
    const client = await rawClient(link.url);
    const before = link.snapshot();
    await client.writeParts(["GET /src/main.tsx HTTP/1.1\r\nhost: x\r\n\r\n"]);
    // 20 KB at 250 B/ms is about 80 ms behind 30 ms of latency: the gateway
    // has long closed its side when the body is still queued.
    await client.ended;
    expect(client.received().toString("latin1")).toBe(answer);
    const after = link.snapshot();
    expect(linkDelta(before, after).down.other).toBe(answer.length);
    expect(after.droppedBytes).toBe(0);
  });

  test("a reset drops what is queued for the connection and counts it as dropped", async () => {
    const answer = response("c".repeat(50_000));
    link = await startCountingLink(await startRawGateway(() => answer), {
      kbps: 64,
      latencyMs: 30,
    });
    const client = await rawClient(link.url);
    const request = "GET /src/main.tsx HTTP/1.1\r\nhost: x\r\n\r\n";
    await client.writeParts([request]);
    // The answer is queued behind the 8 B/ms link: reset before it is delivered.
    // The request waits in the link too, so only a longer queue is the answer's.
    const answerQueued = () => link!.snapshot().peakQueuedBytes > request.length;
    for (let attempt = 0; attempt < 100 && !answerQueued(); attempt += 1) {
      await Bun.sleep(10);
    }
    expect(answerQueued()).toBe(true);
    client.socket.resetAndDestroy();
    for (let attempt = 0; attempt < 100 && link.snapshot().droppedBytes === 0; attempt += 1) {
      await Bun.sleep(10);
    }
    const after = link.snapshot();
    expect(after.droppedBytes).toBeGreaterThan(0);
    expect(after.down.other + after.droppedBytes).toBeLessThanOrEqual(answer.length);
  });
});

describe("shaped pipe", () => {
  function fakeSocket() {
    const written: Buffer[] = [];
    const events: string[] = [];
    let paused = false;
    const emitter = new EventEmitter();
    const state = { flowing: true, writableLength: 0 };
    // A getter, not a copied value: the pipe reads the buffered length as it changes.
    Object.defineProperty(emitter, "writableLength", { get: () => state.writableLength });
    const socket = Object.assign(emitter, {
      destroyed: false,
      writable: true,
      write: (chunk: Buffer) => {
        written.push(chunk);
        events.push(`write:${chunk.toString()}`);
        return state.flowing;
      },
      end: () => {
        events.push("end");
      },
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
      },
    });
    return {
      written,
      events,
      state,
      get paused() {
        return paused;
      },
      drain() {
        state.flowing = true;
        state.writableLength = 0;
        emitter.emit("drain");
      },
      socket: socket as unknown as Socket,
    };
  }

  test("stops reading the sender past the byte bound and resumes once it drains", async () => {
    let now = 0;
    const pipe = new ShapedPipe({ latencyMs: 10 }, () => now);
    const from = fakeSocket();
    const to = fakeSocket();
    let delivered = 0;
    const chunk = Buffer.alloc(1024 * 1024);
    const total = MAX_QUEUED_BYTES + chunk.byteLength;
    let drained!: () => void;
    const allDelivered = new Promise<void>((resolve) => {
      drained = resolve;
    });
    for (let index = 0; index <= MAX_QUEUED_BYTES / chunk.byteLength; index += 1) {
      pipe.push(from.socket, to.socket, chunk, () => {
        delivered += chunk.byteLength;
        if (delivered === total) drained();
      });
    }
    expect(from.paused).toBe(true);
    expect(pipe.bytesQueued).toBeGreaterThan(MAX_QUEUED_BYTES);
    // Past every chunk's latency: the pending timer delivers them all.
    now = 20;
    await allDelivered;
    expect(pipe.bytesQueued).toBe(0);
    expect(delivered).toBe(total);
    expect(from.paused).toBe(false);
    expect(pipe.peakQueuedBytes).toBe(MAX_QUEUED_BYTES + chunk.byteLength);
    pipe.stop();
  });

  test("a destination that returned false gets nothing more until it drains", () => {
    const pipe = new ShapedPipe({});
    const from = fakeSocket();
    const to = fakeSocket();
    const other = fakeSocket();
    let accounted = 0;
    to.state.flowing = false;
    pipe.push(from.socket, to.socket, Buffer.from("a"), () => (accounted += 1));
    pipe.push(from.socket, to.socket, Buffer.from("b"), () => (accounted += 1));
    pipe.push(from.socket, to.socket, Buffer.from("c"), () => (accounted += 1));
    // Another connection on the same link is not held behind it.
    pipe.push(from.socket, other.socket, Buffer.from("x"), () => undefined);
    expect(to.events).toEqual(["write:a"]);
    expect(other.events).toEqual(["write:x"]);
    expect(accounted).toBe(1);
    expect(pipe.bytesQueued).toBe(2);
    to.drain();
    expect(to.events).toEqual(["write:a", "write:b", "write:c"]);
    expect(accounted).toBe(3);
    expect(pipe.bytesQueued).toBe(0);
    pipe.stop();
  });

  test("a blocked destination's buffered bytes count against the bound and pause the sender", () => {
    const pipe = new ShapedPipe({});
    const from = fakeSocket();
    const to = fakeSocket();
    to.state.flowing = false;
    to.state.writableLength = MAX_QUEUED_BYTES;
    pipe.push(from.socket, to.socket, Buffer.from("a"), () => undefined);
    expect(from.paused).toBe(false);
    pipe.push(from.socket, to.socket, Buffer.from("b"), () => undefined);
    expect(pipe.bytesQueued).toBe(MAX_QUEUED_BYTES + 1);
    expect(pipe.peakQueuedBytes).toBe(MAX_QUEUED_BYTES + 1);
    expect(from.paused).toBe(true);
    to.drain();
    expect(from.paused).toBe(false);
    expect(to.events).toEqual(["write:a", "write:b"]);
    pipe.stop();
  });

  test("an end of stream waits behind the connection's queued bytes", async () => {
    let now = 0;
    const pipe = new ShapedPipe({ latencyMs: 10 }, () => now);
    const from = fakeSocket();
    const to = fakeSocket();
    pipe.push(from.socket, to.socket, Buffer.from("a"), () => undefined);
    pipe.push(from.socket, to.socket, Buffer.from("b"), () => undefined);
    pipe.end(to.socket);
    expect(to.events).toEqual([]);
    now = 20;
    for (let attempt = 0; attempt < 50 && to.events.length < 3; attempt += 1) await Bun.sleep(5);
    expect(to.events).toEqual(["write:a", "write:b", "end"]);
    pipe.stop();
  });

  test("discarding a destination drops its queue and counts the bytes", () => {
    const pipe = new ShapedPipe({ latencyMs: 1_000 });
    const from = fakeSocket();
    const to = fakeSocket();
    const other = fakeSocket();
    pipe.push(from.socket, to.socket, Buffer.from("abc"), () => undefined);
    pipe.push(from.socket, other.socket, Buffer.from("xy"), () => undefined);
    pipe.discard(to.socket);
    expect(pipe.droppedBytes).toBe(3);
    expect(pipe.bytesQueued).toBe(2);
    pipe.stop();
  });

  test("a shaped pipe paces at kbps / 8 bytes per millisecond", () => {
    let now = 0;
    // 64 kbit/s is 8 bytes per ms: 80 bytes take 10 ms.
    const pipe = new ShapedPipe({ kbps: 64 }, () => now);
    const to = fakeSocket();
    pipe.push(fakeSocket().socket, to.socket, Buffer.alloc(80), () => undefined);
    // Reshaping to the same rate pumps the queue at the fake clock's time.
    now = 9;
    pipe.reshape({ kbps: 64 });
    expect(to.written).toHaveLength(0);
    now = 10;
    pipe.reshape({ kbps: 64 });
    expect(to.written).toHaveLength(1);
    pipe.stop();
  });

  test("an unshaped pipe writes at once, in order", () => {
    const pipe = new ShapedPipe({});
    const to = fakeSocket();
    pipe.push(fakeSocket().socket, to.socket, Buffer.from("a"), () => undefined);
    pipe.push(fakeSocket().socket, to.socket, Buffer.from("b"), () => undefined);
    expect(Buffer.concat(to.written).toString()).toBe("ab");
  });
});

describe("a link that varies and loses packets", () => {
  /** A random source that plays `values`, then never loses anything. */
  const draws = (...values: number[]) => {
    let index = 0;
    return () => values[index++] ?? 0.99;
  };
  const lossy = { latencyMs: 150, jitterMs: 100, lossRate: 0.02 };

  test("the same seed draws the same link", () => {
    const [first, second, other] = [seededRandom(7), seededRandom(7), seededRandom(8)];
    const take = (random: () => number) => Array.from({ length: 5 }, random);
    const drawn = take(first);
    expect(take(second)).toEqual(drawn);
    expect(take(other)).not.toEqual(drawn);
    for (const value of drawn) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  /** A destination that notes when each chunk reached it, on a clock the test sets. */
  const clocked = (shape: LinkShape, random: () => number) => {
    const clock = { now: 0 };
    const arrived: Array<{ at: number; id: string }> = [];
    const pipe = new ShapedPipe(shape, () => clock.now, random);
    const socket = (name = "") =>
      Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        write: (chunk: Buffer) =>
          arrived.push({ at: clock.now, id: name + chunk.toString().trimEnd() }) > 0,
        end: () => arrived.push({ at: clock.now, id: `${name}end` }),
        pause: () => undefined,
        resume: () => undefined,
      }) as unknown as Socket;
    return {
      arrived,
      pipe,
      socket,
      send: (to: Socket, id: string, bytes = 1) =>
        pipe.push(to, to, Buffer.from(id.padEnd(bytes)), () => undefined),
      /** Moves the clock in steps of 1 ms; reshaping pumps the queue at each. */
      runTo(end: number) {
        for (; clock.now < end; clock.now += 1) pipe.reshape(shape);
        pipe.reshape(shape);
      },
    };
  };

  test("a lost packet costs a round trip when enough follows it, a timeout when not", () => {
    const lose = (bytes: number, shape: LinkShape, ...drawn: number[]) => {
      const { losses, lost, repeatedBytes } = drawLosses(bytes, shape, draws(...drawn));
      return { heldMs: heldBack(losses), lost, repeatedBytes };
    };
    expect(lose(10 * PACKET_BYTES, lossy, 0)).toEqual({
      heldMs: 300,
      lost: 1,
      repeatedBytes: PACKET_BYTES,
    });
    // A lone packet: only the timeout (300 + 4 x 100) shows it was lost, then twice that.
    expect(lose(200, lossy, 0)).toEqual({ heldMs: 700, lost: 1, repeatedBytes: 200 });
    expect(lose(200, lossy, 0, 0)).toEqual({ heldMs: 2_100, lost: 2, repeatedBytes: 400 });
    // The slowest of a chunk's packets decides, and the last one is only what is left.
    expect(lose(4 * PACKET_BYTES + 200, lossy, 0, 0.99, 0.99, 0.99, 0.99, 0)).toEqual({
      heldMs: 700,
      lost: 2,
      repeatedBytes: PACKET_BYTES + 200,
    });
    expect(lose(200, { lossRate: 0.02 }, 0)).toEqual({ heldMs: 200, lost: 1, repeatedBytes: 200 });
    expect(lose(200, { latencyMs: 150 }, 0)).toEqual({ heldMs: 0, lost: 0, repeatedBytes: 0 });
  });

  test("a lost packet takes the link's time again for its own bytes only", () => {
    // 400 kbit/s is 50 bytes per ms. A 200-byte packet, lost: 200 ms, then twice 4 ms.
    const short = clocked({ kbps: 400, lossRate: 0.5 }, draws(0));
    short.send(short.socket(), "short", 200);
    short.runTo(300);
    expect(short.arrived).toEqual([{ at: 208, id: "short" }]);
    expect(short.pipe.repeatedBytes).toBe(200);
    // The tail of a larger chunk: 1,600 bytes, of which the last 200 go twice.
    const tail = clocked({ kbps: 400, lossRate: 0.5 }, draws(0.99, 0));
    tail.send(tail.socket(), "tail", PACKET_BYTES + 200);
    tail.runTo(300);
    expect(tail.arrived).toEqual([{ at: 236, id: "tail" }]);
    expect(tail.pipe.repeatedBytes).toBe(200);
    short.pipe.stop();
    tail.pipe.stop();
  });

  test.each([
    // The third packet leaves at 7 ms: one round trip later the lost one is there.
    { followers: 3, sameConnection: true, expected: 37 },
    { followers: 2, sameConnection: true, expected: 210 },
    { followers: 3, sameConnection: false, expected: 210 },
  ])(
    "later chunks show a lost packet to its sender: %o",
    ({ followers, sameConnection, expected }) => {
      const link = clocked({ latencyMs: 10, lossRate: 0.5 }, draws(0));
      const held = link.socket();
      const other = sameConnection ? held : link.socket("other-");
      link.send(held, "lost", 200);
      for (let index = 0; index < followers; index += 1) {
        link.runTo(5 + index);
        link.send(other, String(index), 200);
      }
      link.runTo(250);
      expect(link.arrived.find(({ id }) => id === "lost")!.at).toBe(expected);
      if (sameConnection) {
        // In order, and released together with the chunk that held them back.
        const ids = ["lost", ...Array.from({ length: followers }, (_, index) => String(index))];
        expect(link.arrived).toEqual(ids.map((id) => ({ at: expected, id })));
      }
      link.pipe.stop();
    },
  );

  test("the relay reports what each direction lost, apart from what it delivered", async () => {
    const lossRate = 0.5;
    // Both directions lose the first packet of each exchange once and keep its repeat.
    const loses = (seed: number) => {
      const random = seededRandom(seed);
      return [true, false, true, false].every((lost) => random() < lossRate === lost);
    };
    let seed = 1;
    while (!loses(seed) || !loses(seed + 1)) seed += 1;
    const answer = response("a".repeat(500));
    link = await startCountingLink(await startRawGateway(() => answer), { lossRate }, seed);
    const client = await rawClient(link.url);
    const ask = "GET /src/main.tsx HTTP/1.1\r\nhost: x\r\n\r\n";
    await client.writeParts([ask]);
    await client.receivedAtLeast(answer.length);
    const before = link.snapshot();
    expect(before.lostPackets).toBe(2);
    expect(before.repeatedBytes).toEqual({ down: answer.length, up: ask.length });
    await client.writeParts([ask]);
    await client.receivedAtLeast(2 * answer.length);
    // The second exchange alone: the same bytes delivered as without loss, and as many again.
    expect(linkDelta(before, link.snapshot())).toMatchObject({
      lostPackets: 2,
      downBytes: answer.length,
      upBytes: ask.length,
      repeatedDown: answer.length,
      repeatedUp: ask.length,
    });
  });

  test("loss holds back its own connection, in order, and not the others", async () => {
    let now = 0;
    // Draws per chunk: loss first, then jitter only when the link has any.
    const pipe = new ShapedPipe({ latencyMs: 10, lossRate: 0.5 }, () => now, draws(0));
    const order: string[] = [];
    const socket = (name: string) =>
      Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        write: (chunk: Buffer) => order.push(`${name}:${chunk.toString()}`) > 0,
        end: () => order.push(`${name}:end`),
        pause: () => undefined,
        resume: () => undefined,
      }) as unknown as Socket;
    const [sender, held, free] = [socket("sender"), socket("held"), socket("free")];
    pipe.push(sender, held, Buffer.from("1"), () => undefined);
    pipe.push(sender, held, Buffer.from("2"), () => undefined);
    pipe.end(held);
    pipe.push(sender, free, Buffer.from("3"), () => undefined);
    expect(pipe.lostPackets).toBe(1);
    now = 10;
    pipe.reshape({ latencyMs: 10, lossRate: 0.5 });
    expect(order).toEqual(["free:3"]);
    now = 210;
    pipe.reshape({ latencyMs: 10, lossRate: 0.5 });
    expect(order).toEqual(["free:3", "held:1", "held:2", "held:end"]);
    pipe.stop();
  });

  test("each chunk's delay varies by the whole jitter, either way", () => {
    const link = clocked({ latencyMs: 50, jitterMs: 40 }, draws(0, 0.5, 1));
    for (const name of ["early", "middle", "late"]) link.send(link.socket(), name);
    link.runTo(100);
    expect(link.arrived).toEqual([
      { at: 10, id: "early" },
      { at: 50, id: "middle" },
      { at: 90, id: "late" },
    ]);
    link.pipe.stop();
  });

  test("a varying delay stays inside its bounds and never reorders a connection", () => {
    const link = clocked({ latencyMs: 50, jitterMs: 40 }, seededRandom(3));
    const to = link.socket();
    for (let id = 0; id < 20; id += 1) link.send(to, String(id));
    link.runTo(90);
    expect(link.arrived.map(({ id }) => id)).toEqual(
      Array.from({ length: 20 }, (_, id) => `${id}`),
    );
    expect(link.arrived[0]!.at).toBeGreaterThanOrEqual(10);
    expect(link.arrived.at(-1)!.at).toBeLessThanOrEqual(90);
    link.pipe.stop();
  });
});

describe("summaries", () => {
  test("percentiles use the nearest rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 0.95)).toBe(5);
  });

  test("numeric deltas ignore non-numbers and treat a missing prior as zero", () => {
    expect(
      numericDelta({ a: 1, b: "x" }, { a: 4, b: "y", c: 2 } as Record<string, unknown>),
    ).toEqual({ a: 3, c: 2 });
  });
});
