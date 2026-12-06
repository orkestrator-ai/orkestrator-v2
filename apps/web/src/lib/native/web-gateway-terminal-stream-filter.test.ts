import { afterEach, expect, mock, test } from "bun:test";
import { createBrowserGatewayApi, disposeBrowserGatewayApi } from "./web-gateway";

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
});

async function flush() {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
}

type StreamRequest = {
  url: URL;
  events: string[];
  signal: AbortSignal;
  send(event: string, payload: unknown): void;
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
  const otherInvokes: string[] = [];
  const held: Array<() => void> = [];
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
      const answer = options.answer?.(body.args) ?? { status: "applied" };
      if (options.hold) await new Promise<void>((resolve) => held.push(resolve));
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
    streams.push({ url, events: included.split(","), signal: init!.signal!, send });
    if (options.announce) {
      send("gateway.terminal-stream", { streamId: `stream-${streams.length}` });
    }
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return {
    streams,
    filterCalls,
    otherInvokes,
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

function bearerApi() {
  const api = createBrowserGatewayApi({
    baseUrl: "https://workstation.tailnet.ts.net",
    token: "direct-token-123456",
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
  api.listen("terminal-output-b", () => undefined);
  void api.eventStreamReady("terminal-output-b").then(() => {
    readyB = true;
  });
  await flush();
  // A third terminal while the first change is in flight waits for it.
  api.listen("terminal-output-c", () => undefined);
  await flush();
  expect(readyB).toBe(false);
  expect(gateway.filterCalls).toHaveLength(1);

  gateway.release();
  await flush();
  expect(readyB).toBe(true);
  // The answer refreshes, and the next change carries what was asked meanwhile.
  expect(gateway.filterCalls.map((call) => call.events)).toEqual([
    ["terminal-output-a", "terminal-output-b"],
    ["terminal-output-a", "terminal-output-b", "terminal-output-c"],
  ]);
  expect(gateway.filterCalls.map((call) => call.revision)).toEqual([1, 2]);
  gateway.release();
  await flush();
  await api.eventStreamReady("terminal-output-c");
  expect(gateway.streams).toHaveLength(1);
});

test("an older backend that announces no stream id still works by replacing the stream", async () => {
  const gateway = fakeGateway();
  const api = bearerApi();
  const payloads = { a: [] as unknown[], b: [] as unknown[] };
  api.listen("terminal-output-a", (payload) => payloads.a.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-a");

  api.listen("terminal-output-b", (payload) => payloads.b.push(payload));
  await flush();
  await api.eventStreamReady("terminal-output-b");
  expect(gateway.filterCalls).toEqual([]);
  expect(gateway.streams).toHaveLength(2);
  expect(gateway.streams[0]!.signal.aborted).toBe(true);
  expect(gateway.streams[1]!.events).toEqual(["terminal-output-a", "terminal-output-b"]);
  // The terminal already connected missed output during the swap.
  expect(desyncs(payloads.a)).toBe(1);
  expect(desyncs(payloads.b)).toBe(0);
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
