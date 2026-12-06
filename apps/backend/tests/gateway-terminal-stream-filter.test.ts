/**
 * `set_terminal_stream_events` through the real gateway (efficiency finding
 * G-2): a terminal-only stream announces its id, and a call made with the
 * credential that opened it replaces the stream's filter without closing it.
 */
import { describe, expect, mock, test } from "bun:test";
import type { SetTerminalStreamEventsResult } from "@orkestrator/protocol/gateway-event-stream";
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
});
