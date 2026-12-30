import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  codexHome,
  harness,
  type Harness,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import {
  hydrateMessagesFromPersistedSession,
  invalidateTranscriptCatalogCache,
} from "./history/rollout.js";
import type { NormalizedPart } from "./messages/types.js";
import { clearTranscriptCache } from "./transcript-cache.js";

useRuntimeHarness();

jest.setTimeout(30_000);

/**
 * An interrupted turn ends with one status row naming who stopped it (the
 * shared `NativeAgentInterruption`), live and on a reload, with the same
 * words both times.
 */
afterEach(() => {
  invalidateTranscriptCatalogCache();
  clearTranscriptCache();
});

async function startTurn(): Promise<{ h: Harness; sessionId: string }> {
  const h = await harness();
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  h.child().notify("item/completed", {
    threadId: "thread-1",
    turnId: "turn-1",
    item: { id: "m1", type: "agentMessage", text: "Working on it", phase: "commentary" },
  });
  await h.drain();
  return { h, sessionId };
}

function interrupted(h: Harness): void {
  h.child().notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: "turn-1", status: "interrupted" },
  });
}

async function statusParts(h: Harness, sessionId: string): Promise<NormalizedPart[]> {
  const messages = (await h.runtime.getMessages(sessionId)) ?? [];
  return messages.flatMap((message) => message.parts).filter((part) => part.type === "status");
}

describe("interruption rows", () => {
  test("the user's Stop ends the turn with one 'Interrupted by user' row", async () => {
    const { h, sessionId } = await startTurn();
    await h.runtime.abort(sessionId);
    interrupted(h);
    await h.drain();
    expect(await statusParts(h, sessionId)).toEqual([
      {
        type: "status",
        content: "Interrupted by user",
        severity: "info",
        interruption: { source: "user" },
      },
    ]);
  });

  test("a turn app-server ended interrupted on its own says the provider stopped it", async () => {
    const { h, sessionId } = await startTurn();
    interrupted(h);
    await h.drain();
    expect(await statusParts(h, sessionId)).toEqual([
      {
        type: "status",
        content: "Stopped by the provider",
        severity: "info",
        interruption: { source: "provider" },
      },
    ]);
  });

  test("a completed turn writes no interruption row", async () => {
    const { h, sessionId } = await startTurn();
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await h.drain();
    expect(await statusParts(h, sessionId)).toEqual([]);
  });
});

describe("interruption rows on a reload", () => {
  function writeAbortedRollout(threadId: string, reasons: string[]): void {
    const root = join(codexHome, "sessions", "2026", "12", "03");
    mkdirSync(root, { recursive: true });
    const at = "2026-12-03T10:00:00.000Z";
    const records: object[] = [
      { timestamp: at, type: "session_meta", payload: { id: threadId, timestamp: at } },
    ];
    reasons.forEach((reason, index) => {
      const turnId = `turn-${index}`;
      records.push(
        { timestamp: at, type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        {
          timestamp: at,
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `prompt ${index}` }],
          },
        },
        {
          timestamp: at,
          type: "event_msg",
          payload: { type: "turn_aborted", turn_id: turnId, reason },
        },
      );
    });
    writeFileSync(
      join(root, `rollout-2026-12-03T10-00-00-${threadId}.jsonl`),
      records.map((record) => `${JSON.stringify(record)}\n`).join(""),
    );
  }

  test("turn_aborted's reason decides who stopped the turn", async () => {
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      writeAbortedRollout("aborted-thread", ["interrupted", "replaced", "budget_limited"]);
      const { messages } = await hydrateMessagesFromPersistedSession("aborted-thread");
      expect(
        messages.flatMap((message) => message.parts).filter((part) => part.type === "status"),
      ).toEqual([
        {
          type: "status",
          content: "Interrupted by user",
          severity: "info",
          interruption: { source: "user" },
        },
        {
          type: "status",
          content: "Stopped by the session",
          severity: "info",
          interruption: { source: "session", reason: "replaced" },
        },
        {
          type: "status",
          content: "Stopped by the provider",
          severity: "info",
          interruption: { source: "provider", reason: "budget_limited" },
        },
      ]);
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });
});
