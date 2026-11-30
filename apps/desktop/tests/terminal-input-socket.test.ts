import { afterEach, describe, expect, test } from "bun:test";
import { PreviewWebSocketHandshakeError } from "@orkestrator/protocol/node/preview-websocket";
import {
  decodeTerminalBinaryFrame,
  TERMINAL_WEBSOCKET_CLOSE,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER,
  type TerminalWebSocketServerControlFrame,
} from "@orkestrator/protocol/terminal-websocket";

import { TERMINAL_INPUT_RESUME_COMMAND } from "@orkestrator/protocol/terminal-input-sequencer";
import { BackendHttpClient } from "../electron/backend-process";
import {
  splitUtf8,
  TerminalInputSocket,
  terminalInputSocketUrl,
  type TerminalInputConnectRequest,
  type TerminalInputConnection,
  type TerminalInputSocketOptions,
} from "../electron/terminal-input-socket";

class FakeConnection implements TerminalInputConnection {
  isOpen = true;
  readonly sent: Array<{ data: Buffer | string; binary: boolean }> = [];
  closedWith: number | null = null;
  readonly closed = Promise.withResolvers<void>();
  private messageListener: ((data: Buffer, isBinary: boolean) => void) | null = null;
  private closeListener: ((code: number, reason: string) => void) | null = null;

  send(data: Buffer | string, binary = typeof data !== "string"): boolean {
    if (!this.isOpen) return false;
    this.sent.push({ data, binary });
    return true;
  }
  close(code = 1000): void {
    this.finish(code);
  }
  terminate(): void {
    this.finish(1006);
  }
  on(event: "message" | "close", listener: (...args: never[]) => void): this {
    if (event === "message") this.messageListener = listener as typeof this.messageListener;
    else this.closeListener = listener as typeof this.closeListener;
    return this;
  }
  start(): this {
    return this;
  }

  /** The server sends a control frame. */
  receive(frame: TerminalWebSocketServerControlFrame): void {
    this.messageListener?.(Buffer.from(JSON.stringify(frame)), false);
  }
  receiveBinary(bytes: Uint8Array): void {
    this.messageListener?.(Buffer.from(bytes), true);
  }
  /** The server closes the socket. */
  finish(code: number): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closedWith = code;
    this.closeListener?.(code, "");
    this.closed.resolve();
  }
  controls(): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry) => !entry.binary)
      .map((entry) => JSON.parse(String(entry.data)) as Record<string, unknown>);
  }
  inputs() {
    return this.sent
      .filter((entry) => entry.binary)
      .map((entry) => {
        const frame = decodeTerminalBinaryFrame(entry.data as Buffer);
        return { ...frame, text: new TextDecoder().decode(frame.bytes) };
      });
  }
}

const sockets: TerminalInputSocket[] = [];
const originalFetch = globalThis.fetch;
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.dispose();
  globalThis.fetch = originalFetch;
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const write = (sessionId: string, data: string) => ({
  command: "terminal_write" as const,
  sessionId,
  data,
});
const outcome = (promise: Promise<unknown> | null) =>
  promise === null
    ? Promise.resolve("http")
    : promise.then(
        () => "ok",
        (error: Error) => `rejected: ${error.message}`,
      );

function harness(options: TerminalInputSocketOptions = {}) {
  const connections: FakeConnection[] = [];
  const requests: TerminalInputConnectRequest[] = [];
  const refusals: number[] = [];
  let clock = 1_000;
  let refuseWith: number | null = null;
  const socket = new TerminalInputSocket({
    heartbeatIntervalMs: 0,
    now: () => clock,
    connect: async (request) => {
      requests.push(request);
      if (refuseWith !== null) {
        throw new PreviewWebSocketHandshakeError(refuseWith, `HTTP ${refuseWith}`);
      }
      const connection = new FakeConnection();
      connections.push(connection);
      return connection;
    },
    onCredentialRefused: (generation) => refusals.push(generation),
    ...options,
  });
  sockets.push(socket);
  /** Opens the socket and a ready channel for `sessionId` on the latest connection. */
  const open = async (sessionId = "s", generation = 5, channelId = 3) => {
    socket.prepare(sessionId);
    await tick();
    const connection = connections.at(-1)!;
    connection.receive({ type: "ready", version: 1, socketId: "socket", features: ["ping"] });
    const subscribe = connection.controls().find((frame) => frame.type === "subscribe")!;
    connection.receive({
      type: "subscribed",
      requestId: subscribe.requestId as number,
      sessionId,
      channelId,
      baseGeneration: null,
      baseRevision: null,
      targetGeneration: generation,
      targetRevision: 0,
      recovery: "snapshot-required",
    });
    return connection;
  };
  return {
    socket,
    connections,
    requests,
    refusals,
    open,
    advance: (ms: number) => {
      clock += ms;
    },
    refuseUpgrades: (status: number | null) => {
      refuseWith = status;
    },
  };
}

describe("TerminalInputSocket", () => {
  test("builds the socket URL from a direct or relayed base, keeping the relay prefix", () => {
    expect(terminalInputSocketUrl("https://leaf.test")).toBe(
      "wss://leaf.test/__orkestrator/terminal",
    );
    expect(terminalInputSocketUrl("http://127.0.0.1:4100/")).toBe(
      "ws://127.0.0.1:4100/__orkestrator/terminal",
    );
    expect(terminalInputSocketUrl("https://mini.test/__orkestrator/nodes/bk_leaf")).toBe(
      "wss://mini.test/__orkestrator/nodes/bk_leaf/__orkestrator/terminal/workspace",
    );
  });

  test("splits input on character boundaries", () => {
    const bytes = new TextEncoder().encode("aé€😀b");
    const chunks = splitUtf8(bytes, 4);
    expect(chunks.map((chunk) => new TextDecoder("utf-8", { fatal: true }).decode(chunk))).toEqual([
      "aé",
      "€",
      "😀",
      "b",
    ]);
  });

  test("a direct leaf is authenticated in band and gets input-only channels", async () => {
    const { socket, requests, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    expect(requests[0]).toMatchObject({
      url: "wss://leaf.test/__orkestrator/terminal",
      protocol: TERMINAL_WEBSOCKET_SUBPROTOCOL,
      headers: [],
    });
    expect(connection.controls().slice(0, 2)).toEqual([
      { type: "authenticate", version: 1, token: "okg_grant" },
      { type: "subscribe", requestId: 1, sessionId: "s", output: false },
    ]);
  });

  test("a relayed leaf authenticates the upgrade by header and sends no token frame", async () => {
    const { socket, requests, open } = harness();
    socket.retarget({
      baseUrl: "https://mini.test/__orkestrator/nodes/bk_leaf",
      token: "command-token",
      relayGrant: "okg_grant",
      generation: 1,
    });
    const connection = await open();
    expect(requests[0]!.url).toBe(
      "wss://mini.test/__orkestrator/nodes/bk_leaf/__orkestrator/terminal/workspace",
    );
    expect(requests[0]!.headers).toEqual([
      ["authorization", "Bearer command-token"],
      [TERMINAL_WEBSOCKET_WORKSPACE_GRANT_HEADER, "okg_grant"],
    ]);
    expect(connection.controls().map((frame) => frame.type)).toEqual(["subscribe"]);
  });

  test("sends writes without waiting for results, in order, and settles them cumulatively", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open("s", 5, 3);
    const results = ["a", "b", "c"].map((key) => outcome(socket.send(write("s", key))));
    // All three are on the wire before any answer.
    expect(
      connection.inputs().map(({ text, channelId, generation }) => [text, channelId, generation]),
    ).toEqual([
      ["a", 3, 5],
      ["b", 3, 5],
      ["c", 3, 5],
    ]);
    const ids = connection.inputs().map((frame) => frame.revision);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    connection.receive({ type: "input-results", channelId: 3, throughOperationId: ids[1]! });
    await tick();
    expect(socket.getStats().pendingOperations).toBe(1);
    connection.receive({ type: "input-results", channelId: 3, throughOperationId: ids[2]! });
    expect(await Promise.all(results)).toEqual(["ok", "ok", "ok"]);
    expect(socket.getStats()).toMatchObject({ pendingOperations: 0, pendingOperationBytes: 0 });
  });

  test("declines writes (HTTP carries them) until the channel is ready", async () => {
    const { socket, connections } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    expect(socket.send(write("s", "a"))).toBeNull();
    await tick();
    const connection = connections[0]!;
    expect(socket.send(write("s", "b"))).toBeNull();
    connection.receive({ type: "ready", version: 1, socketId: "x" });
    // The terminal that typed is subscribed as soon as the socket is ready.
    expect(connection.controls().at(-1)).toMatchObject({ type: "subscribe", sessionId: "s" });
    expect(socket.send(write("s", "c"))).toBeNull();
    expect(connection.inputs()).toEqual([]);
  });

  test("an older server's output is discarded", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    connection.receiveBinary(new Uint8Array(32));
    expect(socket.getStats().discardedOutputFrames).toBe(1);
    expect(connection.isOpen).toBe(true);
  });

  test("uses HTTP for a frame-leading BOM on an older leaf", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    expect(socket.send(write("s", "\uFEFFtext"))).toBeNull();
    expect(connection.inputs()).toEqual([]);
  });

  test("a refused input is rejected on its own", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const first = outcome(socket.send(write("s", "a")));
    const second = outcome(socket.send(write("s", "b")));
    const [a, b] = connection.inputs().map((frame) => frame.revision);
    connection.receive({
      type: "operation-result",
      channelId: 3,
      operationId: a!,
      operation: "input",
      ok: false,
      message: "Terminal session is not running",
    });
    connection.receive({ type: "input-results", channelId: 3, throughOperationId: b! });
    expect(await Promise.all([first, second])).toEqual([
      "rejected: Terminal input was refused: Terminal session is not running",
      "ok",
    ]);
  });

  test("an upgrade the route refuses falls back to HTTP until the retry interval or a retarget", async () => {
    const { socket, requests, refuseUpgrades, advance } = harness({ fallbackRetryMs: 60_000 });
    refuseUpgrades(426);
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    expect(socket.send(write("s", "a"))).toBeNull();
    await tick();
    expect(socket.getStats().fallbackActive).toBe(true);
    expect(socket.send(write("s", "b"))).toBeNull();
    await tick();
    expect(requests).toHaveLength(1);
    advance(60_000);
    socket.send(write("s", "c"));
    await tick();
    expect(requests).toHaveLength(2);
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_next", generation: 2 });
    socket.send(write("s", "d"));
    await tick();
    expect(requests).toHaveLength(3);
  });

  test("a revoked credential fails queued input, closes the socket and asks for a new grant", async () => {
    const { socket, open, refusals, requests } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_old", generation: 4 });
    const connection = await open();
    const pending = ["a", "b"].map((key) => outcome(socket.send(write("s", key))));
    connection.receive({
      type: "error",
      code: "authentication-required",
      message: "Authentication expired",
      fatal: true,
    });
    connection.finish(TERMINAL_WEBSOCKET_CLOSE.authenticationRequired);
    expect(await Promise.all(pending)).toEqual([
      "rejected: The terminal socket closed before the input was acknowledged",
      "rejected: The terminal socket closed before the input was acknowledged",
    ]);
    expect(refusals).toEqual([4]);
    expect(socket.getStats()).toMatchObject({ sockets: 0, pendingOperations: 0 });

    // The reopened grant gets a new socket straight away.
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_new", generation: 5 });
    const next = await open();
    expect(requests).toHaveLength(2);
    expect(next.controls()[0]).toEqual({ type: "authenticate", version: 1, token: "okg_new" });
    const typed = outcome(socket.send(write("s", "c")));
    next.receive({
      type: "input-results",
      channelId: 3,
      throughOperationId: next.inputs()[0]!.revision,
    });
    expect(await typed).toBe("ok");
  });

  test("a renewed grant keeps the same socket", async () => {
    const { socket, open, requests } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const before = outcome(socket.send(write("s", "a")));
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 2 });
    const after = outcome(socket.send(write("s", "b")));
    connection.receive({
      type: "input-results",
      channelId: 3,
      throughOperationId: connection.inputs()[1]!.revision,
    });
    expect(await Promise.all([before, after])).toEqual(["ok", "ok"]);
    expect(requests).toHaveLength(1);
    expect(connection.inputs().map((frame) => frame.text)).toEqual(["a", "b"]);
  });

  test("a new credential retires the old socket only after its input is answered", async () => {
    const { socket, open, connections } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_old", generation: 1 });
    const old = await open();
    const first = outcome(socket.send(write("s", "a")));
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_new", generation: 2 });
    // The old socket's input for this terminal must land first: HTTP waits for it.
    expect(socket.send(write("s", "b"))).toBeNull();
    expect(old.isOpen).toBe(true);
    await tick();
    expect(connections).toHaveLength(2);
    old.receive({
      type: "input-results",
      channelId: 3,
      throughOperationId: old.inputs()[0]!.revision,
    });
    expect(await first).toBe("ok");
    expect(old.closedWith).toBe(TERMINAL_WEBSOCKET_CLOSE.normal);
  });

  test("an unanswered write closes the socket and fails what it held", async () => {
    const { socket, open } = harness({ operationTimeoutMs: 20 });
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const typed = outcome(socket.send(write("s", "a")));
    expect(await typed).toBe(
      "rejected: The terminal socket closed before the input was acknowledged",
    );
    expect(connection.isOpen).toBe(false);
  });

  test("a closed terminal's channel is released once its input is answered", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const typed = outcome(socket.send(write("s", "a")));
    socket.forget("s");
    expect(connection.controls().some((frame) => frame.type === "unsubscribe")).toBe(false);
    connection.receive({
      type: "input-results",
      channelId: 3,
      throughOperationId: connection.inputs()[0]!.revision,
    });
    expect(await typed).toBe("ok");
    expect(connection.controls().at(-1)).toEqual({ type: "unsubscribe", channelId: 3 });
    expect(socket.getStats().channels).toBe(0);
    expect(socket.send(write("s", "late"))).toBeNull();
    expect(connection.controls().filter((frame) => frame.type === "subscribe")).toHaveLength(1);
    connection.finish(1006);
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_new", generation: 2 });
    const replacement = await open("other");
    expect(replacement.controls().filter((frame) => frame.type === "subscribe")).toMatchObject([
      { sessionId: "other" },
    ]);
  });

  test("eviction releases ready and denied channels and keeps room for new terminals", async () => {
    const { socket, open } = harness({ maxWantedSessions: 1 });
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open("first");
    socket.prepare("second");
    expect(connection.controls().slice(-2)).toMatchObject([
      { type: "unsubscribe", channelId: 3 },
      { type: "subscribe", sessionId: "second" },
    ]);
    connection.receive({
      type: "error",
      code: "subscription-denied",
      message: "Terminal unavailable",
      requestId: connection.controls().at(-1)!.requestId as number,
    });
    socket.prepare("third");
    expect(connection.controls().at(-1)).toMatchObject({ type: "subscribe", sessionId: "third" });
    expect(socket.getStats().channels).toBe(1);
  });

  for (const silent of ["ready", "subscribed"] as const) {
    test(`a peer that omits ${silent} is replaced on later input`, async () => {
      const { socket, connections, open, advance } = harness({ connectTimeoutMs: 25 });
      socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
      socket.prepare("s");
      await tick();
      const connection = connections[0]!;
      if (silent === "subscribed") {
        connection.receive({ type: "ready", version: 1, socketId: "silent", features: ["ping"] });
        connection.receive({ type: "pong", nonce: 1 });
      }
      expect(socket.send(write("s", "fallback"))).toBeNull();
      await connection.closed.promise;
      advance(500);
      expect(await open()).not.toBe(connection);
      expect(socket.getStats().readyChannels).toBe(1);
    });
  }

  test("a denied subscription is asked for again after its delay, or at once on restart", async () => {
    const { socket, connections, advance } = harness({ subscribeRetryDelayMs: 1_000 });
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    socket.prepare("s");
    await tick();
    const connection = connections[0]!;
    connection.receive({ type: "ready", version: 1, socketId: "x" });
    const subscribes = () => connection.controls().filter((frame) => frame.type === "subscribe");
    connection.receive({
      type: "error",
      code: "subscription-denied",
      message: "Terminal session is unavailable",
      requestId: subscribes()[0]!.requestId as number,
    });
    expect(socket.send(write("s", "a"))).toBeNull();
    socket.prepare("s");
    expect(subscribes()).toHaveLength(1);
    advance(1_000);
    expect(socket.send(write("s", "b"))).toBeNull();
    expect(subscribes()).toHaveLength(2);
    connection.receive({
      type: "error",
      code: "subscription-denied",
      message: "Terminal session is unavailable",
      requestId: subscribes()[1]!.requestId as number,
    });
    socket.prepare("s", { restarted: true });
    expect(subscribes()).toHaveLength(3);
  });

  test("a silent socket is pinged and replaced after two missed pings", async () => {
    let clock = 0;
    const { socket, open } = harness({ heartbeatIntervalMs: 15, now: () => clock });
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const typed = outcome(socket.send(write("s", "a")));
    for (let interval = 0; interval < 3 && connection.isOpen; interval += 1) {
      clock += 15;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(connection.controls().filter((frame) => frame.type === "ping")).toHaveLength(2);
    expect(connection.isOpen).toBe(false);
    expect(await typed).toBe(
      "rejected: The terminal socket closed before the input was acknowledged",
    );
  });

  test("dispose fails pending input, closes sockets and declines everything after", async () => {
    const { socket, open } = harness();
    socket.retarget({ baseUrl: "https://leaf.test", token: "okg_grant", generation: 1 });
    const connection = await open();
    const typed = outcome(socket.send(write("s", "a")));
    socket.dispose();
    expect(await typed).toBe(
      "rejected: The terminal socket closed before the input was acknowledged",
    );
    expect(connection.isOpen).toBe(false);
    expect(socket.active()).toBe(false);
    expect(socket.send(write("s", "b"))).toBeNull();
    expect(socket.getStats()).toMatchObject({ sockets: 0, pendingOperations: 0 });
  });

  test("through the workspace client: a revocation refuses queued input once and fences it", async () => {
    const httpWrites: string[] = [];
    globalThis.fetch = Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { command: string; args: { data?: string } };
        if (body.command === "terminal_write") httpWrites.push(String(body.args.data));
        return Response.json({ result: { delivered: true } });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;
    const connections: FakeConnection[] = [];
    let refusals = 0;
    const client = new BackendHttpClient("https://leaf.test", "okg_old", {
      onCredentialRefused: () => {
        refusals += 1;
      },
      terminalWebSocket: {
        heartbeatIntervalMs: 0,
        connect: async () => {
          const connection = new FakeConnection();
          connections.push(connection);
          return connection;
        },
      },
    });
    try {
      await client.invoke("get_terminal_output_snapshot", { sessionId: "s" });
      const connection = connections[0]!;
      connection.receive({ type: "ready", version: 1, socketId: "x" });
      const subscribe = connection.controls().find((frame) => frame.type === "subscribe")!;
      connection.receive({
        type: "subscribed",
        requestId: subscribe.requestId as number,
        sessionId: "s",
        channelId: 1,
        baseGeneration: null,
        baseRevision: null,
        targetGeneration: 1,
        targetRevision: 0,
        recovery: "snapshot-required",
      });
      const queued = ["a", "b"].map((data) =>
        outcome(client.invoke("terminal_write", { sessionId: "s", data })),
      );
      await tick();
      expect(connection.inputs().map((frame) => frame.text)).toEqual(["a", "b"]);
      connection.finish(TERMINAL_WEBSOCKET_CLOSE.authenticationRequired);
      const lost = "rejected: The terminal socket closed before the input was acknowledged";
      expect(await Promise.all(queued)).toEqual([lost, lost]);
      expect(refusals).toBe(1);
      // Nothing typed after an ambiguous loss is sent, on any transport.
      expect(await outcome(client.invoke("terminal_write", { sessionId: "s", data: "c" }))).toBe(
        lost,
      );
      expect(httpWrites).toEqual([]);

      client.retarget("https://leaf.test", "okg_new", { preserveCursor: true });
      await client.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" });
      // The new socket is still opening: HTTP carries this one, once.
      expect(await outcome(client.invoke("terminal_write", { sessionId: "s", data: "d" }))).toBe(
        "ok",
      );
      expect(httpWrites).toEqual(["d"]);
      expect(connections).toHaveLength(2);
    } finally {
      client.stopListening();
    }
  });
});
