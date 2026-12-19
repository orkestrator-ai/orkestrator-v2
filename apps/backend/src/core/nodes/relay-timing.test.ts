import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  relayOverflowed,
  relayPiped,
  relayTiming,
  relayUpstreamFailed,
  startRelayTiming,
} from "./relay-timing.js";

let now = 0;
let clock: ReturnType<typeof spyOn>;
let logs: LogCapture;
beforeEach(() => {
  now = 10_000;
  clock = spyOn(performance, "now").mockImplementation(() => now);
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
  clock.mockRestore();
});

function fakeResponse(statusCode = 200) {
  const response = new EventEmitter() as EventEmitter & {
    statusCode: number;
    writableFinished: boolean;
  };
  response.statusCode = statusCode;
  response.writableFinished = false;
  return response;
}
const asResponse = (r: ReturnType<typeof fakeResponse>) => r as unknown as ServerResponse;
// The relay aborts its signal when the response closes.
const closes = new WeakMap<object, AbortController>();
function closeOf(r: ReturnType<typeof fakeResponse>) {
  let controller = closes.get(r);
  if (!controller) {
    controller = new AbortController();
    closes.set(r, controller);
  }
  return controller;
}
function start(
  r: ReturnType<typeof fakeResponse>,
  entries: { command: string; openId?: string }[],
) {
  startRelayTiming(asResponse(r), entries, closeOf(r).signal);
}
function close(r: ReturnType<typeof fakeResponse>) {
  closeOf(r).abort();
}
function finish(r: ReturnType<typeof fakeResponse>) {
  r.writableFinished = true;
  r.emit("finish");
  close(r);
}
const relayLines = () => logs.records().filter((r) => r.event === "relay.slow");
// Each case uses its own command so per-minute folding cannot hide a line.
const openId = "6f1b7c2e-8f0a-4b1d-9c3e-2a4b5c6d7e8f";

test("a failed upstream fetch charges its wait to the upstream hop", () => {
  const response = fakeResponse(502);
  start(response, [{ command: "get_config", openId }]);
  now += 200;
  relayUpstreamFailed(asResponse(response));
  now += 2;
  finish(response);
  expect(relayLines()).toHaveLength(1);
  const fields = relayLines()[0]!.fields!;
  expect(fields).toMatchObject({
    command: "get_config",
    openId,
    outcome: "upstream-failed",
    upstreamMs: 200,
    writeMs: 2,
  });
  // Nothing was buffered or encoded: those fields are absent, not zero.
  expect(fields.bufferMs).toBeUndefined();
  expect(fields.bufferedBytes).toBeUndefined();
  expect(fields.coding).toBeUndefined();
  expect(fields.noSlot).toBeUndefined();
});

test("an overflowed body reports the held prefix and its holding time", () => {
  const response = fakeResponse();
  start(response, [{ command: "get_projects" }]);
  now += 10;
  relayTiming(asResponse(response))!.headersAt = now;
  now += 120;
  relayOverflowed(asResponse(response), 4096);
  now += 70;
  finish(response);
  expect(relayLines()[0]?.fields).toMatchObject({
    outcome: "answered",
    mode: "overflow",
    upstreamMs: 10,
    bufferMs: 120,
    bufferedBytes: 4096,
    encodeMs: 0,
    writeMs: 70,
    coding: "identity",
  });
});

test("the plain pipe reports identity without invented buffer measurements", () => {
  const response = fakeResponse();
  start(response, [{ command: "get_environments" }]);
  now += 40;
  relayTiming(asResponse(response))!.headersAt = now;
  relayPiped(asResponse(response));
  now += 160;
  finish(response);
  const fields = relayLines()[0]!.fields!;
  expect(fields).toMatchObject({ mode: "pipe", coding: "identity", upstreamMs: 40, writeMs: 160 });
  expect(fields.bufferMs).toBeUndefined();
  expect(fields.encodeMs).toBeUndefined();
  expect(fields.bufferedBytes).toBeUndefined();
});

test("a slow relay whose client disconnects is still recorded, once", () => {
  const response = fakeResponse();
  start(response, [{ command: "get_pane_layout" }]);
  now += 30;
  relayTiming(asResponse(response))!.headersAt = now;
  now += 300;
  close(response);
  close(response);
  expect(relayLines()).toHaveLength(1);
  expect(relayLines()[0]?.fields).toMatchObject({ outcome: "aborted", upstreamMs: 30 });
});

test("a single answered command outside the read list is named; a batch is not", () => {
  const single = fakeResponse(200);
  start(single, [{ command: "list_kanban_boards" }]);
  now += 200;
  finish(single);
  const refused = fakeResponse(500);
  start(refused, [{ command: "made_up_command" }]);
  now += 200;
  finish(refused);
  const batch = fakeResponse(200);
  start(batch, [{ command: "get_git_status" }, { command: "get_native_agent_message_page" }]);
  now += 200;
  finish(batch);
  const commands = relayLines().map((r) => r.fields?.command);
  expect(commands).toContain("list_kanban_boards");
  expect(commands).not.toContain("made_up_command");
  expect(commands).not.toContain("get_git_status");
  // The read-list entry keeps its name; the other shares the unnamed bucket.
  expect(relayLines().find((r) => r.fields?.batch === 2)?.fields?.command).toBe(
    "get_native_agent_message_page",
  );
});

test("a fast relay is counted without a line", () => {
  const response = fakeResponse();
  start(response, [{ command: "get_sessions_by_environment" }]);
  now += 20;
  finish(response);
  expect(relayLines()).toHaveLength(0);
});
