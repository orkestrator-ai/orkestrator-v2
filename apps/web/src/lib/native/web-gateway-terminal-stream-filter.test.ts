import { afterEach, expect, mock, test } from "bun:test";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import {
  TERMINAL_FILTER_UPDATE_TIMEOUT_MS,
  TERMINAL_STREAM_IDENTITY_WAIT_MS,
} from "./node-transport";
import { createBrowserGatewayApi, disposeBrowserGatewayApi } from "./web-gateway";
import { MockEventSource } from "./web-gateway.test-support";

/**
 * A backend that announces its terminal stream's id changes that stream's
 * filter in place (`set_terminal_stream_events`, efficiency finding G-2), so
 * opening a terminal neither closes the shared stream nor costs the terminals
 * already on it a snapshot read. An older backend announces nothing, and the
 * client keeps replacing the stream.
 */
const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
const apis: object[] = [];
afterEach(() => {
  for (const api of apis.splice(0)) disposeBrowserGatewayApi(api);
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
  MockEventSource.instances = [];
});

async function flush() {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
}

type StreamRequest = {
  url: URL;
  events: string[];
  signal: AbortSignal;
  send(event: string, payload: unknown): void;
  end(): void;
};

type FilterCall = { streamId: string; revision: number; events: string[] };

/**
 * A gateway whose terminal streams announce `stream-<n>` when `announce` is
 * set, and whose `set_terminal_stream_events` answers with `answer`.
 */
function fakeGateway(
  options: {
    announce?: boolean;
    answer?: (call: FilterCall) => unknown;
    hold?: boolean;
  } = {},
) {
  const streams: StreamRequest[] = [];
  const filterCalls: FilterCall[] = [];
  const filterSignals: AbortSignal[] = [];
  const otherInvokes: string[] = [];
  const held: Array<{ resolve(): void; reject(reason: Error): void }> = [];
  const encoder = new TextEncoder();
  globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/invoke")) {
      const body = JSON.parse(String(init?.body)) as {
        command: string;
        args: FilterCall;
      };
      if (body.command !== "set_terminal_stream_events") {
        otherInvokes.push(body.command);
        return Response.json({ result: null });
      }
      filterCalls.push(body.args);
      filterSignals.push(init!.signal!);
      const answer = options.answer?.(body.args) ?? { status: "applied" };
      if ((answer as { status?: string }).status === "applied") {
        const stream = streams[Number(body.args.streamId.slice("stream-".length)) - 1]!;
        stream.events = body.args.events;
      }
      if (options.hold) {
        const reply = Promise.withResolvers<void>();
        held.push(reply);
        await reply.promise;
      }
      if (answer instanceof Response) return answer;
      return Response.json({ result: answer });
    }
    const included = url.searchParams.get("includeEvents");
    if (!included) throw new Error(`Unexpected request ${url.pathname}`);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
    });
    const send = (event: string, payload: unknown) =>
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ event, payload })}\n\n`));
    streams.push({
      url,
      events: included.split(","),
      signal: init!.signal!,
      send,
      end: () => controller.close(),
    });
    if (options.announce) {
      send("gateway.terminal-stream", { streamId: `stream-${streams.length}` });
    }
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return {
    streams,
    filterCalls,
    filterSignals,
    otherInvokes,
    release: () => {
      for (const reply of held.splice(0)) reply.resolve();
    },
    reject: () => {
      for (const reply of held.splice(0)) reply.reject(new Error("Filter response lost"));
    },
  };
}

function bearerApi(eventReconnectNow = () => 0) {
  const api = createBrowserGatewayApi({
    baseUrl: "https://workstation.tailnet.ts.net",
    token: "direct-token-123456",
    eventReconnectNow,
  });
  apis.push(api);
  return api;
}

const desyncs = (payloads: unknown[]) =>
  payloads.filter((payload) => (payload as { desynced?: boolean }).desynced).length;

test("opening a terminal widens the open stream in place without disturbing the others", async () => {
  const gateway = fakeGateway({ announce: true });
  const api = bearerApi();
  const payloads = { a: [] as unknown[], b: [] as unknown[] };
  const stopA = api.listen("terminal-output-a", (payload) => payloads.a.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-a");
  expect(gateway.streams).toHaveLength(1);
  // The names are exact, so the gateway can use a set lookup.
  expect(gateway.streams[0]!.url.searchParams.get("includeEventsExact")).toBe("1");

  const stopB = api.listen("terminal-output-b", (payload) => payloads.b.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-b");

  // One stream, still open, and no request on the first terminal's behalf.
  expect(gateway.streams).toHaveLength(1);
  expect(gateway.streams[0]!.signal.aborted).toBe(false);
  expect(gateway.filterCalls).toEqual([
    { streamId: "stream-1", revision: 1, events: ["terminal-output-a", "terminal-output-b"] },
  ]);
  expect(gateway.otherInvokes).toEqual([]);
  expect(desyncs(payloads.a)).toBe(0);
  expect(desyncs(payloads.b)).toBe(0);

  // The widened stream delivers both terminals' output.
  gateway.streams[0]!.send("terminal-output-a", { bytesBase64: "YQ==" });
  gateway.streams[0]!.send("terminal-output-b", { bytesBase64: "Yg==" });
  await flush();
  expect(payloads.a).toEqual([{ bytesBase64: "YQ==" }]);
  expect(payloads.b).toEqual([{ bytesBase64: "Yg==" }]);

  // Closing a terminal narrows in place; the last one closes the stream.
  stopB();
  await flush();
  expect(gateway.filterCalls.at(-1)).toEqual({
    streamId: "stream-1",
    revision: 2,
    events: ["terminal-output-a"],
  });
  expect(gateway.streams[0]!.signal.aborted).toBe(false);
  stopA();
  await flush();
  expect(gateway.streams[0]!.signal.aborted).toBe(true);
  expect(gateway.streams).toHaveLength(1);
});

test("a terminal is ready only once the gateway has applied the widened filter", async () => {
  const gateway = fakeGateway({ announce: true, hold: true });
  const api = bearerApi();
  api.listen("terminal-output-a", () => undefined);
  await flush();
  await api.eventStreamReady("terminal-output-a");

  let readyB = false;
  const outputB = mock(() => undefined);
  api.listen("terminal-output-b", outputB);
  void api.eventStreamReady("terminal-output-b").then(() => {
    readyB = true;
  });
  await flush();
  // Output can arrive once the gateway applies the mutation, even before the reply.
  const early = { text: "before the reply", revision: 1, generation: 1 };
  expect(gateway.streams[0]!.events).toContain("terminal-output-b");
  gateway.streams[0]!.send("terminal-output-b", early);
  const stopC = api.listen("terminal-output-c", () => undefined);
  await flush();
  stopC();
  api.listen("terminal-output-d", () => undefined);
  await flush();
  expect(readyB).toBe(false);
  expect(gateway.filterCalls).toHaveLength(1);
  expect(outputB).toHaveBeenCalledWith(early);

  gateway.release();
  await flush();
  expect(readyB).toBe(true);
  // The answer refreshes, and the next change carries what was asked meanwhile.
  expect(gateway.filterCalls.map((call) => call.events)).toEqual([
    ["terminal-output-a", "terminal-output-b"],
    ["terminal-output-a", "terminal-output-b", "terminal-output-d"],
  ]);
  expect(gateway.filterCalls.map((call) => call.revision)).toEqual([1, 2]);
  gateway.release();
  await flush();
  await api.eventStreamReady("terminal-output-d");
  expect(gateway.streams).toHaveLength(1);
});

test.each([0, 900])(
  "an older backend replaces the stream at the original deadline after a filter change at %i ms",
  async (elapsedMs) => {
    const identityWait = installControlledTimeout(TERMINAL_STREAM_IDENTITY_WAIT_MS - elapsedMs);
    const gateway = fakeGateway();
    let now = 0;
    const api = bearerApi(() => now);
    try {
      const payloads = { a: [] as unknown[], b: [] as unknown[] };
      api.listen("terminal-output-a", (payload) => payloads.a.push(payload));
      await api.eventStreamReady("terminal-output-a");
      expect(identityWait.pendingCount()).toBe(0);

      now += elapsedMs;
      api.listen("terminal-output-b", (payload) => payloads.b.push(payload));
      await flush();
      expect(gateway.streams).toHaveLength(1);
      expect(gateway.streams[0]!.signal.aborted).toBe(false);
      expect(identityWait.pendingCount()).toBe(1);

      now = TERMINAL_STREAM_IDENTITY_WAIT_MS;
      expect(identityWait.advance()).toBe(1);
      await api.eventStreamReady("terminal-output-b");
      expect(gateway.filterCalls).toEqual([]);
      expect(gateway.streams).toHaveLength(2);
      expect(gateway.streams[0]!.signal.aborted).toBe(true);
      expect(gateway.streams[1]!.events).toEqual(["terminal-output-a", "terminal-output-b"]);
      // The terminal already connected missed output during the swap.
      expect(desyncs(payloads.a)).toBe(1);
      expect(desyncs(payloads.b)).toBe(0);
      identityWait.assertDrained();
    } finally {
      disposeBrowserGatewayApi(api);
      identityWait.restore();
    }
  },
);

test("an older backend's stream past the identity window is replaced at once, with no wait armed", async () => {
  const identityWait = installControlledTimeout(TERMINAL_STREAM_IDENTITY_WAIT_MS);
  try {
    const gateway = fakeGateway();
    let now = 0;
    const api = bearerApi(() => now);
    api.listen("terminal-output-a", () => undefined);
    await api.eventStreamReady("terminal-output-a");
    // An open stream whose filter does not change schedules nothing.
    await flush();
    expect(identityWait.pendingCount()).toBe(0);

    now += TERMINAL_STREAM_IDENTITY_WAIT_MS;
    api.listen("terminal-output-b", () => undefined);
    await flush();
    await api.eventStreamReady("terminal-output-b");
    expect(identityWait.pendingCount()).toBe(0);
    expect(gateway.filterCalls).toEqual([]);
    expect(gateway.streams).toHaveLength(2);
    expect(gateway.streams[0]!.signal.aborted).toBe(true);
    disposeBrowserGatewayApi(api);
    identityWait.assertDrained();
  } finally {
    identityWait.restore();
  }
});

test("a delayed stream identity cancels the pending wait and widens the stream in place", async () => {
  const identityWait = installControlledTimeout(100);
  const gateway = fakeGateway();
  let now = 0;
  const api = bearerApi(() => now);
  try {
    const outputA = mock(() => undefined);
    api.listen("terminal-output-a", outputA);
    await api.eventStreamReady("terminal-output-a");

    now = TERMINAL_STREAM_IDENTITY_WAIT_MS - 100;
    api.listen("terminal-output-b", () => undefined);
    await flush();
    expect(identityWait.pendingCount()).toBe(1);
    expect(gateway.filterCalls).toEqual([]);
    expect(gateway.streams).toHaveLength(1);

    now = TERMINAL_STREAM_IDENTITY_WAIT_MS - 1;
    gateway.streams[0]!.send("gateway.terminal-stream", { streamId: "stream-1" });
    await api.eventStreamReady("terminal-output-b");
    expect(gateway.filterCalls).toEqual([
      { streamId: "stream-1", revision: 1, events: ["terminal-output-a", "terminal-output-b"] },
    ]);
    now = TERMINAL_STREAM_IDENTITY_WAIT_MS;
    expect(identityWait.advance()).toBe(0);
    expect(gateway.streams).toHaveLength(1);
    expect(gateway.streams[0]!.signal.aborted).toBe(false);
    expect(outputA).not.toHaveBeenCalled();
  } finally {
    disposeBrowserGatewayApi(api);
    identityWait.restore();
  }
});

test("a late identity from a replaced stream cannot update the replacement filter", async () => {
  globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  const invoke = mock(async (_input: unknown, _init?: RequestInit) =>
    Response.json({ result: { status: "applied" } }),
  );
  globalThis.fetch = invoke as unknown as typeof fetch;
  let now = 0;
  const api = createBrowserGatewayApi({
    baseUrl: "http://localhost:4319",
    terminalEventSource: true,
    eventReconnectNow: () => now,
  });
  apis.push(api);

  api.listen("terminal-output-a", () => undefined);
  await flush();
  const first = MockEventSource.instances[0]!;
  first.open();
  await api.eventStreamReady("terminal-output-a");

  now = TERMINAL_STREAM_IDENTITY_WAIT_MS + 1;
  api.listen("terminal-output-b", () => undefined);
  await flush();
  expect(MockEventSource.instances).toHaveLength(2);
  expect(first.closed).toBe(true);
  const replacement = MockEventSource.instances[1]!;
  replacement.open();
  await api.eventStreamReady("terminal-output-b");

  const identity = (streamId: string) =>
    new MessageEvent("message", {
      data: JSON.stringify({ event: "gateway.terminal-stream", payload: { streamId } }),
    });
  // Deliver a queued callback from the closed connection after the new one opens.
  first.onmessage!(identity("stream-1"));
  api.listen("terminal-output-c", () => undefined);
  await flush();
  expect(invoke).not.toHaveBeenCalled();

  replacement.onmessage!(identity("stream-2"));
  await api.eventStreamReady("terminal-output-c");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(invoke.mock.calls[0]![1]?.body))).toEqual({
    command: "set_terminal_stream_events",
    args: {
      streamId: "stream-2",
      revision: 1,
      events: ["terminal-output-a", "terminal-output-b", "terminal-output-c"],
    },
  });
  expect(MockEventSource.instances).toHaveLength(2);
  expect(replacement.closed).toBe(false);
});

for (const outcome of ["applied", "lost", "stalled"] as const) {
  test(`reattaching during a narrowing with an ${outcome} reply restores output`, async () => {
    const deadline = installControlledTimeout(TERMINAL_FILTER_UPDATE_TIMEOUT_MS);
    const gateway = fakeGateway({ announce: true, hold: true });
    const api = bearerApi();
    try {
      const outputA = mock(() => undefined);
      api.listen("terminal-output-a", outputA);
      const stopB = api.listen("terminal-output-b", () => undefined);
      await api.eventStreamReady("terminal-output-b");
      stopB();
      await flush();
      expect(gateway.streams[0]!.events).toEqual(["terminal-output-a"]);

      const outputB = mock(() => undefined);
      api.listen("terminal-output-b", outputB);
      const ready = mock(() => undefined);
      const readyB = api.eventStreamReady("terminal-output-b").then(ready);
      await flush();
      expect(ready).not.toHaveBeenCalled();
      if (outcome === "stalled") {
        gateway.streams[0]!.send("terminal-output-a", { text: "still live" });
        await flush();
        expect(outputA).toHaveBeenCalledWith({ text: "still live" });
        expect(ready).not.toHaveBeenCalled();
        expect(deadline.advance()).toBe(1);
        expect(gateway.filterSignals[0]!.aborted).toBe(true);
      } else if (outcome === "lost") {
        gateway.reject();
      } else {
        gateway.release();
        await flush();
        expect(ready).not.toHaveBeenCalled();
        expect(gateway.filterCalls.at(-1)?.events).toEqual([
          "terminal-output-a",
          "terminal-output-b",
        ]);
        gateway.release();
      }
      await readyB;
      expect(gateway.streams).toHaveLength(outcome === "applied" ? 1 : 2);
      const stream = gateway.streams.at(-1)!;
      expect(stream.events).toContain("terminal-output-b");
      stream.send("terminal-output-b", { text: "restored" });
      await flush();
      expect(outputB).toHaveBeenCalledWith({ text: "restored" });
      gateway.release();
      deadline.assertDrained();
    } finally {
      disposeBrowserGatewayApi(api);
      deadline.restore();
    }
  });
}

test("a lost stream cancels its pending filter request and ignores the late reply", async () => {
  const gateway = fakeGateway({ announce: true, hold: true });
  const api = bearerApi();
  api.listen("terminal-output-a", () => undefined);
  await api.eventStreamReady("terminal-output-a");
  api.listen("terminal-output-b", () => undefined);
  await flush();
  gateway.streams[0]!.end();
  await flush();
  expect(gateway.filterSignals[0]!.aborted).toBe(true);

  api.listen("terminal-output-c", () => undefined);
  await api.eventStreamReady("terminal-output-c");
  gateway.release();
  await flush();
  expect(gateway.streams).toHaveLength(2);
  expect(gateway.streams[1]!.events).toEqual([
    "terminal-output-a",
    "terminal-output-b",
    "terminal-output-c",
  ]);
  expect(gateway.filterCalls).toHaveLength(1);
});

test("disposing the transport cancels a pending filter request and its deadline", async () => {
  const deadline = installControlledTimeout(TERMINAL_FILTER_UPDATE_TIMEOUT_MS);
  const gateway = fakeGateway({ announce: true, hold: true });
  const api = bearerApi();
  try {
    api.listen("terminal-output-a", () => undefined);
    await api.eventStreamReady("terminal-output-a");
    api.listen("terminal-output-b", () => undefined);
    await flush();
    expect(deadline.pendingCount()).toBe(1);

    disposeBrowserGatewayApi(api);
    expect(gateway.filterSignals[0]!.aborted).toBe(true);
    expect(gateway.streams[0]!.signal.aborted).toBe(true);
    deadline.assertDrained();
    gateway.release();
    await flush();
    expect(gateway.streams).toHaveLength(1);
  } finally {
    disposeBrowserGatewayApi(api);
    deadline.restore();
  }
});

test("a refused or failed in-place change falls back to replacing the stream", async () => {
  for (const answer of [
    { status: "refused", reason: "unknown-stream" },
    new Response(JSON.stringify({ error: "Unknown backend command" }), { status: 404 }),
  ]) {
    const gateway = fakeGateway({ announce: true, answer: () => answer });
    const api = bearerApi();
    const payloads: unknown[] = [];
    api.listen("terminal-output-a", (payload) => payloads.push(payload));
    await flush();
    await api.eventStreamReady("terminal-output-a");

    api.listen("terminal-output-b", () => undefined);
    await flush();
    await api.eventStreamReady("terminal-output-b");
    expect(gateway.filterCalls).toHaveLength(1);
    expect(gateway.streams).toHaveLength(2);
    expect(gateway.streams[0]!.signal.aborted).toBe(true);
    expect(gateway.streams[1]!.events).toEqual(["terminal-output-a", "terminal-output-b"]);
    expect(desyncs(payloads)).toBe(1);
    disposeBrowserGatewayApi(api);
  }
});

test("recovering one terminal's silent output replaces the shared stream every terminal rides", async () => {
  // A stream that stopped delivering while its filter commands still succeed:
  // changing the filter in place would keep every terminal on it.
  const gateway = fakeGateway({ announce: true });
  const api = bearerApi();
  const payloads = { a: [] as unknown[], b: [] as unknown[] };
  api.listen("terminal-output-a", (payload) => payloads.a.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-a");
  api.listen("terminal-output-b", (payload) => payloads.b.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-b");
  expect(gateway.streams).toHaveLength(1);
  expect(gateway.filterCalls).toHaveLength(1);

  expect(api.recoverTerminalOutput("a")).toBe(true);
  await flush();

  expect(gateway.streams).toHaveLength(2);
  expect(gateway.streams[0]!.signal.aborted).toBe(true);
  expect(gateway.streams[1]!.events.sort()).toEqual(["terminal-output-a", "terminal-output-b"]);
  // No in-place change: that would have kept the stalled connection.
  expect(gateway.filterCalls).toHaveLength(1);
  // Each terminal on the replaced stream reconciles from the reopen.
  expect(desyncs(payloads.a)).toBe(1);
  expect(desyncs(payloads.b)).toBe(1);

  // Output nobody typed for arrives live on the fresh stream.
  gateway.streams[1]!.send("terminal-output-a", { bytesBase64: "YQ==" });
  gateway.streams[1]!.send("terminal-output-b", { bytesBase64: "Yg==" });
  await flush();
  expect(payloads.a.at(-1)).toEqual({ bytesBase64: "YQ==" });
  expect(payloads.b.at(-1)).toEqual({ bytesBase64: "Yg==" });
});

test("output recovery refuses a session no listener holds a stream for", async () => {
  fakeGateway({ announce: true });
  const api = bearerApi();
  expect(api.recoverTerminalOutput("nobody")).toBe(false);
  const stop = api.listen("terminal-output-a", () => undefined);
  await flush();
  stop();
  await flush();
  expect(api.recoverTerminalOutput("a")).toBe(false);
});
