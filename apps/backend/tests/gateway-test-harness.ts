/**
 * Shared fixture harness for the `gateway-*.test.ts` suites,
 * split out of `gateway.test.ts` on 2026-08-16.
 *
 * All 6 suites in the group need this same preamble. Duplicating it per file
 * left 6 copies to keep in sync, which is what CLAUDE.md > "Bun
 * `mock.module()` Rules" warns against, so it lives here and the suites import
 * what they use.
 *
 * Importing this module also registers the group's shared hooks, so it must be
 * imported before anything that depends on them. It is named `.ts`, not
 * `.test.ts`, so the runner does not collect it as a suite.
 *
 * This assumes `bun test --parallel` (which implies `--isolate`), the mode
 * the testing guide mandates: each test file gets a fresh module registry, so this
 * module is evaluated once per file exactly as the duplicated preambles were.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";

import os from "node:os";

import path from "node:path";

import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from "node:zlib";

import { afterEach, expect, mock } from "bun:test";

import { WebSocket } from "ws";

import {
  encodeTerminalBinaryFrame,
  parseTerminalWebSocketServerControlFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  type TerminalWebSocketServerControlFrame,
} from "@orkestrator/protocol/terminal-websocket";

import { type EventClientWriter, OrkestratorGateway } from "../src/gateway";
import { registryCommandAccess } from "../src/core/nodes/workspace-grant-test-support.js";

export const tempDirs: string[] = [];

export const gateways: OrkestratorGateway[] = [];

export const auxiliaryServers: Server[] = [];

export async function requestUrl(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {},
): Promise<{
  status: number;
  body: string;
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
  json: () => unknown;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        response.on("aborted", () => reject(new Error("Response aborted")));
        response.on("error", reject);
        response.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          const body = rawBody.toString("utf8");
          resolve({
            status: response.statusCode ?? 0,
            body,
            rawBody,
            headers: response.headers,
            json: () => JSON.parse(body) as unknown,
          });
        });
      },
    );
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

export function decodeResponseBody(response: {
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  body: string;
}): string {
  const encoding = response.headers["content-encoding"];
  if (encoding === "br") return brotliDecompressSync(response.rawBody).toString("utf8");
  if (encoding === "gzip") return gunzipSync(response.rawBody).toString("utf8");
  return response.body;
}

export type GatewayMetricsSnapshot = {
  routes: Record<
    string,
    {
      requests: number;
      requestBytes: number;
      responseBytes: number;
      statusCodes: Record<string, number>;
      encodings: Record<string, number>;
    }
  >;
  commands: Record<
    string,
    {
      count: number;
      requestBytes: number;
      responseBytes: number;
      failures: number;
    }
  >;
  events: Record<
    string,
    {
      frames: number;
      serializedBytes: number;
      wireBytes: number;
      droppedFrames: number;
      droppedClients: number;
    }
  >;
  base64FileReads: Record<
    string,
    { count: number; maxBytes: number; buckets: Record<string, number> }
  >;
  stream: {
    open: number;
    connecting: number;
    opened: number;
    closed: number;
    dropped: number;
    stalled: number;
    softDesyncs: number;
    keepalives: number;
    sourceBytes: number;
    encodedBodyBytes: number;
  };
  compression: {
    configuredMode: string;
    streamingActive: number;
    streamingPeakActive: number;
    streamingStarted: number;
    streamingDeclined: number;
    streamingByKind: Record<string, { started: number; declined: number }>;
    streamingFailures: number;
    streamingSourceBytes: number;
    streamingEncodedBytes: number;
  };
  /** Batched invokes (network-bytes 2037). */
  invokeBatches: { requests: number; entries: number; single: number };
  terminalWebSocket: {
    open: number;
    opened: number;
    closed: number;
    rejected: number;
    channelsOpen: number;
    channelsOpened: number;
    channelsClosed: number;
    receivedFrames: number;
    receivedPayloadBytes: number;
    sentFrames: number;
    sentPayloadBytes: number;
    outputFrames: number;
    outputPayloadBytes: number;
    acknowledgementFrames: number;
    acknowledgementPayloadBytes: number;
    desyncs: number;
    peakQueuedBytes: number;
    framedReceivedBytes: number;
    framedSentBytes: number;
    compressedOpen: number;
    compressedOpened: number;
    compressionDeclined: number;
  };
  recentRouteSamples: Array<{
    route: string;
    method: string;
    httpVersion: string;
    statusCode: number;
    requestBytes: number;
    responseBytes: number;
    contentEncoding: string | null;
    cacheControl: string | null;
    contentType: string | null;
    acceptEncoding: string | null;
  }>;
  recentClientBootReports: Array<{
    platform: string;
    navigationType: string;
    httpVersion: string | null;
    nextHopProtocol: string | null;
    resourceCount: number | null;
    loadEventMs: number | null;
  }>;
};

export async function readGatewayMetrics(info: {
  url: string;
  token: string;
}): Promise<GatewayMetricsSnapshot> {
  const response = await requestUrl(`${info.url}__orkestrator/metrics`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  expect(response.status).toBe(200);
  return response.json() as GatewayMetricsSnapshot;
}

export async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function createRendererRoot(
  dataDir: string,
  index = '<div id="root"></div>',
): Promise<string> {
  const rendererRoot = path.join(dataDir, "dist");
  await mkdir(rendererRoot);
  await writeFile(path.join(rendererRoot, "index.html"), index);
  return rendererRoot;
}

export async function writeRendererAsset(
  rendererRoot: string,
  relativePath: string,
  contents: string | Buffer,
): Promise<string> {
  const filePath = path.join(rendererRoot, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
  return filePath;
}

export async function writeCompressedSibling(
  filePath: string,
  encoding: "br" | "gzip",
  body: string,
): Promise<string> {
  const buffer = Buffer.from(body, "utf8");
  const siblingPath = `${filePath}.${encoding === "br" ? "br" : "gz"}`;
  await writeFile(siblingPath, encoding === "br" ? brotliCompressSync(buffer) : gzipSync(buffer));
  return siblingPath;
}

export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function occupyContiguousPorts(
  count: number,
): Promise<{ start: number; servers: Server[] }> {
  for (let start = 42_000; start <= 62_000 - count; start += count) {
    const servers: Server[] = [];
    try {
      for (let offset = 0; offset < count; offset += 1) {
        const server = createServer((_request, response) => response.end("occupied"));
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(start + offset, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        servers.push(server);
      }
      return { start, servers };
    } catch {
      await Promise.all(servers.map(closeServer));
    }
  }
  throw new Error(`Unable to reserve ${count} contiguous test ports`);
}

export async function startGateway(
  options: Partial<ConstructorParameters<typeof OrkestratorGateway>[0]> = {},
) {
  const dataDir = options.dataDir ?? (await createTempDir("ork-gateway-"));
  const rendererRoot = options.rendererRoot ?? (await createRendererRoot(dataDir));
  const gateway = new OrkestratorGateway({
    // The real registry's `access`, so a grant or the relay admits what
    // production admits (plan item 7012).
    backend: { invoke: mock(async () => null), commandAccess: registryCommandAccess },
    dataDir,
    rendererRoot,
    bindAddress: "127.0.0.1",
    port: 0,
    env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456" },
    allowNonTailscaleBind: true,
    ...options,
  });
  gateways.push(gateway);
  const info = await gateway.start();
  if (!info) throw new Error("Gateway did not start");
  return { gateway, info, dataDir, rendererRoot };
}

/**
 * A hang watchdog, not an assertion: every caller waits for a condition the
 * code under test will make true, and none asserts that it stays false. The
 * deadline therefore must not be what a slow host can reach (a gateway booted
 * beside a hundred other workers took more than the old 2 s to proxy its first
 * request); it only turns a condition that never arrives into a named failure
 * before the test's own budget (`tests/default-test-timeout.ts`) expires.
 */
const WAIT_UNTIL_HANG_WATCHDOG_MS = 30_000;

export async function waitUntil(
  predicate: () => boolean,
  message: string,
  timeoutMs = WAIT_UNTIL_HANG_WATCHDOG_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function eventClients(gateway: OrkestratorGateway): Map<ServerResponse, unknown> {
  return (gateway as unknown as { clients: Map<ServerResponse, unknown> }).clients;
}

/** What every registered client offers, whether a writer or a raw response. */
type EventStreamResponse = Pick<EventClientWriter, "writableLength" | "destroy"> & {
  write(chunk: string): boolean;
};

export type GatewayEventStream = {
  /** Everything this browser-side client has received so far. */
  received: () => string;
  /** The gateway-side response the real request path registered. */
  response: EventStreamResponse;
  /** True once the gateway hung up on this client. */
  aborted: () => boolean;
  close: () => void;
};

/** Opens a real `/__orkestrator/events` stream and pairs it with its server response. */
export async function openEventStream(
  gateway: OrkestratorGateway,
  info: { url: string; token: string },
  search = "",
  headers: Record<string, string> = {},
): Promise<GatewayEventStream> {
  const parsed = new URL(`${info.url}__orkestrator/events${search}`);
  const known = new Set(eventClients(gateway).keys());
  let received = "";
  let aborted = false;
  const request = httpRequest(
    {
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      headers: { authorization: `Bearer ${info.token}`, ...headers },
    },
    (response) => {
      response.on("data", (chunk) => {
        received += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      });
      response.on("aborted", () => {
        aborted = true;
      });
    },
  );
  request.on("error", () => {
    aborted = true;
  });
  request.end();
  await waitUntil(() => received.includes(": connected"), "Event stream never connected");

  const response = [...eventClients(gateway).keys()].find((client) => !known.has(client));
  if (!response) throw new Error("Gateway did not register the event-stream client");
  return {
    received: () => received,
    response,
    aborted: () => aborted,
    close: () => request.destroy(),
  };
}

export function eventFrames(body: string, event: string): string[] {
  return body
    .split(/\r?\n\r?\n/)
    .filter((block) => block.includes(`"event":"${event}"`))
    .map((block) => `${block}\n\n`);
}

export function frameId(frame: string): string | null {
  return /^id: (.+)$/m.exec(frame)?.[1] ?? null;
}

export async function openCompressedEventStream(
  gateway: OrkestratorGateway,
  info: { url: string; token: string },
  search = "",
): Promise<GatewayEventStream & { headers: () => IncomingHttpHeaders }> {
  const parsed = new URL(`${info.url}__orkestrator/events${search}`);
  const known = new Set(eventClients(gateway).keys());
  const chunks: Buffer[] = [];
  let responseHeaders: IncomingHttpHeaders = {};
  let aborted = false;
  const request = httpRequest(
    {
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        authorization: `Bearer ${info.token}`,
        "accept-encoding": "gzip",
      },
    },
    (response) => {
      responseHeaders = response.headers;
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("aborted", () => {
        aborted = true;
      });
    },
  );
  request.on("error", () => {
    aborted = true;
  });
  request.end();

  const received = () => {
    const compressed = Buffer.concat(chunks);
    if (compressed.byteLength === 0) return "";
    try {
      return gunzipSync(compressed, {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
      }).toString("utf8");
    } catch {
      return "";
    }
  };
  await waitUntil(
    () => received().includes(": connected"),
    "Compressed event stream never connected",
  );
  const writer = [...eventClients(gateway).keys()].find((client) => !known.has(client));
  if (!writer) throw new Error("Gateway did not register the compressed event-stream client");
  return {
    received,
    response: writer,
    headers: () => responseHeaders,
    aborted: () => aborted,
    close: () => request.destroy(),
  };
}

/**
 * Pins the buffered byte count the gateway sees for a live response.
 *
 * Every backpressure limit is expressed in terms of `writableLength`, and a
 * loopback socket drains far faster than a test can observe, so a genuinely
 * parked client is not reproducible here. Pinning the value puts a real
 * response into the state the limits exist for.
 */
export function pinBufferedBytes(
  response: ServerResponse | EventStreamResponse,
  bytes: number,
): void {
  Object.defineProperty(response, "writableLength", { value: bytes, configurable: true });
}

export function releaseBufferedBytes(response: ServerResponse | EventStreamResponse): void {
  Reflect.deleteProperty(response, "writableLength");
}

afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.stop().catch(() => undefined)));
  await Promise.all(
    auxiliaryServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export type WebSocketInbox = {
  next(): Promise<{ data: Buffer; binary: boolean }>;
};

export function websocketInbox(socket: WebSocket): WebSocketInbox {
  const queued: Array<{ data: Buffer; binary: boolean }> = [];
  const waiting: Array<(message: { data: Buffer; binary: boolean }) => void> = [];
  socket.on("message", (data, binary) => {
    const message = {
      data: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
      binary,
    };
    const resolve = waiting.shift();
    if (resolve) resolve(message);
    else queued.push(message);
  });
  return {
    next: () => {
      const message = queued.shift();
      return message ? Promise.resolve(message) : new Promise((resolve) => waiting.push(resolve));
    },
  };
}

export async function openTerminalSocket(
  info: { url: string; token: string },
  options: {
    authenticate?: boolean;
    headers?: Record<string, string>;
    /** What the client offers; v1 alone, as an older renderer does, by default. */
    protocols?: string | string[];
  } = {},
): Promise<{ socket: WebSocket; inbox: WebSocketInbox }> {
  const socket = new WebSocket(
    `${info.url.replace(/^http/, "ws")}__orkestrator/terminal`,
    options.protocols ?? TERMINAL_WEBSOCKET_SUBPROTOCOL,
    options.headers ? { headers: options.headers } : undefined,
  );
  const inbox = websocketInbox(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  if (options.authenticate !== false) {
    socket.send(JSON.stringify({ type: "authenticate", version: 1, token: info.token }));
    expect(await nextTerminalControl(inbox, "ready")).toMatchObject({ type: "ready", version: 1 });
  }
  return { socket, inbox };
}

export async function nextTerminalControl(
  inbox: WebSocketInbox,
  type: TerminalWebSocketServerControlFrame["type"],
): Promise<TerminalWebSocketServerControlFrame> {
  while (true) {
    const message = await inbox.next();
    if (message.binary) continue;
    const frame = parseTerminalWebSocketServerControlFrame(message.data.toString("utf8"));
    if (frame.type === type) return frame;
  }
}

export const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function settleTurns(turns = 10) {
  for (let turn = 0; turn < turns; turn += 1) await nextTurn();
}

export function terminalServerSocket(gateway: OrkestratorGateway): WebSocket {
  const terminal = (
    gateway as unknown as { terminalWebSocket: { sockets: Set<{ ws: WebSocket }> } }
  ).terminalWebSocket;
  const state = [...terminal.sockets][0];
  if (!state) throw new Error("Expected terminal WebSocket state");
  return state.ws;
}

/**
 * Stands in for a peer that has stopped reading: every send stays in
 * `bufferedAmount` with its callback unfired until the test releases it, in the
 * order a socket would have. Measured against the real thing under Bun's `ws`
 * by the `terminal-flood` workload in `scripts/gateway-frame-costs.ts`.
 */
export function stallSocket(ws: WebSocket) {
  type Send = (
    data: string | Uint8Array,
    options: { binary: boolean },
    callback: (error?: Error) => void,
  ) => void;
  const realSend = ws.send.bind(ws) as unknown as Send;
  const held: Array<{ data: string | Uint8Array; release: () => void; fail: () => void }> = [];
  let buffered = 0;
  let peakBuffered = 0;
  let sends = 0;
  Object.defineProperty(ws, "bufferedAmount", {
    configurable: true,
    get: () => buffered,
  });
  (ws as unknown as { send: Send }).send = (data, options, callback) => {
    const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    sends += 1;
    buffered += bytes;
    peakBuffered = Math.max(peakBuffered, buffered);
    held.push({
      data,
      fail: () => {
        buffered -= bytes;
        callback(new Error("send failed"));
      },
      release: () => {
        buffered -= bytes;
        realSend(data, options, callback);
      },
    });
  };
  return {
    held,
    buffered: () => buffered,
    peakBuffered: () => peakBuffered,
    sends: () => sends,
    /** Lets the peer read everything held so far. New sends keep stalling. */
    releaseHeld: () => {
      for (const send of held.splice(0)) send.release();
    },
    /** Lets the peer read until the gateway has nothing left to send. */
    drain: async () => {
      for (let idleTurns = 0; idleTurns < 5;) {
        if (held.length === 0) {
          idleTurns += 1;
        } else {
          idleTurns = 0;
          for (const send of held.splice(0)) send.release();
        }
        await settleTurns(2);
      }
    },
  };
}

export const HELD_INPUT = new TextEncoder().encode("held");

/**
 * How long a scenario child may live, its startup included. Shorter than the
 * default test budget (`tests/default-test-timeout.ts`), so a child that hangs
 * is killed and reaped before its test gives up on it.
 */
const SCENARIO_LIFETIME_MS = 55_000;

/**
 * Runs a scenario script in its own Bun process and collects its output. A
 * script's own timer only covers what runs after its imports; this bounds the
 * whole child, and rejects once a child that overran it has been killed.
 */
export async function runScenarioScript(
  scriptPath: string,
  lifetimeMs = SCENARIO_LIFETIME_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, scriptPath], { stdout: "pipe", stderr: "pipe" });
  let overran = false;
  const watchdog = setTimeout(() => {
    overran = true;
    child.kill("SIGKILL");
  }, lifetimeMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (overran) {
      throw new Error(
        `Scenario did not exit within ${lifetimeMs} ms and was killed (${child.signalCode}): ${stdout}${stderr}`,
      );
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(watchdog);
  }
}

/** The first terminal operation blocks, so later ones wait on the session's ordering tail. */
export function blockingTerminalBackend() {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const operations: string[] = [];
  const backend = {
    invoke: mock(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_terminal_session") return { id: args.sessionId, running: true };
      if (command === "get_terminal_output_snapshot") {
        return { output: "", generation: 1, revision: 0 };
      }
      if (command === "terminal_write" || command === "terminal_resize") {
        operations.push(command);
        if (operations.length === 1) await blocked;
      }
      return undefined;
    }),
  };
  return { backend, operations, release };
}

/** Sends input, input and a resize; the first input is in the backend when this returns. */
export async function queueBehindBlockedWrite(
  terminal: Awaited<ReturnType<typeof openTerminalSocket>>,
  operations: string[],
  gauges: { pendingOperationCount: number },
) {
  terminal.socket.send(JSON.stringify({ type: "subscribe", requestId: 1, sessionId: "queued" }));
  const subscribed = await nextTerminalControl(terminal.inbox, "subscribed");
  if (subscribed.type !== "subscribed") throw new Error("Expected subscribed frame");
  for (const revision of [1, 2]) {
    terminal.socket.send(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.input,
        channelId: subscribed.channelId,
        generation: 1,
        revision,
        bytes: HELD_INPUT,
      }),
    );
  }
  terminal.socket.send(
    JSON.stringify({
      type: "resize",
      channelId: subscribed.channelId,
      operationId: 3,
      cols: 80,
      rows: 24,
    }),
  );
  await waitUntil(
    () => operations.length === 1 && gauges.pendingOperationCount === 3,
    "Terminal operations never queued behind the blocked write",
  );
  return { channelId: subscribed.channelId };
}
