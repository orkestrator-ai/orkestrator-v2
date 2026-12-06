/**
 * `set_terminal_stream_events` through the real gateway (efficiency finding
 * G-2): a terminal-only stream announces its id, and a call made with the
 * credential that opened it replaces the stream's filter without closing it.
 */
import { describe, expect, mock, test } from "bun:test";
import type { SetTerminalStreamEventsResult } from "@orkestrator/protocol/gateway-event-stream";
import { eventSink } from "../src/core/backend-emit.js";
import { TerminalRuntime } from "../src/core/terminals/runtime.js";
import { SSE_CLIENT_SOFT_BUFFER_BYTES } from "../src/gateway-internals.js";
import { registryCommandAccess } from "../src/core/nodes/workspace-grant-test-support.js";
import {
  eventFrames,
  openEventStream,
  requestUrl,
  startGateway,
  waitUntil,
} from "./gateway-test-harness.js";

const TERMINAL_STREAM = "?excludeEvents=terminal-output-&includeEventsExact=1&includeEvents=";

async function setEvents(
  info: { url: string; token: string },
  args: Record<string, unknown>,
  token = info.token,
): Promise<SetTerminalStreamEventsResult> {
  const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ command: "set_terminal_stream_events", args }),
  });
  expect(response.status).toBe(200);
  return (response.json() as { result: SetTerminalStreamEventsResult }).result;
}

function announcedStreamId(received: string): string {
  const frame = eventFrames(received, "gateway.terminal-stream")[0]!;
  const data = /^data: (.+)$/m.exec(frame)![1]!;
  return (JSON.parse(data) as { payload: { streamId: string } }).payload.streamId;
}

function outputFrames(received: string, event: string): number {
  return eventFrames(received, event).length;
}

describe("gateway terminal stream filter", () => {
  test("widens and narrows an open terminal stream in place", async () => {
    const invoke = mock(async () => null);
    const { gateway, info } = await startGateway({
      backend: { invoke, commandAccess: registryCommandAccess },
    });
    const stream = await openEventStream(gateway, info, `${TERMINAL_STREAM}terminal-output-a`);
    await waitUntil(
      () => stream.received().includes("gateway.terminal-stream"),
      "no terminal stream id",
    );
    const streamId = announcedStreamId(stream.received());

    gateway.emit("terminal-output-b", { text: "before" });
    expect(
      await setEvents(info, {
        streamId,
        revision: 1,
        events: ["terminal-output-a", "terminal-output-b"],
      }),
    ).toEqual({ status: "applied" });
    // Answered by the gateway, not the registry.
    expect(invoke).not.toHaveBeenCalled();
    // The change took effect before the answer: the very next event arrives.
    gateway.emit("terminal-output-b", { text: "after" });
    gateway.emit("terminal-output-a", { text: "a" });
    await waitUntil(
      () => outputFrames(stream.received(), "terminal-output-a") === 1,
      "terminal a not delivered",
    );
    const bFrames = eventFrames(stream.received(), "terminal-output-b");
    expect(bFrames).toHaveLength(1);
    expect(bFrames[0]).toContain('"after"');

    // A reordered, older change is not applied.
    expect(await setEvents(info, { streamId, revision: 1, events: ["terminal-output-a"] })).toEqual(
      { status: "stale" },
    );

    expect(await setEvents(info, { streamId, revision: 2, events: ["terminal-output-b"] })).toEqual(
      { status: "applied" },
    );
    gateway.emit("terminal-output-a", { text: "dropped" });
    gateway.emit("terminal-output-b", { text: "kept" });
    await waitUntil(
      () => outputFrames(stream.received(), "terminal-output-b") === 2,
      "terminal b not delivered after narrowing",
    );
    expect(outputFrames(stream.received(), "terminal-output-a")).toBe(1);
    expect(stream.aborted()).toBe(false);
    stream.close();
  });

  test("refuses an unknown stream and a filter that leaves the terminal namespace", async () => {
    const { gateway, info } = await startGateway();
    const stream = await openEventStream(gateway, info, `${TERMINAL_STREAM}terminal-output-a`);
    await waitUntil(
      () => stream.received().includes("gateway.terminal-stream"),
      "no terminal stream id",
    );
    const streamId = announcedStreamId(stream.received());

    expect(
      await setEvents(info, {
        streamId: "not-a-stream",
        revision: 1,
        events: ["terminal-output-a"],
      }),
    ).toEqual({ status: "refused", reason: "unknown-stream" });
    for (const events of [[], ["environment-"], ["terminal-output-"], "terminal-output-a"]) {
      expect(await setEvents(info, { streamId, revision: 1, events })).toEqual({
        status: "refused",
        reason: "invalid",
      });
    }
    gateway.emit("environment-renamed", { id: "x" });
    gateway.emit("terminal-output-a", { text: "still" });
    await waitUntil(
      () => outputFrames(stream.received(), "terminal-output-a") === 1,
      "terminal a not delivered",
    );
    expect(stream.received()).not.toContain("environment-renamed");
    stream.close();
  });

  test("the main stream announces no terminal stream id", async () => {
    const { gateway, info } = await startGateway();
    const stream = await openEventStream(gateway, info, "?excludeEvents=terminal-output-");
    await waitUntil(() => stream.received().includes("gateway.connected"), "no connected frame");
    expect(stream.received()).not.toContain("gateway.terminal-stream");
    stream.close();
  });

  test("refuses a valid workspace credential that does not own the stream", async () => {
    const grant = "okg_window.second-credential";
    const { gateway, info } = await startGateway({
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => undefined,
        authenticateGrant: (token) => (token === grant ? Date.now() + 60_000 : null),
      },
    });
    const owned = await openEventStream(gateway, info, `${TERMINAL_STREAM}terminal-output-a`);
    const grantStream = await openEventStream(
      gateway,
      { ...info, token: grant },
      `${TERMINAL_STREAM}terminal-output-a`,
    );
    const args = { revision: 1, events: ["terminal-output-b"] };
    const streamId = announcedStreamId(owned.received());
    expect(await setEvents(info, { ...args, streamId }, grant)).toEqual({
      status: "refused",
      reason: "unknown-stream",
    });
    expect(
      await setEvents(
        info,
        { ...args, streamId: announcedStreamId(grantStream.received()) },
        grant,
      ),
    ).toEqual({ status: "applied" });
    expect(await setEvents(info, { ...args, streamId })).toEqual({ status: "applied" });
    owned.close();
    grantStream.close();
  });

  test("drops recovery for excluded prefix matches and keeps recovery for surviving matches", async () => {
    const { gateway, info } = await startGateway();
    const stream = await openEventStream(
      gateway,
      info,
      "?excludeEvents=terminal-output-&includeEvents=terminal-output-a%2Cterminal-output-b",
    );
    const writer = stream.response;
    let queuedBytes = SSE_CLIENT_SOFT_BUFFER_BYTES;
    Object.defineProperty(writer, "writableLength", { get: () => queuedBytes });
    gateway.emit("terminal-output-a-child", { text: "dropped" });
    gateway.emit("terminal-output-b-child", { text: "dropped" });

    expect(
      await setEvents(info, {
        streamId: announcedStreamId(stream.received()),
        revision: 1,
        events: ["terminal-output-b"],
      }),
    ).toEqual({ status: "applied" });
    queuedBytes = 0;
    gateway.emit("terminal-output-b-child", { text: "delivered" });
    await waitUntil(() => stream.received().includes("delivered"), "no post-drain output");
    expect(eventFrames(stream.received(), "terminal-output-b-child")[0]).toContain(
      '"desynced":true',
    );
    expect(eventFrames(stream.received(), "terminal-output-a-child")).toEqual([]);
    stream.close();
  });

  test("writes multibyte PTY output exactly at the byte limit and drops it one byte over", async () => {
    const { gateway, info } = await startGateway();
    const event = "terminal-output-a";
    const stream = await openEventStream(gateway, info, `${TERMINAL_STREAM}${event}`);
    const runtime = new TerminalRuntime();
    try {
      // The final incomplete UTF-8 character becomes a three-byte replacement.
      const chunk = Buffer.concat([Buffer.from("héllo 😀"), Buffer.from([0xe2])]);
      const payload = { text: chunk.toString("utf8"), revision: 1, generation: 1 };
      const frame = `data: ${JSON.stringify({ event, payload })}\n\n`;
      let queuedBytes = SSE_CLIENT_SOFT_BUFFER_BYTES - Buffer.byteLength(frame);
      Object.defineProperty(stream.response, "writableLength", { get: () => queuedBytes });
      const emit = eventSink((name, data) => gateway.emit(name, data));
      const send = () => runtime.emitOutput("a", chunk, emit);
      send();
      await waitUntil(() => outputFrames(stream.received(), event) === 1, "frame at limit lost");
      expect(eventFrames(stream.received(), event)).toEqual([frame]);

      queuedBytes += 1;
      send();
      queuedBytes = 0;
      send();
      await waitUntil(() => outputFrames(stream.received(), event) >= 3, "no recovery and output");
      const frames = eventFrames(stream.received(), event);
      expect(frames).toHaveLength(3);
      expect(frames[1]).toContain('"desynced":true');
      expect(frames[2]).toContain('"revision":3');
    } finally {
      runtime.shutdown();
      await runtime.history.settled();
      stream.close();
    }
  });
});
