import { describe, expect, test } from "bun:test";
import {
  GATEWAY_CONNECTED_EVENT,
  GATEWAY_CURSOR_EVENT,
  GATEWAY_RECONCILE_REQUIRED_EVENT,
  GATEWAY_TERMINAL_STREAM_EVENT,
  GatewayEventFrameTooLargeError,
  GatewayEventStreamState,
  gatewayPayloadJson,
  isGatewayTransportEvent,
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  parseGatewayEventData,
  parseSseBlock,
  readSseStream,
  SseFrameDecoder,
  serializedJsonOf,
  withSerializedJson,
  type SseFrame,
} from "./gateway-event-stream";
import { PUSH_STREAM_STATE_EVENT } from "./push-events";

const envelope = (event: string, payload: unknown = null) => JSON.stringify({ event, payload });

function streamOf(chunks: Array<string | Uint8Array>, onCancel?: () => void) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("SSE framing", () => {
  test("takes the last id line and joins multi-line data", () => {
    expect(parseSseBlock("id: a:1\nid: a:2\ndata: one\ndata:two")).toEqual({
      id: "a:2",
      data: "one\ntwo",
    });
    expect(parseSseBlock(": comment")).toEqual({ id: null, data: null });
    expect(parseSseBlock("id: a:3")).toEqual({ id: "a:3", data: null });
  });

  test("parses every frame shape exactly as the split-and-join parser did (G-9)", () => {
    // The implementation before G-9, kept as the reference.
    const reference = (block: string): SseFrame => {
      const lines = block.split(/\r?\n/);
      const idLine = lines.findLast((line) => line.startsWith("id:"));
      const eventLine = lines.findLast((line) => line.startsWith("event:"));
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      const event = eventLine?.slice(6).trimStart();
      return {
        data: data || null,
        id: idLine ? idLine.slice(3).trimStart() : null,
        ...(event ? { event } : {}),
      };
    };
    const blocks = [
      // Single line.
      `data: ${envelope("terminal-output-a", { text: "x" })}`,
      "data:no-space",
      "data:",
      "data:    padded",
      "data: trailing\r",
      "id: 7",
      "event: named",
      "event:",
      // Multi-line.
      `id: g:1\ndata: ${envelope("a")}`,
      "id: a:1\r\nid: a:2\r\ndata: one\r\ndata:two",
      "event: one\nevent: session.idle\nid: 4\ndata: {}",
      "data: one\n\ndata: two\n",
      "data: a\r\r\ndata: b",
      "data: first\n: comment\ndata: second\nretry: 10",
      "\ndata: after-blank",
      "data: x\n",
      "data:\ndata:",
      // Comment-only.
      ": connected",
      ": keepalive\n: second",
      ": compression-priming\r\n",
      // Empty.
      "",
      "\n",
      "\r\n",
      "\n\n",
      "   ",
    ];
    for (const block of blocks) expect(parseSseBlock(block)).toEqual(reference(block));
  });

  test("keeps a named event, last line winning", () => {
    expect(parseSseBlock("event: one\nevent: session.idle\nid: 4\ndata: {}")).toEqual({
      id: "4",
      data: "{}",
      event: "session.idle",
    });
  });

  test("reassembles frames split across chunks, including CRLF boundaries", () => {
    const decoder = new SseFrameDecoder();
    expect(decoder.push('data: {"event":"a"')).toEqual([]);
    expect(decoder.push(',"payload":1}\r\n\r\ndata: x\n')).toEqual([
      { id: null, data: '{"event":"a","payload":1}' },
    ]);
    expect(decoder.push("\n")).toEqual([{ id: null, data: "x" }]);
  });

  test("refuses a frame over the byte bound whether or not it was terminated", () => {
    // Three UTF-8 bytes per character: within the limit by length, over it by bytes.
    expect(() => new SseFrameDecoder(8).push("data: €€\n\n")).toThrow(
      GatewayEventFrameTooLargeError,
    );
    expect(() => new SseFrameDecoder(8).push("data: unterminated")).toThrow(
      GatewayEventFrameTooLargeError,
    );
    expect(new SseFrameDecoder(8).push("data: ab\n\n")).toEqual([{ id: null, data: "ab" }]);
  });

  test("counts a surrogate pair as four bytes", () => {
    expect(() => new SseFrameDecoder(9).push("data: 😀\n\n")).toThrow(
      GatewayEventFrameTooLargeError,
    );
    expect(new SseFrameDecoder(10).push("data: 😀\n\n")).toEqual([{ id: null, data: "😀" }]);
  });

  test("frames are the same however the stream is cut into chunks", () => {
    const stream =
      'id: 1\ndata: {"a":1}\n\nid: 2\r\ndata: é😀\r\n\r\n: keepalive\n\n' +
      "data: one\r\n\ndata: two\n\r\ndata: tail\n\n";
    const whole = new SseFrameDecoder().push(stream);
    expect(whole.map((frame) => frame.data)).toEqual([
      '{"a":1}',
      "é😀",
      null,
      "one",
      "two",
      "tail",
    ]);
    for (let size = 1; size <= stream.length; size += 1) {
      const decoder = new SseFrameDecoder();
      const frames: SseFrame[] = [];
      for (let start = 0; start < stream.length; start += size) {
        frames.push(...decoder.push(stream.slice(start, start + size)));
      }
      expect(frames).toEqual(whole);
    }
    for (let split = 0; split <= stream.length; split += 1) {
      const decoder = new SseFrameDecoder();
      expect([
        ...decoder.push(stream.slice(0, split)),
        ...decoder.push(stream.slice(split)),
      ]).toEqual(whole);
    }
  });

  test("the byte bound holds across chunks and resets after each frame", () => {
    const decoder = new SseFrameDecoder(10);
    expect(decoder.push("data: ab")).toEqual([]);
    expect(decoder.push("\n\n")).toEqual([{ id: null, data: "ab" }]);
    expect(decoder.push("data: cd")).toEqual([]);
    expect(decoder.push("\n\n")).toEqual([{ id: null, data: "cd" }]);
    const overflowing = new SseFrameDecoder(10);
    expect(overflowing.push("data: abcd")).toEqual([]);
    expect(() => overflowing.push("e")).toThrow(GatewayEventFrameTooLargeError);
  });

  test("a surrogate pair split between chunks still counts as four bytes", () => {
    const decoder = new SseFrameDecoder(10);
    expect(decoder.push("data: \ud83d")).toEqual([]);
    expect(decoder.push("\ude00")).toEqual([]);
    expect(decoder.push("\n\n")).toEqual([{ id: null, data: "😀" }]);
  });

  test("a frame much larger than its chunks decodes whole", () => {
    const decoder = new SseFrameDecoder();
    const data = "x".repeat(1_024);
    for (let index = 0; index < 2_048; index += 1) {
      expect(decoder.push(index === 0 ? `data: ${data}` : data)).toEqual([]);
    }
    const [frame] = decoder.push("\n\n");
    expect(frame?.data?.length).toBe(1_024 * 2_048);
  });

  test("reads a body to its end, decoding characters split across chunks", async () => {
    const bytes = new TextEncoder().encode(`data: ${envelope("é")}\n\n`);
    const frames: Array<string | null> = [];
    await readSseStream(
      streamOf([bytes.slice(0, 20), bytes.slice(20)]),
      new AbortController().signal,
      (frame) => frames.push(frame.data),
    );
    expect(frames).toEqual([envelope("é")]);
  });

  test("cancels a still-open body when a frame is too large", async () => {
    let cancelled = false;
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: 0123456789"));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readSseStream(open, new AbortController().signal, () => undefined, 8),
    ).rejects.toThrow(GatewayEventFrameTooLargeError);
    expect(cancelled).toBe(true);
  });

  test("stops delivering frames once aborted", async () => {
    const controller = new AbortController();
    const seen: Array<string | null> = [];
    await readSseStream(streamOf(["data: a\n\ndata: b\n\n"]), controller.signal, (frame) => {
      seen.push(frame.data);
      controller.abort();
    });
    expect(seen).toEqual(["a"]);
  });

  test("an abort ends a read waiting on a silent connection", async () => {
    const controller = new AbortController();
    // Opens and then never sends or closes, as a half-open route does.
    const silent = new ReadableStream<Uint8Array>({ start() {} });
    const reading = readSseStream(silent, controller.signal, () => undefined);
    setTimeout(() => controller.abort(), 5);
    await reading;
  });

  test("reports every chunk, keepalive comments included", async () => {
    let chunks = 0;
    await readSseStream(
      streamOf([": keepalive\n\n", "data: a\n\n"]),
      new AbortController().signal,
      () => undefined,
      undefined,
      () => chunks++,
    );
    expect(chunks).toBeGreaterThanOrEqual(2);
  });
});

describe("gateway event envelopes", () => {
  test("accepts only object envelopes with a string event", () => {
    expect(parseGatewayEventData(envelope("x", 1))).toEqual({ event: "x", payload: 1 });
    expect(parseGatewayEventData("{not json")).toBeNull();
    expect(parseGatewayEventData("null")).toBeNull();
    expect(parseGatewayEventData(JSON.stringify({ event: 1 }))).toBeNull();
  });

  test("identifies every transport-only event", () => {
    for (const event of [
      GATEWAY_CONNECTED_EVENT,
      GATEWAY_RECONCILE_REQUIRED_EVENT,
      GATEWAY_CURSOR_EVENT,
      GATEWAY_TERMINAL_STREAM_EVENT,
      NATIVE_EVENT_STREAM_CONNECTED_EVENT,
    ]) {
      expect(isGatewayTransportEvent(event)).toBe(true);
    }
    expect(isGatewayTransportEvent("environment-updated")).toBe(false);
  });
});

describe("GatewayEventStreamState", () => {
  const connected = (status: unknown) => envelope(GATEWAY_CONNECTED_EVENT, { status });
  /** A connected frame from a backend that offers no push. */
  const NO_PUSH = { connected: { push: null } };

  test("reports the connection's push offer", () => {
    const state = new GatewayEventStreamState();
    const offer = { versions: [1], streamId: "stream-aaaaaaaaaaaaaaaa" };
    expect(
      state.accept(
        envelope(GATEWAY_CONNECTED_EVENT, { status: "fresh", push: offer }),
        "gen00001:0",
      ),
    ).toEqual({ kind: "resync", connected: { push: offer } });
    expect(
      state.accept(envelope(GATEWAY_CONNECTED_EVENT, { status: "caught-up", push: offer }), null),
    ).toEqual({ kind: "control", connected: { push: offer } });
  });

  test("never lets a server frame impersonate the push stream state", () => {
    const state = new GatewayEventStreamState();
    expect(state.accept(envelope(PUSH_STREAM_STATE_EVENT, { state: "connected" }), null)).toEqual({
      kind: "control",
    });
    expect(isGatewayTransportEvent(PUSH_STREAM_STATE_EVENT)).toBe(true);
  });

  test("resyncs once for the first fresh connection, not for replayed reconnects", () => {
    const state = new GatewayEventStreamState();
    expect(state.accept(connected("fresh"), "gen00001:0")).toEqual({ kind: "resync", ...NO_PUSH });
    expect(state.accept(envelope("changed", 1), "gen00001:1")).toEqual({
      kind: "event",
      event: "changed",
      payload: 1,
    });
    expect(state.accept(connected("replayed"), "gen00001:1")).toEqual({
      kind: "control",
      ...NO_PUSH,
    });
    expect(state.accept(connected("caught-up"), "gen00001:1")).toEqual({
      kind: "control",
      ...NO_PUSH,
    });
    // A later "fresh" is impossible once a cursor exists, but must not re-announce.
    expect(state.accept(connected("fresh"), "gen00001:1")).toEqual({ kind: "control", ...NO_PUSH });
    expect(state.cursor).toBe("gen00001:1");
  });

  test("resyncs for every explicit reconciliation", () => {
    const state = new GatewayEventStreamState();
    const reconcile = envelope(GATEWAY_RECONCILE_REQUIRED_EVENT, { reason: "cursor-expired" });
    expect(state.accept(connected("reconcile"), "gen00001:4")).toEqual({
      kind: "control",
      ...NO_PUSH,
    });
    expect(state.accept(reconcile, "gen00002:9")).toEqual({ kind: "resync" });
    expect(state.accept(reconcile, "gen00002:9")).toEqual({ kind: "resync" });
    // Reconciliation counts as the first announcement.
    expect(state.accept(connected("fresh"), "gen00002:9")).toEqual({ kind: "control", ...NO_PUSH });
    expect(state.cursor).toBe("gen00002:9");
  });

  test("ignores missing and malformed connected statuses", () => {
    const state = new GatewayEventStreamState();
    expect(state.accept(envelope(GATEWAY_CONNECTED_EVENT), null)).toEqual({
      kind: "control",
      ...NO_PUSH,
    });
    expect(state.accept(connected(7), null)).toEqual({ kind: "control", ...NO_PUSH });
    expect(state.accept(connected("fresh"), null)).toEqual({ kind: "resync", ...NO_PUSH });
  });

  test("advances the cursor from cursor frames without delivering them", () => {
    const state = new GatewayEventStreamState();
    expect(state.accept(envelope(GATEWAY_CURSOR_EVENT), "gen00001:7")).toEqual({
      kind: "control",
    });
    expect(state.cursor).toBe("gen00001:7");
  });

  test("never lets a server frame impersonate the transport", () => {
    const state = new GatewayEventStreamState();
    expect(state.accept(envelope(NATIVE_EVENT_STREAM_CONNECTED_EVENT), "gen00001:1")).toEqual({
      kind: "control",
    });
  });

  test("keeps the cursor for empty ids and malformed frames", () => {
    const state = new GatewayEventStreamState();
    state.accept(envelope("a"), "gen00001:3");
    expect(state.accept(envelope("b"), "")).toMatchObject({ kind: "event" });
    expect(state.accept("{bad", "gen00001:99")).toEqual({ kind: "malformed" });
    expect(state.cursor).toBe("gen00001:3");
  });
});

describe("payload text for a relay that forwards it unchanged (G-11)", () => {
  const sliced = (data: string) => gatewayPayloadJson(data, JSON.parse(data));

  test("slices the payload out of a gateway-written frame, byte for byte", () => {
    for (const payload of [
      { resource: "environment", id: "e1", revision: 3 },
      [1, "two", { three: null }],
      'text with "quotes", {braces}, [brackets], \\ and \u00e9',
      0,
      false,
      null,
    ]) {
      const data = envelope("resource-changed", payload);
      const text = sliced(data);
      expect(text).toBe(JSON.stringify(payload));
      expect(JSON.parse(text!)).toEqual(payload);
    }
  });

  test("a frame of any other shape has no slice, so the relay serialises it", () => {
    for (const data of [
      // Another key order, a third key, whitespace and an escaped key name.
      '{"payload":1,"event":"x"}',
      '{"event":"x","payload":1,"nodeId":"other"}',
      '{ "event":"x","payload":1}',
      '{"ev\\u0065nt":"x","payload":1}',
      // An earlier event key that the later one overrides.
      '{"event":"a","payload":1,"event":"b"}',
      // No payload at all.
      '{"event":"x"}',
    ]) {
      expect([data, sliced(data)]).toEqual([data, undefined]);
    }
  });

  test("repeated envelope keys have no raw payload slice", () => {
    for (const data of [
      '{"event":"x","payload":1,"payload":{"kept":true}}',
      '{"event":"x","payload":[],"payl\\u006fad":true}',
      '{"event":"x","payload":{"nested":true},"event":"x"}',
    ]) {
      expect(sliced(data)).toBeUndefined();
    }
  });

  test("the stream state hands the slice back only when asked to", () => {
    const data = envelope("resource-changed", { id: "e1" });
    expect(new GatewayEventStreamState().accept(data, "g:1")).toEqual({
      kind: "event",
      event: "resource-changed",
      payload: { id: "e1" },
    });
    expect(new GatewayEventStreamState({ payloadJson: true }).accept(data, "g:1")).toEqual({
      kind: "event",
      event: "resource-changed",
      payload: { id: "e1" },
      payloadJson: '{"id":"e1"}',
    });
    const formatted = '{"event":"updated","payload":{"id":"e1",\n"ready":true}}';
    expect(new GatewayEventStreamState({ payloadJson: true }).accept(formatted, "g:2")).toEqual({
      kind: "event",
      event: "updated",
      payload: { id: "e1", ready: true },
    });
  });

  test("remembered JSON belongs to the object it was given for", () => {
    const value = withSerializedJson({ a: 1 }, '{"a":1}');
    expect(serializedJsonOf(value)).toBe('{"a":1}');
    expect(serializedJsonOf({ a: 1 })).toBeUndefined();
    expect(serializedJsonOf("text")).toBeUndefined();
    expect(serializedJsonOf(null)).toBeUndefined();
  });
});
