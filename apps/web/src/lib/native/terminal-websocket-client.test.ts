import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  decodeTerminalBinaryFrame,
  encodeTerminalBinaryFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
} from "@orkestrator/protocol/terminal-websocket";
import {
  DEFAULT_TERMINAL_ACKNOWLEDGEMENT_DELAY_MS,
  TerminalWebSocketClient,
  terminalWebSocketUrl,
  type TerminalSocketPayload,
  type TerminalWebSocketClientOptions,
} from "./terminal-websocket-client";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: Array<string | ArrayBufferLike | Blob | ArrayBufferView> = [];
  closes: Array<{ code: number; reason: string }> = [];
  throwOnSend = false;

  constructor(
    readonly url: string,
    readonly protocols: string | string[],
  ) {}

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  receive(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.throwOnSend) throw new Error("mock send failure");
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.closes.push({ code, reason });
    this.onclose?.(new CloseEvent("close", { code, reason }));
  }
}

type Harness = {
  client: TerminalWebSocketClient;
  sockets: MockWebSocket[];
  fallback: ReturnType<typeof mock>;
  socketReady: ReturnType<typeof mock>;
  channelReady: ReturnType<typeof mock>;
  channelUnavailable: ReturnType<typeof mock>;
};

const clients: TerminalWebSocketClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

function createHarness(overrides: Partial<TerminalWebSocketClientOptions> = {}): Harness {
  const sockets: MockWebSocket[] = [];
  const fallback = mock(() => undefined);
  const socketReady = mock(() => undefined);
  const channelReady = mock((_sessionId: string) => undefined);
  const channelUnavailable = mock((_sessionId: string) => undefined);
  const client = new TerminalWebSocketClient({
    url: "ws://gateway.test/__orkestrator/terminal",
    reconnectDelayMs: 0,
    maxReconnectDelayMs: 0,
    subscriptionRetryDelayMs: 0,
    acknowledgementDelayMs: 0,
    // Every ready socket answers pings; the heartbeat has its own suite.
    heartbeatIntervalMs: 0,
    createSocket: (url, protocols) => {
      const socket = new MockWebSocket(url, protocols);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    onFallbackRequired: fallback,
    onSocketReady: socketReady,
    onChannelReady: channelReady,
    onChannelUnavailable: channelUnavailable,
    ...overrides,
  });
  clients.push(client);
  return { client, sockets, fallback, socketReady, channelReady, channelUnavailable };
}

function sentControls(socket: MockWebSocket): Array<Record<string, unknown>> {
  return socket.sent
    .filter((value): value is string => typeof value === "string")
    .map((value) => JSON.parse(value) as Record<string, unknown>);
}

function sentBinaries(socket: MockWebSocket): ReturnType<typeof decodeTerminalBinaryFrame>[] {
  return socket.sent
    .filter((value) => typeof value !== "string")
    .map((value) => decodeTerminalBinaryFrame(value as Uint8Array));
}

function openAndReady(socket: MockWebSocket, socketId = "socket-one"): void {
  socket.open();
  socket.receive(JSON.stringify({ type: "ready", version: 1, socketId }));
}

function subscribeFrame(socket: MockWebSocket, sessionId: string): Record<string, unknown> {
  const frame = sentControls(socket).findLast(
    (candidate) => candidate.type === "subscribe" && candidate.sessionId === sessionId,
  );
  if (!frame) throw new Error(`No subscribe frame for ${sessionId}`);
  return frame;
}

function acceptSubscription(
  socket: MockWebSocket,
  sessionId: string,
  channelId: number,
  generation = 1,
  revision = 0,
  recovery: "current" | "snapshot-required" = "current",
): void {
  const requestId = subscribeFrame(socket, sessionId).requestId as number;
  socket.receive(
    JSON.stringify({
      type: "subscribed",
      requestId,
      sessionId,
      channelId,
      baseGeneration: recovery === "current" ? generation : null,
      baseRevision: recovery === "current" ? revision : null,
      targetGeneration: generation,
      targetRevision: revision,
      recovery,
    }),
  );
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 1));
}

/**
 * Records every requested timer delay and runs the timer almost at once, so a
 * backoff ladder can be read without waiting it out.
 */
function captureTimerDelays(): { values: number[]; restore: () => void } {
  const values: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...rest: unknown[]) => {
    if (typeof timeout === "number") values.push(timeout);
    return realSetTimeout(handler as () => void, 0, ...(rest as []));
  }) as unknown as typeof globalThis.setTimeout;
  return {
    values,
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

async function denySubscriptionRepeatedly(
  socket: MockWebSocket,
  sessionId: string,
  attempts: number,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const requestId = subscribeFrame(socket, sessionId).requestId as number;
    socket.receive(
      JSON.stringify({
        type: "error",
        code: "subscription-denied",
        message: "Terminal session is unavailable",
        requestId,
      }),
    );
    await tick();
  }
}

describe("TerminalWebSocketClient cumulative input results", () => {
  function connected() {
    const harness = createHarness();
    harness.client.subscribe("session-a", () => undefined);
    harness.client.subscribe("session-b", () => undefined);
    const socket = harness.sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11);
    acceptSubscription(socket, "session-b", 22);
    return { ...harness, socket };
  }

  function trackInput(client: TerminalWebSocketClient, sessionId: string, data: string) {
    const outcome = { settled: "pending" as "pending" | "resolved" | "rejected", message: "" };
    void client.enqueueInput(sessionId, data)!.then(
      () => {
        outcome.settled = "resolved";
      },
      (error: Error) => {
        outcome.settled = "rejected";
        outcome.message = error.message;
      },
    );
    return outcome;
  }

  test("settles input up to the id on that channel and nothing else", async () => {
    const { client, socket } = connected();
    const first = trackInput(client, "session-a", "a");
    const second = trackInput(client, "session-a", "b");
    const other = trackInput(client, "session-b", "c");
    const third = trackInput(client, "session-a", "d");
    const resize = client.resize("session-a", 80, 24);
    const ids = sentBinaries(socket).map((frame) => frame.revision);
    const resizeId = sentControls(socket).findLast((frame) => frame.type === "resize")!
      .operationId as number;

    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: ids[1] }),
    );
    await tick();
    expect(first.settled).toBe("resolved");
    expect(second.settled).toBe("resolved");
    expect(other.settled).toBe("pending");
    expect(third.settled).toBe("pending");

    // A resize has its own id in the same sequence, and its own answer.
    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: resizeId + 10 }),
    );
    await tick();
    expect(third.settled).toBe("resolved");
    expect(other.settled).toBe("pending");
    socket.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 11,
        operationId: resizeId,
        operation: "resize",
        ok: true,
      }),
    );
    expect(await resize).toBe(true);
    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 22, throughOperationId: ids[2] }),
    );
    await tick();
    expect(other.settled).toBe("resolved");
    expect(socket.closes).toEqual([]);
  });

  test("a failure stays a failure when a later result covers its id", async () => {
    const { client, socket } = connected();
    const first = trackInput(client, "session-a", "a");
    const failed = trackInput(client, "session-a", "b");
    const last = trackInput(client, "session-a", "c");
    const ids = sentBinaries(socket).map((frame) => frame.revision);

    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: ids[0] }),
    );
    socket.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 11,
        operationId: ids[1],
        operation: "input",
        ok: false,
        message: "Terminal session is not running",
      }),
    );
    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: ids[2] }),
    );
    await tick();
    expect(first.settled).toBe("resolved");
    expect(failed).toEqual({ settled: "rejected", message: "Terminal session is not running" });
    expect(last.settled).toBe("resolved");
  });

  test("a retired recovery channel cannot settle input on its replacement", async () => {
    const { client, socket } = connected();
    const retired = trackInput(client, "session-a", "before recovery");
    client.observeSnapshot("session-a", { generation: 2, revision: 0 });
    await tick();
    expect(retired.settled).toBe("rejected");
    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 11 });
    acceptSubscription(socket, "session-a", 33, 2, 0);
    const replacement = trackInput(client, "session-a", "after recovery");
    const frame = sentBinaries(socket).at(-1)!;
    expect(frame.channelId).toBe(33);

    // Cover even the newer operation's id: identity, not just the id range,
    // must prevent the old channel from resolving this promise.
    socket.receive(
      JSON.stringify({
        type: "input-results",
        channelId: 11,
        throughOperationId: frame.revision,
      }),
    );
    await tick();
    expect(replacement.settled).toBe("pending");
    expect(retired.settled).toBe("rejected");
    socket.receive(
      JSON.stringify({
        type: "input-results",
        channelId: 33,
        throughOperationId: frame.revision,
      }),
    );
    await tick();
    expect(replacement.settled).toBe("resolved");
    expect(socket.closes).toEqual([]);
  });

  test("an output refresh waits for pending input and resubscribes from the applied cursor", async () => {
    const { client, socket, channelReady, channelUnavailable, fallback } = connected();
    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("prompt"),
      }),
    );
    await tick();
    const first = trackInput(client, "session-a", "a");
    const second = trackInput(client, "session-a", "b");
    const other = trackInput(client, "session-b", "z");
    const ids = sentBinaries(socket).map((frame) => frame.revision);
    channelReady.mockClear();

    expect(client.refreshOutput("session-a")).toBe(true);
    // New input leaves the channel (the sequencer sends it over HTTP behind
    // these acknowledgements), but nothing is torn down while input is owed.
    expect(client.enqueueInput("session-a", "c")).toBeNull();
    const unsubscribes = () => sentControls(socket).filter((frame) => frame.type === "unsubscribe");
    expect(unsubscribes()).toEqual([]);
    expect(channelUnavailable).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();

    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: ids[0] }),
    );
    await tick();
    expect(first.settled).toBe("resolved");
    expect(unsubscribes()).toEqual([]);

    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: ids[1] }),
    );
    await tick();
    expect(second.settled).toBe("resolved");
    expect(unsubscribes()).toEqual([{ type: "unsubscribe", channelId: 11 }]);
    // Exact replay from what the renderer applied, not a snapshot recovery,
    // once the frames the old subscription queued have been applied.
    await tick();
    expect(subscribeFrame(socket, "session-a")).toMatchObject({
      knownGeneration: 1,
      knownRevision: 1,
    });

    acceptSubscription(socket, "session-a", 33, 1, 1);
    expect(channelReady).toHaveBeenCalledWith("session-a");
    const after = trackInput(client, "session-a", "c");
    expect(sentBinaries(socket).at(-1)!.channelId).toBe(33);
    socket.receive(
      JSON.stringify({
        type: "input-results",
        channelId: 33,
        throughOperationId: sentBinaries(socket).at(-1)!.revision,
      }),
    );
    await tick();
    expect(after.settled).toBe("resolved");
    // The other session's channel never noticed.
    expect(other.settled).toBe("pending");
    expect(socket.closes).toEqual([]);
  });

  test("an output refresh of an idle channel resubscribes at once, and is refused for no channel", async () => {
    const { client, socket } = connected();
    expect(client.refreshOutput("session-missing")).toBe(false);
    expect(client.refreshOutput("session-b")).toBe(true);
    await tick();
    await tick();
    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 22 });
    expect(subscribeFrame(socket, "session-b")).toMatchObject({
      knownGeneration: 1,
      knownRevision: 0,
    });
  });

  test("a socket drop during an output refresh leaves the reconnect to resubscribe", async () => {
    const { client, socket, sockets } = connected();
    const pending = trackInput(client, "session-a", "a");
    expect(client.refreshOutput("session-a")).toBe(true);
    socket.close(1006, "lost");
    await tick();
    expect(pending.settled).toBe("rejected");
    const next = sockets.at(-1)!;
    expect(next).not.toBe(socket);
    openAndReady(next, "socket-two");
    expect(sentControls(next).filter((frame) => frame.type === "subscribe")).toHaveLength(2);
    expect(sentControls(next).filter((frame) => frame.type === "unsubscribe")).toEqual([]);
  });

  test("a result for a channel it has left settles nothing", async () => {
    const { client, socket } = connected();
    const pending = trackInput(client, "session-a", "a");
    const id = sentBinaries(socket)[0]!.revision;
    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 99, throughOperationId: id }),
    );
    await tick();
    expect(pending.settled).toBe("pending");
    expect(socket.closes).toEqual([]);
  });

  test("a per-input success frame is a protocol error, not a settlement", async () => {
    const { client, socket } = connected();
    trackInput(client, "session-a", "a");
    const ids = sentBinaries(socket).map((frame) => frame.revision);
    socket.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 11,
        operationId: ids[0],
        operation: "input",
        ok: true,
      }),
    );
    await tick();
    expect(socket.closes.at(-1)?.code).toBe(4004);
  });
});

describe("TerminalWebSocketClient", () => {
  test("owns one socket, multiplexes channels, acknowledges operations, and reconnects cursors", async () => {
    const { client, sockets, fallback, socketReady, channelReady } = createHarness();
    const outputA = mock((_payload: TerminalSocketPayload) => undefined);
    const outputB = mock((_payload: TerminalSocketPayload) => undefined);
    const unsubscribeA = client.subscribe("session-a", outputA);
    const unsubscribeB = client.subscribe("session-b", outputB);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.protocols).toEqual([TERMINAL_WEBSOCKET_SUBPROTOCOL]);
    expect(sockets[0]!.binaryType).toBe("arraybuffer");

    const first = sockets[0]!;
    openAndReady(first);
    acceptSubscription(first, "session-a", 11, 1, 0);
    acceptSubscription(first, "session-b", 22, 3, 0);
    await Promise.all([client.ready("session-a"), client.ready("session-b")]);
    expect(channelReady.mock.calls.map((call) => call[0]).sort()).toEqual([
      "session-a",
      "session-b",
    ]);

    first.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("alpha"),
      }),
    );
    first.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 22,
        generation: 3,
        revision: 1,
        bytes: new TextEncoder().encode("beta"),
      }),
    );
    await tick();
    expect(new TextDecoder().decode(outputA.mock.calls.at(-1)?.[0].bytes)).toBe("alpha");
    expect(new TextDecoder().decode(outputB.mock.calls.at(-1)?.[0].bytes)).toBe("beta");
    expect(sentControls(first)).toContainEqual({
      type: "ack",
      channelId: 11,
      generation: 1,
      revision: 1,
    });

    const inputResult = client.sendInput("session-a", "pwd\r");
    const input = sentBinaries(first).find(
      (frame) => frame.type === TERMINAL_BINARY_FRAME_TYPE.input,
    )!;
    first.receive(
      JSON.stringify({ type: "input-results", channelId: 11, throughOperationId: input.revision }),
    );
    expect(await inputResult).toBe(true);

    const resizeResult = client.resize("session-b", 120, 40, "window-1");
    const resize = sentControls(first).findLast((frame) => frame.type === "resize")!;
    // The window's size-ownership id rides on the update; an older server ignores it.
    expect(resize).toMatchObject({
      type: "resize",
      channelId: 22,
      cols: 120,
      rows: 40,
      clientId: "window-1",
    });
    first.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 22,
        operationId: resize.operationId,
        operation: "resize",
        ok: true,
      }),
    );
    expect(await resizeResult).toBe(true);

    first.close(1006, "network lost");
    await tick();
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    openAndReady(second, "socket-two");
    expect(sentControls(second).filter((frame) => frame.type === "subscribe")).toEqual([
      {
        type: "subscribe",
        requestId: 3,
        sessionId: "session-a",
        knownGeneration: 1,
        knownRevision: 1,
      },
      {
        type: "subscribe",
        requestId: 4,
        sessionId: "session-b",
        knownGeneration: 3,
        knownRevision: 1,
      },
    ]);
    expect(socketReady).toHaveBeenCalledTimes(2);

    unsubscribeA();
    unsubscribeB();
  });

  test("acknowledges output only after the renderer application barrier resolves", async () => {
    const { client, sockets } = createHarness();
    let resolveApplied: () => void = () => undefined;
    const applied = new Promise<void>((resolve) => {
      resolveApplied = resolve;
    });
    client.subscribe("session-a", () => applied);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("pending paint"),
      }),
    );
    await tick();
    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);

    resolveApplied();
    await tick();
    expect(sentControls(socket)).toContainEqual({
      type: "ack",
      channelId: 11,
      generation: 1,
      revision: 1,
    });
  });

  test("bounds a blocked renderer tail and recovers on a cursorless subscription", async () => {
    const { client, sockets, channelUnavailable } = createHarness({
      maxPendingOutputFrames: 2,
      maxPendingOutputBytes: 8,
    });
    const received: TerminalSocketPayload[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    client.subscribe("session-a", (payload) => {
      received.push(payload);
      if (!payload.desynced && payload.revision === 1) return blocked;
    });
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11);
    const send = (channelId: number, revision: number) =>
      socket.receive(
        encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId,
          generation: 1,
          revision,
          bytes: new TextEncoder().encode("data"),
        }),
      );
    send(11, 1);
    await tick();
    for (let revision = 2; revision <= 100; revision += 1) send(11, revision);
    await tick();
    expect(channelUnavailable).toHaveBeenCalledWith("session-a");
    expect(received.map(({ revision }) => revision)).toEqual([1]);
    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 11 });
    unblock();
    await tick();
    await tick();
    expect(subscribeFrame(socket, "session-a")).not.toHaveProperty("revision");
    expect(sentControls(socket).filter(({ type }) => type === "subscribe")).toHaveLength(2);
    acceptSubscription(socket, "session-a", 12, 1, 100, "snapshot-required");
    expect(received.at(-1)).toMatchObject({ desynced: true, revision: 100 });
    client.observeSnapshot("session-a", { generation: 1, revision: 100 });
    await tick();
    send(12, 101);
    await tick();
    expect(received.map(({ revision }) => revision)).toEqual([1, 100, 101]);
    expect(sentControls(socket).filter(({ type }) => type === "ack")).toEqual([
      { type: "ack", channelId: 12, generation: 1, revision: 101 },
    ]);
  });

  test("coalesces output acknowledgements to the latest applied revision", async () => {
    const { client, sockets } = createHarness({ acknowledgementDelayMs: 20 });
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    for (const revision of [1, 2, 3]) {
      socket.receive(
        encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId: 11,
          generation: 1,
          revision,
          bytes: new TextEncoder().encode(`frame-${revision}`),
        }),
      );
    }
    await tick();
    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(sentControls(socket).filter((frame) => frame.type === "ack")).toEqual([
      { type: "ack", channelId: 11, generation: 1, revision: 3 },
    ]);
  });

  test("the default delay sends one acknowledgement for a burst of output", async () => {
    expect(DEFAULT_TERMINAL_ACKNOWLEDGEMENT_DELAY_MS).toBe(1_000);
    const { client, sockets } = createHarness({ acknowledgementDelayMs: undefined });
    const unsubscribe = client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    for (const revision of [1, 2, 3, 4, 5]) {
      socket.receive(
        encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId: 11,
          generation: 1,
          revision,
          bytes: new TextEncoder().encode(`frame-${revision}`),
        }),
      );
      await tick();
    }
    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);

    // Leaving the channel does not lose the cursor the delay was holding.
    unsubscribe();
    expect(sentControls(socket).filter((frame) => frame.type === "ack")).toEqual([
      { type: "ack", channelId: 11, generation: 1, revision: 5 },
    ]);
  });

  test("flushes a pending acknowledgement before unsubscribe on recovery and removal", async () => {
    const { client, sockets } = createHarness({ acknowledgementDelayMs: 10_000 });
    const unsubscribe = client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("pending-ack"),
      }),
    );
    await tick();
    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);

    client.observeSnapshot("session-a", { generation: 2, revision: 0 });
    await tick();
    const recoveryControls = sentControls(socket);
    const recoveryAck = recoveryControls.findIndex((frame) => frame.type === "ack");
    const recoveryUnsubscribe = recoveryControls.findIndex((frame) => frame.type === "unsubscribe");
    expect(recoveryAck).toBeGreaterThanOrEqual(0);
    expect(recoveryUnsubscribe).toBeGreaterThan(recoveryAck);
    expect(recoveryControls[recoveryAck]).toEqual({
      type: "ack",
      channelId: 11,
      generation: 1,
      revision: 1,
    });

    acceptSubscription(socket, "session-a", 12, 2, 0);
    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 12,
        generation: 2,
        revision: 1,
        bytes: new TextEncoder().encode("second-ack"),
      }),
    );
    await tick();
    unsubscribe();
    const removalControls = sentControls(socket);
    const removalAck = removalControls.findIndex(
      (frame) => frame.type === "ack" && frame.channelId === 12,
    );
    const removalUnsubscribe = removalControls.findIndex(
      (frame) => frame.type === "unsubscribe" && frame.channelId === 12,
    );
    expect(removalAck).toBeGreaterThanOrEqual(0);
    expect(removalUnsubscribe).toBeGreaterThan(removalAck);
    expect(removalControls[removalAck]).toEqual({
      type: "ack",
      channelId: 12,
      generation: 2,
      revision: 1,
    });
  });

  test("clears a delayed acknowledgement on reconnect instead of sending it later", async () => {
    const { client, sockets } = createHarness({ acknowledgementDelayMs: 10_000 });
    client.subscribe("session-a", () => undefined);
    const first = sockets[0]!;
    openAndReady(first);
    acceptSubscription(first, "session-a", 11, 1, 0);

    first.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("stale-ack"),
      }),
    );
    await tick();
    expect(sentControls(first).some((frame) => frame.type === "ack")).toBe(false);

    first.close(1006, "network lost");
    await tick();
    expect(sentControls(first).some((frame) => frame.type === "ack")).toBe(false);

    const second = sockets[1]!;
    openAndReady(second, "socket-two");
    expect(sentControls(second).some((frame) => frame.type === "ack")).toBe(false);
    acceptSubscription(second, "session-a", 22, 1, 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(sentControls(second).some((frame) => frame.type === "ack")).toBe(false);
  });

  test("discards a pending acknowledgement when the socket is no longer open", async () => {
    const { client, sockets } = createHarness({ acknowledgementDelayMs: 10_000 });
    const unsubscribe = client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("closed-socket-ack"),
      }),
    );
    await tick();
    socket.readyState = MockWebSocket.CLOSING;
    unsubscribe();

    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);
    expect(sentControls(socket).some((frame) => frame.type === "unsubscribe")).toBe(false);
  });

  test("resubscribes for snapshot recovery when the renderer rejects output", async () => {
    const { client, sockets, channelUnavailable } = createHarness();
    client.subscribe("session-a", () => Promise.reject(new Error("renderer write failed")));
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 11, 1, 0);

    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.output,
        channelId: 11,
        generation: 1,
        revision: 1,
        bytes: new TextEncoder().encode("cannot paint"),
      }),
    );
    await tick();
    await tick();

    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 11 });
    expect(sentControls(socket).some((frame) => frame.type === "ack")).toBe(false);
    expect(channelUnavailable).toHaveBeenCalledWith("session-a");
    expect(sentControls(socket).filter((frame) => frame.type === "subscribe")).toHaveLength(2);
    const retry = subscribeFrame(socket, "session-a");
    expect(retry.knownGeneration).toBeUndefined();
    expect(retry.knownRevision).toBeUndefined();
  });

  test("authentication close 4003 falls back to HTTP and retries authentication", async () => {
    const { client, sockets, fallback } = createHarness({ token: "gateway-token" });
    client.subscribe("session-a", () => undefined);
    sockets[0]!.open();
    sockets[0]!.close(4003, "Authentication required");
    expect(fallback).toHaveBeenCalledTimes(1);
    await tick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(sentControls(sockets[1]!)[0]).toMatchObject({
      type: "authenticate",
      token: "gateway-token",
    });
    expect(sentControls(sockets[1]!).some((frame) => frame.type === "subscribe")).toBe(false);
  });

  test("authenticates, waits for ready before subscribing, rotates tokens, and rebuilds when visible", async () => {
    const { client, sockets } = createHarness({ token: "old-token" });
    client.subscribe("session-a", () => undefined);
    const first = sockets[0]!;
    first.open();
    expect(sentControls(first)).toEqual([
      {
        type: "authenticate",
        version: 1,
        token: "old-token",
      },
    ]);
    // A second desired channel added before server readiness must not overtake authentication.
    client.subscribe("session-b", () => undefined);
    expect(sentControls(first).filter((frame) => frame.type === "subscribe")).toHaveLength(0);
    first.receive(JSON.stringify({ type: "ready", version: 1, socketId: "one" }));
    expect(sentControls(first).filter((frame) => frame.type === "subscribe")).toHaveLength(2);

    client.updateToken("new-token");
    await tick();
    expect(first.closes.at(-1)?.reason).toBe("Gateway credential changed");
    const second = sockets[1]!;
    second.open();
    expect(sentControls(second)[0]).toEqual({
      type: "authenticate",
      version: 1,
      token: "new-token",
    });

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sockets).toHaveLength(2);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(second.closes.at(-1)?.reason).toBe("Foreground reconciliation");
    expect(sockets).toHaveLength(3);
  });

  test("falls back and retries when socket construction or subscription fails", async () => {
    let attempts = 0;
    const sockets: MockWebSocket[] = [];
    const fallback = mock(() => undefined);
    const unavailable = mock((_sessionId: string) => undefined);
    const client = new TerminalWebSocketClient({
      url: "ws://gateway.test/__orkestrator/terminal",
      reconnectDelayMs: 0,
      maxReconnectDelayMs: 0,
      subscriptionRetryDelayMs: 0,
      createSocket: (url, protocols) => {
        attempts += 1;
        if (attempts === 1) throw new Error("constructor failed");
        const socket = new MockWebSocket(url, protocols);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      onFallbackRequired: fallback,
      onSocketReady: () => undefined,
      onChannelUnavailable: unavailable,
    });
    clients.push(client);
    client.subscribe("session-a", () => undefined);
    await tick();
    expect(fallback).toHaveBeenCalledTimes(1);
    openAndReady(sockets[0]!);
    const requestId = subscribeFrame(sockets[0]!, "session-a").requestId;
    sockets[0]!.receive(
      JSON.stringify({
        type: "error",
        code: "terminal-unavailable",
        message: "not yet",
        requestId,
      }),
    );
    await client.ready("session-a");
    await tick();
    expect(unavailable).toHaveBeenCalledWith("session-a");
    expect(sentControls(sockets[0]!).filter((frame) => frame.type === "subscribe")).toHaveLength(2);
  });

  test("reference-counts duplicate callbacks and cleans up orphaned subscription replies", () => {
    const { client, sockets } = createHarness();
    const callback = mock((_payload: TerminalSocketPayload) => undefined);
    const firstUnlisten = client.subscribe("session-a", callback);
    const secondUnlisten = client.subscribe("session-a", callback);
    openAndReady(sockets[0]!);
    expect(sentControls(sockets[0]!).filter((frame) => frame.type === "subscribe")).toHaveLength(1);
    acceptSubscription(sockets[0]!, "session-a", 7);
    firstUnlisten();
    expect(sentControls(sockets[0]!).some((frame) => frame.type === "unsubscribe")).toBe(false);
    secondUnlisten();
    expect(sentControls(sockets[0]!)).toContainEqual({ type: "unsubscribe", channelId: 7 });

    const keepAlive = client.subscribe("session-c", () => undefined);
    const unlisten = client.subscribe("session-b", callback);
    const secondSocket = sockets.at(-1)!;
    openAndReady(secondSocket, "two");
    const requestId = subscribeFrame(secondSocket, "session-b").requestId;
    unlisten();
    secondSocket.receive(
      JSON.stringify({
        type: "subscribed",
        requestId,
        sessionId: "session-b",
        channelId: 9,
        baseGeneration: 1,
        baseRevision: 0,
        targetGeneration: 1,
        targetRevision: 0,
        recovery: "current",
      }),
    );
    // The reply belongs to a removed desired subscription, so its server channel is closed.
    expect(sentControls(secondSocket)).toContainEqual({ type: "unsubscribe", channelId: 9 });
    keepAlive();
  });

  test("bounds output while awaiting a snapshot and resubscribes from the snapshot cursor", async () => {
    const { client, sockets, channelReady, channelUnavailable } = createHarness({
      maxAwaitingSnapshotFrames: 1,
      maxAwaitingSnapshotBytes: 16,
    });
    const outputs = mock((_payload: TerminalSocketPayload) => undefined);
    client.subscribe("session-a", outputs);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 10, 2, 5, "snapshot-required");
    expect(channelUnavailable).toHaveBeenCalledWith("session-a");
    for (const revision of [6, 7]) {
      socket.receive(
        encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId: 10,
          generation: 2,
          revision,
          bytes: new Uint8Array([revision]),
        }),
      );
    }
    await tick();
    client.observeSnapshot("session-a", { generation: 2, revision: 5 });
    await tick();
    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 10 });
    expect(subscribeFrame(socket, "session-a")).toMatchObject({
      knownGeneration: 2,
      knownRevision: 5,
    });
    expect(channelReady).not.toHaveBeenCalled();

    acceptSubscription(socket, "session-a", 11, 2, 5);
    expect(channelReady).toHaveBeenCalledWith("session-a");
  });

  test("retries after snapshot failure and recovers a desynchronized channel", async () => {
    const { client, sockets, channelReady, channelUnavailable } = createHarness();
    const outputs = mock((_payload: TerminalSocketPayload) => undefined);
    client.subscribe("session-a", outputs);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 10, 1, 0, "snapshot-required");
    client.observeSnapshotFailure("session-a");
    await tick();
    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 10 });
    acceptSubscription(socket, "session-a", 11, 1, 0, "snapshot-required");
    client.observeSnapshot("session-a", { generation: 1, revision: 0 });
    await tick();
    expect(channelReady).toHaveBeenCalledWith("session-a");

    socket.receive(
      JSON.stringify({
        type: "desync",
        channelId: 11,
        generation: 1,
        revision: 3,
        reason: "revision-gap",
      }),
    );
    expect(outputs.mock.calls.at(-1)?.[0]).toMatchObject({
      desynced: true,
      generation: 1,
      revision: 3,
    });
    expect(channelUnavailable.mock.calls.length).toBeGreaterThanOrEqual(2);
    client.observeSnapshot("session-a", { generation: 1, revision: 3 });
    await tick();
    expect(subscribeFrame(socket, "session-a")).toMatchObject({
      knownGeneration: 1,
      knownRevision: 3,
    });
  });

  test("rejects failed or mismatched operations and all pending work on close", async () => {
    const { client, sockets } = createHarness();
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4);

    const failedInput = client.sendInput("session-a", "x");
    const input = sentBinaries(socket).at(-1)!;
    socket.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 4,
        operationId: input.revision,
        operation: "input",
        ok: false,
        message: "write rejected",
      }),
    );
    await expect(failedInput).rejects.toThrow("write rejected");

    const mismatchedResize = client.resize("session-a", 80, 24);
    const resize = sentControls(socket).findLast((frame) => frame.type === "resize")!;
    socket.receive(
      JSON.stringify({
        type: "operation-result",
        channelId: 99,
        operationId: resize.operationId,
        operation: "resize",
        ok: true,
      }),
    );
    expect(socket.closes.at(-1)?.reason).toBe("Mismatched operation response");
    await expect(mismatchedResize).rejects.toThrow("closed before the operation completed");

    expect(await client.sendInput("missing", "x")).toBe(false);
    expect(await client.resize("missing", 80, 24)).toBe(false);
  });

  test("propagates synchronous socket send failures without leaking pending operations", async () => {
    for (const operation of ["input", "resize"] as const) {
      const { client, sockets, channelUnavailable } = createHarness();
      client.subscribe("session-a", () => undefined);
      const socket = sockets[0]!;
      openAndReady(socket);
      acceptSubscription(socket, "session-a", 4);
      socket.throwOnSend = true;
      const result =
        operation === "input"
          ? client.sendInput("session-a", "x")
          : client.resize("session-a", 80, 24);
      await expect(result).rejects.toThrow("mock send failure");
      expect(channelUnavailable).toHaveBeenCalledWith("session-a");
      client.dispose();
    }
  });

  test("refuses work over the operation bounds without disturbing a healthy channel", async () => {
    const { client, sockets, channelUnavailable } = createHarness({
      maxPendingOperations: 1,
      maxPendingOperationBytes: 2,
    });
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4);

    const pending = client.sendInput("session-a", "ab");
    // Exceeding the bound says nothing about channel health: the caller is told
    // to use HTTP for this payload, and the channel keeps its subscription
    // rather than being torn down and rebuilt for an oversized write.
    expect(await client.resize("session-a", 80, 24)).toBe(false);
    expect(client.enqueueInput("session-a", "cd")).toBeNull();
    expect(channelUnavailable).not.toHaveBeenCalled();
    await tick();
    expect(sentControls(socket)).not.toContainEqual({ type: "unsubscribe", channelId: 4 });
    expect(sentControls(socket).filter((frame) => frame.type === "subscribe")).toHaveLength(1);

    const input = sentBinaries(socket).find(
      (frame) => frame.type === TERMINAL_BINARY_FRAME_TYPE.input,
    )!;
    socket.receive(
      JSON.stringify({ type: "input-results", channelId: 4, throughOperationId: input.revision }),
    );
    expect(await pending).toBe(true);
  });

  test("keeps a reconnecting channel unavailable when its snapshot lands before resubscribing", async () => {
    const { client, sockets, channelReady, channelUnavailable } = createHarness({
      reconnectDelayMs: 10_000,
      maxReconnectDelayMs: 10_000,
    });
    client.subscribe("session-a", () => undefined);
    openAndReady(sockets[0]!);
    acceptSubscription(sockets[0]!, "session-a", 4);
    expect(channelReady).toHaveBeenCalledWith("session-a");
    channelReady.mockClear();

    // The socket dies, so the compatibility transport is the only one carrying
    // this terminal. The resulting desync makes the consumer fetch a snapshot.
    sockets[0]!.close(1006, "dropped");
    expect(channelUnavailable).toHaveBeenCalledWith("session-a");
    client.observeSnapshot("session-a", { generation: 1, revision: 7 });
    await tick();

    // Announcing readiness here would retire the fallback while this channel
    // still has no subscription, leaving the terminal with no transport at all.
    expect(channelReady).not.toHaveBeenCalled();
  });

  test("ignores a snapshot that predates already-applied output", async () => {
    const payloads: TerminalSocketPayload[] = [];
    const { client, sockets, channelUnavailable } = createHarness();
    client.subscribe("session-a", (payload) => payloads.push(payload));
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4, 1, 5);

    socket.onmessage?.(
      new MessageEvent("message", {
        data: encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId: 4,
          generation: 1,
          revision: 6,
          bytes: new TextEncoder().encode("six"),
        }).buffer as ArrayBuffer,
      }),
    );
    await tick();
    expect(payloads.map((payload) => payload.revision)).toEqual([6]);

    // A snapshot computed at revision 5 is now behind the applied cursor.
    // Adopting it would make revision 7 look non-contiguous.
    client.observeSnapshot("session-a", { generation: 1, revision: 5 });
    await tick();
    socket.onmessage?.(
      new MessageEvent("message", {
        data: encodeTerminalBinaryFrame({
          type: TERMINAL_BINARY_FRAME_TYPE.output,
          channelId: 4,
          generation: 1,
          revision: 7,
          bytes: new TextEncoder().encode("seven"),
        }).buffer as ArrayBuffer,
      }),
    );
    await tick();

    expect(payloads.map((payload) => payload.revision)).toEqual([6, 7]);
    expect(payloads.some((payload) => payload.desynced)).toBe(false);
    expect(channelUnavailable).not.toHaveBeenCalled();
  });

  test("resubscribes before sending input when a snapshot reports a new generation", async () => {
    const { client, sockets } = createHarness();
    client.subscribe("session-a", () => undefined, "sizing-owner");
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4, 1, 0);

    // The PTY restarted. The server pins its channel at generation 1, so
    // sending input at generation 2 would be a protocol error for every
    // terminal on this socket — the channel has to be rebuilt first.
    client.observeSnapshot("session-a", { generation: 2, revision: 0 });
    await tick();

    expect(sentControls(socket)).toContainEqual({ type: "unsubscribe", channelId: 4 });
    expect(client.enqueueInput("session-a", "x")).toBeNull();
    expect(sentBinaries(socket)).toHaveLength(0);
    const subscriptions = sentControls(socket).filter((frame) => frame.type === "subscribe");
    expect(subscriptions.map((frame) => frame.clientId)).toEqual(["sizing-owner", "sizing-owner"]);
  });

  test("backs off repeatedly denied subscriptions instead of polling at a fixed interval", async () => {
    const delays = captureTimerDelays();
    try {
      const { client, sockets } = createHarness({
        subscriptionRetryDelayMs: 100,
        maxSubscriptionRetryDelayMs: 800,
        // The top of the jitter range is the unjittered ladder.
        reconnectRandom: () => 1,
      });
      client.subscribe("session-a", () => undefined);
      const socket = sockets[0]!;
      openAndReady(socket);
      await denySubscriptionRepeatedly(socket, "session-a", 5);
      // Each denial costs the backend two command invocations, so a session the
      // server will never accept must not be retried at a constant rate.
      expect(delays.values.filter((delay) => delay > 1)).toEqual([100, 200, 400, 800, 800]);
    } finally {
      delays.restore();
    }
  });

  test("jitters denied-subscription retries so clients denied together spread out", async () => {
    const delays = captureTimerDelays();
    try {
      const { client, sockets } = createHarness({
        subscriptionRetryDelayMs: 100,
        maxSubscriptionRetryDelayMs: 800,
        reconnectRandom: () => 0,
      });
      client.subscribe("session-a", () => undefined);
      const socket = sockets[0]!;
      openAndReady(socket);
      await denySubscriptionRepeatedly(socket, "session-a", 5);
      // Equal jitter: never below half the step, never above it.
      expect(delays.values.filter((delay) => delay > 1)).toEqual([50, 100, 200, 400, 400]);

      // An accepted subscription resets that channel's ladder.
      delays.values.length = 0;
      acceptSubscription(socket, "session-a", 4);
      client.observeSnapshotFailure("session-a");
      await tick();
      expect(delays.values.filter((delay) => delay > 1)).toEqual([50]);
    } finally {
      delays.restore();
    }
  });

  test("announces a desync once per drop, not once per failed attempt of an outage", async () => {
    const { client, sockets } = createHarness();
    const output = mock((_payload: TerminalSocketPayload) => undefined);
    client.subscribe("session-a", output);
    openAndReady(sockets[0]!);
    const desyncs = () =>
      output.mock.calls.filter(([payload]) => (payload as { desynced?: boolean }).desynced === true)
        .length;
    expect(desyncs()).toBe(0);

    sockets[0]!.close(1006, "dropped");
    await tick();
    expect(desyncs()).toBe(1);

    // Every retry of the outage fails before it is ready.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await tick();
      sockets.at(-1)!.close(1006, "still down");
      await tick();
    }
    expect(sockets.length).toBeGreaterThan(3);
    expect(desyncs()).toBe(1);
    client.dispose();
  });

  test("drops a socket on a silent link, falling back and keeping the ladder", async () => {
    const delays = captureTimerDelays();
    try {
      const { client, sockets, fallback } = createHarness({
        reconnectDelayMs: 100,
        maxReconnectDelayMs: 800,
        reconnectRandom: () => 0.5,
      });
      client.subscribe("session-a", () => undefined);
      openAndReady(sockets[0]!);
      const silent = sockets[0]!;
      const fallbacksBefore = fallback.mock.calls.length;

      client.dropConnection();
      await tick();
      expect(silent.readyState).toBe(MockWebSocket.CLOSED);
      expect(fallback.mock.calls.length).toBeGreaterThan(fallbacksBefore);
      expect(delays.values.filter((delay) => delay > 1)).toEqual([75]);
      client.dispose();
    } finally {
      delays.restore();
    }
  });

  test("retries an unanswered socket once the link is back, and leaves a ready one alone", async () => {
    const { client, sockets, fallback } = createHarness();
    client.subscribe("session-a", () => undefined);
    openAndReady(sockets[0]!);
    const fallbacksBefore = fallback.mock.calls.length;
    client.reconnectIfNotReady();
    expect(sockets[0]!.readyState).toBe(MockWebSocket.OPEN);
    expect(fallback.mock.calls.length).toBe(fallbacksBefore);

    sockets[0]!.close(1006, "dropped");
    await tick();
    const unanswered = sockets.at(-1)!;
    expect(unanswered).not.toBe(sockets[0]);
    client.reconnectIfNotReady();
    expect(unanswered.readyState).toBe(MockWebSocket.CLOSED);
    client.dispose();
  });

  test("backs off socket reconnects with jitter and resets only after a healthy connection", async () => {
    const delays = captureTimerDelays();
    let now = 0;
    try {
      const { client, sockets, fallback } = createHarness({
        reconnectDelayMs: 100,
        maxReconnectDelayMs: 800,
        reconnectHealthyAfterMs: 30_000,
        reconnectRandom: () => 0.5,
        reconnectNow: () => now,
      });
      client.subscribe("session-a", () => undefined);
      openAndReady(sockets[0]!);
      const reconnectDelays = () => delays.values.filter((delay) => delay > 1);

      // A restart that keeps refusing: the ladder climbs, jittered, to its cap.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        sockets.at(-1)!.close(1006, "dropped");
        await tick();
      }
      expect(reconnectDelays()).toEqual([75, 150, 300, 600, 600]);
      expect(fallback).toHaveBeenCalled();

      // Ready, but dropped before it counted as healthy: still a failure.
      openAndReady(sockets.at(-1)!);
      now += 29_999;
      sockets.at(-1)!.close(1006, "dropped");
      await tick();
      expect(reconnectDelays().at(-1)).toBe(600);

      // Ready for the healthy interval: the next loss is a first failure again.
      openAndReady(sockets.at(-1)!);
      now += 30_000;
      sockets.at(-1)!.close(1006, "dropped");
      await tick();
      expect(reconnectDelays().at(-1)).toBe(75);
    } finally {
      delays.restore();
    }
  });

  test("foreground reconciliation preserves the socket retry ladder", async () => {
    const delays = captureTimerDelays();
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    try {
      const { client, sockets } = createHarness({
        reconnectDelayMs: 100,
        maxReconnectDelayMs: 800,
        reconnectRandom: () => 1,
      });
      client.subscribe("session-a", () => undefined);
      sockets[0]!.close(1006, "offline");
      await tick();
      sockets[1]!.close(1006, "offline");
      await tick();
      expect(delays.values.filter((delay) => delay > 1)).toEqual([100, 200]);

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sockets[2]!.closes.at(-1)?.reason).toBe("Foreground reconciliation");
      expect(sockets).toHaveLength(4);
      sockets[3]!.close(1006, "still offline");
      await tick();
      expect(delays.values.filter((delay) => delay > 1)).toEqual([100, 200, 400]);
    } finally {
      if (visibility) Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
      delays.restore();
    }
  });

  test("closing the idle socket resets the retry ladder for a later subscription", async () => {
    const delays = captureTimerDelays();
    try {
      const { client, sockets } = createHarness({
        reconnectDelayMs: 100,
        maxReconnectDelayMs: 800,
        reconnectRandom: () => 1,
      });
      const stop = client.subscribe("session-a", () => undefined);
      sockets[0]!.close(1006, "offline");
      await tick();
      sockets[1]!.close(1006, "offline");
      await tick();
      stop();
      expect(sockets[2]!.closes.at(-1)?.reason).toBe("No terminal subscriptions");

      client.subscribe("session-b", () => undefined);
      sockets[3]!.close(1006, "offline again");
      await tick();
      expect(delays.values.filter((delay) => delay > 1)).toEqual([100, 200, 100]);
    } finally {
      delays.restore();
    }
  });

  test("times out missing operation acknowledgements and reconnects through fallback", async () => {
    const { client, sockets, fallback, channelUnavailable } = createHarness({
      operationTimeoutMs: 1,
    });
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4);

    const pending = client.resize("session-a", 80, 24);
    await expect(pending).rejects.toThrow("resize acknowledgement timed out");
    expect(channelUnavailable).toHaveBeenCalledWith("session-a");
    expect(socket.closes.at(-1)).toEqual({
      code: 4008,
      reason: "Terminal operation acknowledgement timed out",
    });
    expect(fallback).toHaveBeenCalled();
  });

  test("splits large UTF-8 input only at code point boundaries", async () => {
    const { client, sockets } = createHarness({ maxPendingOperationBytes: 4 * 1024 * 1024 });
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 4);
    const maxPayload = TERMINAL_WEBSOCKET_MAX_BINARY_BYTES - TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES;
    const value = `${"a".repeat(maxPayload - 1)}🙂tail`;
    const result = client.sendInput("session-a", value);
    const frames = sentBinaries(socket).filter(
      (frame) => frame.type === TERMINAL_BINARY_FRAME_TYPE.input,
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]!.bytes.byteLength).toBe(maxPayload - 1);
    expect(
      frames
        .map((frame) => new TextDecoder(undefined, { fatal: true }).decode(frame.bytes))
        .join(""),
    ).toBe(value);
    for (const frame of frames) {
      socket.receive(
        JSON.stringify({ type: "input-results", channelId: 4, throughOperationId: frame.revision }),
      );
    }
    expect(await result).toBe(true);
  });

  test("closes on malformed control, binary, unsupported, and wrong-direction frames", async () => {
    for (const data of ["not json", new Uint8Array([1, 2, 3]), { unsupported: true }]) {
      const { client, sockets } = createHarness();
      client.subscribe("session-a", () => undefined);
      const socket = sockets[0]!;
      openAndReady(socket);
      socket.receive(data);
      await tick();
      expect(socket.closes.at(-1)?.code).toBe(4004);
      client.dispose();
    }

    const { client, sockets } = createHarness();
    client.subscribe("session-a", () => undefined);
    const socket = sockets[0]!;
    openAndReady(socket);
    acceptSubscription(socket, "session-a", 5);
    socket.receive(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.input,
        channelId: 5,
        generation: 1,
        revision: 1,
        bytes: new Uint8Array(),
      }),
    );
    await tick();
    expect(socket.closes.at(-1)?.reason).toBe("Server sent an input frame");
  });

  test("keeps a command node's relay prefix for a relayed leaf workspace", () => {
    expect(terminalWebSocketUrl("https://desk.test/__orkestrator/nodes/bk_leaf")).toBe(
      "wss://desk.test/__orkestrator/nodes/bk_leaf/__orkestrator/terminal",
    );
  });

  test("builds public and same-origin WebSocket URLs", () => {
    expect(terminalWebSocketUrl("https://example.test/gateway")).toBe(
      "wss://example.test/__orkestrator/terminal",
    );
    expect(terminalWebSocketUrl("http://example.test:8080")).toBe(
      "ws://example.test:8080/__orkestrator/terminal",
    );
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      "https://app.test/page",
    );
    expect(terminalWebSocketUrl()).toBe("wss://app.test/__orkestrator/terminal");
  });
});
