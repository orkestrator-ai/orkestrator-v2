/**
 * Desktop invoke timing (`invoke.slow`): the request rewrite from
 * `response.json()` to `text()` plus `JSON.parse` keeps every answer it gave
 * before, a failed body transfer is charged to the body rather than to
 * parsing, and a slow call is labelled with its scope and only a command the
 * backend answered.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { BackendHttpClient } from "../electron/backend-process";

const originalFetch = globalThis.fetch;
let now = 0;
let clock: ReturnType<typeof spyOn>;
let logs: LogCapture;
beforeEach(() => {
  now = 5_000;
  clock = spyOn(performance, "now").mockImplementation(() => now);
  logs = captureLogs();
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  logs.restore();
  clock.mockRestore();
});
function stubFetch(implementation: (body: Record<string, unknown>) => Promise<Response>) {
  const seen: Record<string, unknown>[] = [];
  globalThis.fetch = Object.assign(
    mock(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      return implementation(body);
    }),
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
  return seen;
}
const client = () => new BackendHttpClient("http://127.0.0.1:1/", "test-token-123456");
const slowLines = () => logs.records().filter((r) => r.event === "invoke.slow");
const openId = "0e9c1d7a-3b5f-4a2c-8d6e-1f2a3b4c5d6e";

test("malformed JSON on success still fails, and on an error status still reads as no payload", async () => {
  stubFetch(async () => new Response("{not json", { status: 200 }));
  await expect(client().invoke("get_config")).rejects.toThrow(
    "Backend command returned malformed JSON",
  );
  stubFetch(async () => new Response("<html>", { status: 502 }));
  await expect(client().invoke("get_config")).rejects.toThrow(
    "Backend request failed with HTTP 502",
  );
  stubFetch(async () => Response.json({ error: "command failed" }, { status: 500 }));
  await expect(client().invoke("get_config")).rejects.toThrow("command failed");
});

test("a rejected fetch (an abort) propagates unchanged", async () => {
  const abort = new DOMException("The operation was aborted.", "AbortError");
  stubFetch(async () => {
    throw abort;
  });
  await expect(client().invoke("get_config")).rejects.toBe(abort);
});

test("an interrupted body is charged to the body phase, never to parsing", async () => {
  stubFetch(async () => {
    now += 10;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // After the headers: the transfer stalls, then the socket drops.
        await Bun.sleep(1);
        now += 200;
        controller.error(new Error("socket hang up"));
      },
    });
    return new Response(body, { status: 200 });
  });
  await expect(
    client().invoke("get_pane_layout", {}, { envelope: { openId, leafRoute: "relay" } }),
  ).rejects.toThrow("Backend command returned malformed JSON");
  const fields = slowLines()[0]?.fields;
  expect(fields).toMatchObject({
    command: "get_pane_layout",
    openId,
    scope: "relay",
    outcome: "body-failed",
    headersMs: 10,
    bodyMs: 200,
  });
  expect(fields?.parseMs).toBeUndefined();
});

test("a slow answered call names its command and scope, and sends the open ID", async () => {
  const seen = stubFetch(async () => {
    now += 300;
    return Response.json({ result: { ok: true } });
  });
  await expect(
    client().invoke("list_kanban_boards", {}, { envelope: { openId, leafRoute: "direct" } }),
  ).resolves.toEqual({ ok: true });
  expect(seen[0]).toMatchObject({ command: "list_kanban_boards", openId });
  expect(seen[0]).not.toHaveProperty("leafRoute");
  expect(slowLines()[0]?.fields).toMatchObject({
    command: "list_kanban_boards",
    scope: "direct",
    outcome: "answered",
    headersMs: 300,
    bodyMs: 0,
    parseMs: 0,
  });
});

test("without an open ID a slow call carries only its total, and a refused name is not a label", async () => {
  stubFetch(async () => {
    now += 400;
    return Response.json({ error: "Unknown command" }, { status: 500 });
  });
  await expect(client().invoke("private_made_up_command")).rejects.toThrow("Unknown command");
  const fields = slowLines()[0]?.fields;
  expect(fields).toMatchObject({ scope: "command", outcome: "answered", durationMs: 400 });
  expect(fields?.command).toBeUndefined();
  expect(fields?.headersMs).toBeUndefined();
  expect(fields?.bodyMs).toBeUndefined();
  expect(JSON.stringify(logs.records())).not.toContain("private_made_up_command");
});

test("a fast call reads the clock only twice", async () => {
  stubFetch(async () => Response.json({ result: 1 }));
  const before = clock.mock.calls.length;
  await client().invoke("get_projects");
  expect(clock.mock.calls.length - before).toBe(2);
  expect(slowLines()).toHaveLength(0);
});
