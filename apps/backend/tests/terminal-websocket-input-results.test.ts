import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  encodeTerminalBinaryFrame,
  parseTerminalWebSocketServerControlFrame,
  TERMINAL_BINARY_FRAME_TYPE,
  TERMINAL_WEBSOCKET_CLOSE,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION,
  TERMINAL_WEBSOCKET_SOCKET_HARD_BUFFER_BYTES,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
  type TerminalWebSocketServerControlFrame,
} from "@orkestrator/protocol/terminal-websocket";
import type { WebSocket } from "ws";

import {
  nextTerminalControl,
  nextTurn,
  openTerminalSocket,
  settleTurns,
  stallSocket,
  startGateway,
  terminalServerSocket,
  waitUntil,
  type WebSocketInbox,
} from "./gateway-test-harness.js";

/**
 * Every write and resize waits on one gate, so a test can queue a whole sequence
 * and then let it complete within one event-loop turn: what one flush sees.
 */
function gatedBackend() {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const writes: string[] = [];
  const backend = {
    invoke: mock(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_terminal_session") return { id: args.sessionId, running: true };
      if (command === "get_terminal_output_snapshot") {
        return { output: "", generation: 1, revision: 0, truncated: false };
      }
      if (command === "terminal_resize") {
        await gate;
        return undefined;
      }
      if (command === "terminal_write") {
        const data = String(args.data);
        writes.push(data);
        await gate;
        if (data === "refused") return { delivered: false };
        if (data === "thrown") throw new Error("write failed");
        return { delivered: true };
      }
      return undefined;
    }),
  };
  return { backend, writes, open: () => open() };
}

async function subscribe(socket: WebSocket, inbox: WebSocketInbox, sessionId: string, id: number) {
  socket.send(JSON.stringify({ type: "subscribe", requestId: id, sessionId }));
  const subscribed = await nextTerminalControl(inbox, "subscribed");
  if (subscribed.type !== "subscribed") throw new Error("Expected subscribed frame");
  await nextTerminalControl(inbox, "lifecycle");
  return subscribed.channelId;
}

function sendInput(socket: WebSocket, channelId: number, operationId: number, text: string) {
  socket.send(
    encodeTerminalBinaryFrame({
      type: TERMINAL_BINARY_FRAME_TYPE.input,
      channelId,
      generation: 1,
      revision: operationId,
      bytes: new TextEncoder().encode(text),
    }),
  );
}

/** Answered once the server has handled everything sent before it. */
async function serverCaughtUp(socket: WebSocket, inbox: WebSocketInbox, nonce: number) {
  socket.send(JSON.stringify({ type: "ping", nonce }));
  await nextTerminalControl(inbox, "pong");
}

/** The result frames the peer receives, up to and including the one `done` accepts. */
async function readResults(
  inbox: WebSocketInbox,
  done: (frame: TerminalWebSocketServerControlFrame) => boolean,
) {
  const frames: TerminalWebSocketServerControlFrame[] = [];
  while (true) {
    const message = await inbox.next();
    if (message.binary) continue;
    const frame = parseTerminalWebSocketServerControlFrame(message.data.toString("utf8"));
    frames.push(frame);
    if (done(frame)) return frames;
  }
}

const inputResult = (channelId: number, throughOperationId: number) => ({
  type: "input-results" as const,
  channelId,
  throughOperationId,
});

describe("terminal WebSocket cumulative input results", () => {
  const options = { protocols: TERMINAL_WEBSOCKET_SUBPROTOCOL };

  test("an HTTP write waits for accepted input from a disconnected socket", async () => {
    const { backend, writes, open } = gatedBackend();
    const { gateway, info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);
    sendInput(socket, channel, 1, "first");
    sendInput(socket, channel, 2, "second");
    await serverCaughtUp(socket, inbox, 1);
    socket.terminate();

    const { terminalWebSocket } = gateway as unknown as {
      terminalWebSocket: { drainAcceptedOperations(sessionId: string): Promise<void> | undefined };
    };
    const drain = spyOn(terminalWebSocket, "drainAcceptedOperations");
    const request = fetch(new URL("/__orkestrator/invoke", info.url), {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        command: "terminal_write",
        args: { sessionId: "session", data: "third" },
      }),
    });
    try {
      await waitUntil(() => drain.mock.calls.length === 1, "HTTP request did not reach the drain");
      expect(writes).toEqual(["first"]);
    } finally {
      open();
      drain.mockRestore();
    }
    expect((await request).ok).toBe(true);
    expect(writes).toEqual(["first", "second", "third"]);
  });

  test("input that completes together is answered by one frame, and runs in order", async () => {
    const { backend, writes, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);

    const keys = Array.from({ length: 50 }, (_, index) => `key-${index + 1}`);
    keys.forEach((key, index) => sendInput(socket, channel, index + 1, key));
    await serverCaughtUp(socket, inbox, 1);
    open();

    const frames = await readResults(
      inbox,
      (frame) => frame.type === "input-results" && frame.throughOperationId === keys.length,
    );
    expect(frames).toEqual([inputResult(channel, keys.length)] as typeof frames);
    await waitUntil(() => writes.length === keys.length, "Writes did not all run");
    expect(writes).toEqual(keys);
    socket.terminate();
  });

  test.each([
    ["refused", "Terminal session is not running"],
    ["thrown", "Terminal operation failed"],
  ])("a %s write is answered alone, between the results around it", async (text, message) => {
    const { backend, writes, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);

    const sent = ["a", "b", text, "c", "d"];
    sent.forEach((key, index) => sendInput(socket, channel, index + 1, key));
    await serverCaughtUp(socket, inbox, 1);
    open();

    const frames = await readResults(
      inbox,
      (frame) => frame.type === "input-results" && frame.throughOperationId === 5,
    );
    expect(frames).toEqual([
      inputResult(channel, 2),
      {
        type: "operation-result",
        channelId: channel,
        operationId: 3,
        operation: "input",
        ok: false,
        message,
      },
      inputResult(channel, 5),
    ] as typeof frames);
    await waitUntil(() => writes.length === sent.length, "Writes did not all run");
    expect(writes).toEqual(sent);
    socket.terminate();
  });

  test("queue saturation gets a standalone failure between cumulative successes", async () => {
    const { backend, writes, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);
    open();
    sendInput(socket, channel, 1, "first");
    expect(await nextTerminalControl(inbox, "input-results")).toEqual(inputResult(channel, 1));

    const blocked = Promise.withResolvers<void>();
    const invoke = backend.invoke.getMockImplementation()!;
    backend.invoke.mockImplementation(async (command, args) => {
      if (command === "terminal_write" && args.sessionId === "session") await blocked.promise;
      return invoke(command, args);
    });
    const count = TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION;
    for (let id = 2; id <= count + 2; id += 1) sendInput(socket, channel, id, `key-${id}`);
    const rejected = await nextTerminalControl(inbox, "operation-result");
    expect(rejected).toEqual({
      type: "operation-result",
      channelId: channel,
      operationId: count + 2,
      operation: "input",
      ok: false,
      message: "Terminal operation queue is full",
    });
    blocked.resolve();
    expect(await nextTerminalControl(inbox, "input-results")).toEqual(
      inputResult(channel, count + 1),
    );
    sendInput(socket, channel, count + 3, "after");
    expect(await nextTerminalControl(inbox, "input-results")).toEqual(
      inputResult(channel, count + 3),
    );
    expect(writes).not.toContain(`key-${count + 2}`);
    expect(writes).toHaveLength(count + 2);
    socket.terminate();
  });

  test("an accepted write still reports success after its channel unsubscribes", async () => {
    const { backend, writes, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);
    sendInput(socket, channel, 1, "retired");
    await waitUntil(() => writes.length === 1, "Write did not start");
    socket.send(JSON.stringify({ type: "unsubscribe", channelId: channel }));
    expect(await nextTerminalControl(inbox, "unsubscribed")).toEqual({
      type: "unsubscribed",
      channelId: channel,
    });
    open();
    expect(await nextTerminalControl(inbox, "input-results")).toEqual(inputResult(channel, 1));
    socket.terminate();
  });

  test("a resize keeps its own answer and its place", async () => {
    const { backend, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);

    sendInput(socket, channel, 1, "a");
    socket.send(
      JSON.stringify({ type: "resize", channelId: channel, operationId: 2, cols: 9, rows: 9 }),
    );
    sendInput(socket, channel, 3, "b");
    await serverCaughtUp(socket, inbox, 1);
    open();

    const frames = await readResults(
      inbox,
      (frame) => frame.type === "input-results" && frame.throughOperationId === 3,
    );
    expect(frames).toEqual([
      inputResult(channel, 1),
      {
        type: "operation-result",
        channelId: channel,
        operationId: 2,
        operation: "resize",
        ok: true,
      },
      inputResult(channel, 3),
    ] as typeof frames);
    socket.terminate();
  });

  test.each(["flush", "sendControl"] as const)(
    "%s closes safely when collected results exceed the hard buffer limit mid-drain",
    async (entry) => {
      const { backend } = gatedBackend();
      const { gateway, info } = await startGateway({ backend });
      const { socket, inbox } = await openTerminalSocket(info, options);
      const channels = [];
      for (let id = 1; id <= 3; id += 1) {
        channels.push(await subscribe(socket, inbox, `session-${id}`, id));
      }
      await settleTurns();
      type State = {
        pendingInputResults: Map<number, number>;
        controlQueue: Array<{ data: string; bytes: number }>;
        queuedBytes: number;
        channels: Map<number, unknown>;
      };
      const terminal = (
        gateway as unknown as {
          terminalWebSocket: {
            sockets: Set<State>;
            flush(state: State): void;
            sendControl(state: State, frame: TerminalWebSocketServerControlFrame): void;
          };
        }
      ).terminalWebSocket;
      const state = terminal.sockets.values().next().value!;
      expect(state.queuedBytes).toBe(0);
      channels.forEach((channel) => state.pendingInputResults.set(channel, 1));
      const first = JSON.stringify(inputResult(channels[0]!, 1));
      const ws = terminalServerSocket(gateway);
      // The first result fits exactly; the second crosses the hard limit.
      Object.defineProperty(ws, "bufferedAmount", {
        configurable: true,
        value: TERMINAL_WEBSOCKET_SOCKET_HARD_BUFFER_BYTES - Buffer.byteLength(first),
      });
      const sends = spyOn(ws, "send");
      const closes = spyOn(ws, "close");
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      try {
        if (entry === "flush") terminal.flush(state);
        else terminal.sendControl(state, { type: "pong", nonce: 1 });
        expect(closes).toHaveBeenCalledTimes(1);
        expect(closes).toHaveBeenCalledWith(
          TERMINAL_WEBSOCKET_CLOSE.slowConsumer,
          "Terminal socket exceeded its hard buffer limit",
        );
        expect(state.pendingInputResults.size).toBe(0);
        expect(state.controlQueue.map((frame) => frame.data)).toEqual([first]);
        expect(state.queuedBytes).toBe(Buffer.byteLength(first));
        expect(sends).not.toHaveBeenCalled();
        expect(await closed).toBe(TERMINAL_WEBSOCKET_CLOSE.slowConsumer);
        await waitUntil(() => terminal.sockets.size === 0, "Closed socket was not disposed");
        expect(state.queuedBytes).toBe(0);
        expect(state.controlQueue).toEqual([]);
        expect(state.channels.size).toBe(0);
      } finally {
        sends.mockRestore();
        closes.mockRestore();
        socket.terminate();
      }
    },
  );

  test("each channel has its own result", async () => {
    const { backend, open } = gatedBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const first = await subscribe(socket, inbox, "first", 1);
    const second = await subscribe(socket, inbox, "second", 2);

    sendInput(socket, first, 1, "a");
    sendInput(socket, second, 2, "b");
    sendInput(socket, first, 3, "c");
    await serverCaughtUp(socket, inbox, 1);
    open();

    const seen = new Map<number, number>();
    await readResults(inbox, (frame) => {
      if (frame.type === "input-results") seen.set(frame.channelId, frame.throughOperationId);
      return seen.size === 2;
    });
    expect(seen).toEqual(
      new Map([
        [first, 3],
        [second, 2],
      ]),
    );
    socket.terminate();
  });

  test("a single keystroke is answered with nothing further to prompt it", async () => {
    const { backend, open } = gatedBackend();
    open();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);

    sendInput(socket, channel, 1, "a");
    expect(await nextTerminalControl(inbox, "input-results")).toEqual(
      inputResult(channel, 1) as TerminalWebSocketServerControlFrame,
    );
    socket.terminate();
  });

  test("a result does not wait behind paused output", async () => {
    const { backend, open } = gatedBackend();
    open();
    const { gateway, info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, options);
    const channel = await subscribe(socket, inbox, "session", 1);
    const stall = stallSocket(terminalServerSocket(gateway));

    for (let revision = 1; revision <= 25; revision += 1) {
      gateway.emit("terminal-output-session", {
        text: "x".repeat(16 * 1024),
        generation: 1,
        revision,
      });
      await nextTurn();
    }
    await settleTurns();
    const sendsWhilePaused = stall.sends();

    sendInput(socket, channel, 1, "a");
    await waitUntil(
      () =>
        stall.held.some(
          (send) => typeof send.data === "string" && send.data.includes("input-results"),
        ),
      "The result waited behind paused output",
    );
    expect(stall.sends()).toBe(sendsWhilePaused + 1);
    await stall.drain();
    socket.terminate();
  });
});

describe("terminal WebSocket subprotocol negotiation", () => {
  test("the subprotocol is selected", async () => {
    const { info } = await startGateway();
    const { socket } = await openTerminalSocket(info);
    expect(socket.protocol).toBe(TERMINAL_WEBSOCKET_SUBPROTOCOL);
    socket.terminate();
  });

  test("a header-authenticated socket gets ready", async () => {
    const { info } = await startGateway();
    const { socket, inbox } = await openTerminalSocket(info, {
      authenticate: false,
      headers: { authorization: `Bearer ${info.token}`, origin: new URL(info.url).origin },
    });
    await nextTerminalControl(inbox, "ready");
    socket.terminate();
  });
});

describe("terminal WebSocket shared decoders", () => {
  function recordingBackend() {
    const writes: string[] = [];
    return {
      writes,
      backend: {
        invoke: mock(async (command: string, args: Record<string, unknown>) => {
          if (command === "get_terminal_session") return { id: args.sessionId, running: true };
          if (command === "get_terminal_output_snapshot") {
            return { output: "", generation: 1, revision: 0, truncated: false };
          }
          if (command === "terminal_write") writes.push(String(args.data));
          return { delivered: true };
        }),
      },
    };
  }

  function sendInputBytes(socket: WebSocket, channelId: number, id: number, bytes: Uint8Array) {
    socket.send(
      encodeTerminalBinaryFrame({
        type: TERMINAL_BINARY_FRAME_TYPE.input,
        channelId,
        generation: 1,
        revision: id,
        bytes,
      }),
    );
  }

  test("handling messages constructs no decoder", async () => {
    const { backend, writes } = recordingBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info);
    const channel = await subscribe(socket, inbox, "session", 1);

    const real = globalThis.TextDecoder;
    let constructed = 0;
    globalThis.TextDecoder = class extends real {
      constructor(...args: ConstructorParameters<typeof TextDecoder>) {
        super(...args);
        constructed += 1;
      }
    } as typeof TextDecoder;
    try {
      for (let id = 1; id <= 5; id += 1) sendInput(socket, channel, id, `key-${id}`);
      socket.send(JSON.stringify({ type: "ack", channelId: channel, generation: 1, revision: 0 }));
      await serverCaughtUp(socket, inbox, 1);
      await waitUntil(() => writes.length === 5, "Writes did not all run");
    } finally {
      globalThis.TextDecoder = real;
    }
    expect(constructed).toBe(0);
    socket.terminate();
  });

  test("a split UTF-8 sequence does not carry into the next input", async () => {
    const { backend, writes } = recordingBackend();
    const { info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info);
    const channel = await subscribe(socket, inbox, "session", 1);

    // The euro sign is E2 82 AC. A streaming decoder would hold back the first
    // frame's two bytes and join them to the second's; each frame decodes alone.
    sendInputBytes(socket, channel, 1, new Uint8Array([0x41, 0xe2, 0x82]));
    sendInputBytes(socket, channel, 2, new Uint8Array([0xac, 0x42]));
    sendInputBytes(socket, channel, 3, new TextEncoder().encode("€"));
    await waitUntil(() => writes.length === 3, "Writes did not all run");
    expect(writes).toEqual(["A�", "�B", "€"]);
    socket.terminate();
  });

  test("a control frame that fails to decode leaves other sockets working", async () => {
    const { backend } = recordingBackend();
    const { info } = await startGateway({ backend });
    const bad = await openTerminalSocket(info);
    const good = await openTerminalSocket(info);
    const closed = new Promise<void>((resolve) => bad.socket.once("close", () => resolve()));
    bad.socket.on("error", () => undefined);
    bad.socket.send(Buffer.from([0xc3, 0x28]), { binary: false });
    await closed;

    await subscribe(good.socket, good.inbox, "session", 1);
    await serverCaughtUp(good.socket, good.inbox, 1);
    good.socket.terminate();
  });

  test("an input-only channel gets input results but never output", async () => {
    const { backend, writes, open } = gatedBackend();
    const { gateway, info } = await startGateway({ backend });
    const { socket, inbox } = await openTerminalSocket(info, {
      protocols: TERMINAL_WEBSOCKET_SUBPROTOCOL,
    });
    socket.send(JSON.stringify({ type: "subscribe", requestId: 1, sessionId: "s", output: false }));
    const subscribed = await nextTerminalControl(inbox, "subscribed");
    if (subscribed.type !== "subscribed") throw new Error("Expected subscribed frame");
    await nextTerminalControl(inbox, "lifecycle");
    expect(subscribed.targetGeneration).toBe(1);

    gateway.emit("terminal-output-s", { text: "not for this channel", generation: 1, revision: 1 });
    // A restart's output would desync an output channel; this one is not told.
    gateway.emit("terminal-output-s", { text: "restarted", generation: 2, revision: 1 });
    sendInput(socket, subscribed.channelId, 1, "a");
    sendInput(socket, subscribed.channelId, 2, "b");
    open();
    const binary: unknown[] = [];
    const frames: TerminalWebSocketServerControlFrame[] = [];
    let results = false;
    // The pong is queued after both writes answered, so everything the
    // server sent for this channel arrives before it.
    while (true) {
      const message = await inbox.next();
      if (message.binary) {
        binary.push(message.data);
        continue;
      }
      const frame = parseTerminalWebSocketServerControlFrame(message.data.toString("utf8"));
      frames.push(frame);
      if (frame.type === "input-results" && frame.throughOperationId === 2) {
        results = true;
        socket.send(JSON.stringify({ type: "ping", nonce: 7 }));
      }
      if (results && frame.type === "pong") break;
    }
    expect(binary).toEqual([]);
    expect(frames.filter((frame) => frame.type === "desync")).toEqual([]);
    expect(writes).toEqual(["a", "b"]);
    socket.terminate();
  });
});
