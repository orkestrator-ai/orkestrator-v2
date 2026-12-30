/**
 * How a `/compact` finishes, driven by scripted app-server events.
 *
 * Codex 0.169.0 reports the end of a compaction as a completed
 * `contextCompaction` item and no longer sends the deprecated
 * `thread/compacted`; older Codex sends the notification. Either finishes the
 * compaction, exactly once, and a compaction that reports neither is released
 * by the backstop. Older behaviour (abort, generation change, a late
 * notification) is covered in `app-server-runtime-sessions.test.ts`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import {
  codexHome,
  harness,
  deferredSignal,
  threadPayload,
  waitUntil,
  writeRolloutWithTurns,
  type Harness,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import type { NormalizedMessage } from "./messages/types.js";
import { TurnAccumulator } from "./sessions/turn-accumulator.js";

useRuntimeHarness();

const COMPACT_HANDLERS = { "thread/compact/start": () => ({}) };

async function compactableSession(
  options: Parameters<typeof harness>[1] = {},
  handlers: Parameters<typeof harness>[0] = {},
) {
  const h = await harness({ ...COMPACT_HANDLERS, ...handlers }, options);
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  h.child().notify("item/completed", {
    threadId: "thread-1",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "answer-1", text: "done" },
  });
  h.child().notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: "turn-1", status: "completed" },
  });
  await h.drain();
  return { h, sessionId };
}

/** What Codex 0.169.0 sends for a `/compact`: its own turn holding one compaction item. */
function notifyCompactionTurn(h: Harness, options: { complete?: boolean } = {}): void {
  const child = h.child();
  child.notify("turn/started", {
    threadId: "thread-1",
    turn: { id: "turn-compact", status: "inProgress" },
  });
  child.notify("item/started", {
    threadId: "thread-1",
    turnId: "turn-compact",
    item: { id: "compaction-1", type: "contextCompaction" },
  });
  if (options.complete === false) return;
  child.notify("item/completed", {
    threadId: "thread-1",
    turnId: "turn-compact",
    item: { id: "compaction-1", type: "contextCompaction" },
  });
  child.notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: "turn-compact", status: "completed" },
  });
}

function notifyDeprecatedCompacted(h: Harness): void {
  h.child().notify("thread/compacted", { threadId: "thread-1", turnId: "turn-compact" });
}

function compactionRows(messages: readonly NormalizedMessage[] | null): NormalizedMessage[] {
  return (messages ?? []).filter((message) =>
    message.parts?.some((part) => part.type === "compaction"),
  );
}

/** Frames a finished compaction emits for one session; each must appear once. */
function finishFrames(h: Harness, sessionId: string) {
  const forSession = h.events.filter((event) => event.sessionId === sessionId);
  return {
    released: forSession.filter(
      (event) => event.data?.compacted === true && event.data?.compacting === false,
    ).length,
    idle: forSession.filter((event) => event.type === "session.idle").length,
    rows: forSession.filter(
      (event) =>
        event.type === "message.updated" &&
        (event.data?.message as NormalizedMessage | undefined)?.parts?.some(
          (part) => part.type === "compaction",
        ),
    ).length,
  };
}

describe("compaction completion", () => {
  test("a completed contextCompaction item finishes compaction without the backstop", async () => {
    const clock = new ManualClock();
    const { h, sessionId } = await compactableSession({
      compactionTimeoutMs: 300_000,
      compactionTimers: clock,
    });

    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    expect(clock.pendingDelays()).toEqual([300_000]);
    h.events.length = 0;

    notifyCompactionTurn(h, { complete: false });
    await h.drain();
    // A started item is not the end: the rewrite is still running.
    expect(h.runtime.getRegistry().getThread("thread-1")?.compacting).toBe(true);
    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "running" });

    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-compact",
      item: { id: "compaction-1", type: "contextCompaction" },
    });
    await h.drain();

    expect(h.runtime.getRegistry().getThread("thread-1")?.compacting).toBe(false);
    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "idle", phase: "idle" });
    // Released by the item, so the backstop is gone rather than left to fire.
    expect(clock.pendingDelays()).toEqual([]);
    expect(h.runtime.getStatus(sessionId)?.contextUsage).toMatchObject({
      occupancyUnknown: true,
      contextCompacted: true,
    });
    expect(finishFrames(h, sessionId)).toEqual({ released: 1, idle: 1, rows: 1 });

    const rows = compactionRows(await h.runtime.getMessages(sessionId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: "assistant",
      parts: [{ type: "compaction", content: "" }],
    });

    // Released: the next prompt runs.
    expect(
      await h.runtime.prompt(sessionId, { prompt: "next", requestId: "req-2", attachments: [] }),
    ).toMatchObject({ ok: true });
  });

  test("an older Codex's thread/compacted still finishes compaction", async () => {
    const { h, sessionId } = await compactableSession();
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    h.events.length = 0;

    notifyDeprecatedCompacted(h);
    await h.drain();

    expect(h.runtime.getRegistry().getThread("thread-1")?.compacting).toBe(false);
    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "idle", phase: "idle" });
    // As before: the notification carries no item, so it adds no row.
    expect(finishFrames(h, sessionId)).toEqual({ released: 1, idle: 1, rows: 0 });
  });

  test("the item followed by the deprecated notification finishes once", async () => {
    const { h, sessionId } = await compactableSession();
    const other = await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" });
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    h.events.length = 0;

    notifyCompactionTurn(h);
    notifyDeprecatedCompacted(h);
    await h.drain();

    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "idle", phase: "idle" });
    for (const id of [sessionId, other!.sessionId]) {
      expect(finishFrames(h, id)).toEqual({ released: 1, idle: 1, rows: 1 });
    }
    expect(compactionRows(await h.runtime.getMessages(sessionId))).toHaveLength(1);
  });

  test("the deprecated notification followed by the item releases once and publishes one row", async () => {
    const { h, sessionId } = await compactableSession();
    const other = await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" });
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    h.events.length = 0;

    notifyDeprecatedCompacted(h);
    await h.drain();
    expect(finishFrames(h, sessionId)).toEqual({ released: 1, idle: 1, rows: 0 });

    notifyCompactionTurn(h);
    notifyCompactionTurn(h);
    await h.drain();

    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "idle", phase: "idle" });
    for (const id of [sessionId, other!.sessionId]) {
      expect(finishFrames(h, id)).toEqual({ released: 1, idle: 1, rows: 1 });
      expect(compactionRows(await h.runtime.getMessages(id))).toMatchObject([
        { turnId: "turn-compact" },
      ]);
    }
  });

  test.each(["abort", "timeout"] as const)(
    "late completion after %s leaves a replacement compaction held",
    async (release) => {
      const clock = new ManualClock();
      const { h, sessionId } = await compactableSession({
        compactionTimeoutMs: 10,
        compactionTimers: clock,
      });
      expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
      notifyCompactionTurn(h, { complete: false });
      await h.drain();
      if (release === "abort") await h.runtime.abort(sessionId);
      else clock.advance(10);

      expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
      h.events.length = 0;
      notifyCompactionTurn(h);
      notifyDeprecatedCompacted(h);
      await h.drain();

      expect(h.runtime.getStatus(sessionId)?.status).toBe("running");
      expect(clock.pendingDelays()).toEqual([10]);
      expect(finishFrames(h, sessionId)).toEqual({ released: 0, idle: 0, rows: 0 });

      h.child().notify("item/started", {
        threadId: "thread-1",
        turnId: "turn-compact-2",
        item: { id: "compaction-2", type: "contextCompaction" },
      });
      h.child().notify("item/completed", {
        threadId: "thread-1",
        turnId: "turn-compact-2",
        item: { id: "compaction-2", type: "contextCompaction" },
      });
      await h.drain();

      expect(h.runtime.getStatus(sessionId)?.status).toBe("idle");
      expect(clock.pendingDelays()).toEqual([]);
      expect(finishFrames(h, sessionId)).toEqual({ released: 1, idle: 1, rows: 1 });
      expect(compactionRows(await h.runtime.getMessages(sessionId))).toMatchObject([
        { turnId: "turn-compact-2" },
      ]);
    },
  );

  test("a rejected RPC from a released attempt cannot clear the replacement deadline", async () => {
    const clock = new ManualClock();
    const pending = deferredSignal();
    let requests = 0;
    const { h, sessionId } = await compactableSession(
      { compactionTimers: clock },
      {
        "thread/compact/start": async () => {
          if (++requests === 1) {
            await pending.promise;
            throw new Error("first request failed");
          }
          return {};
        },
      },
    );

    const first = h.runtime.compactSession(sessionId);
    await h.child().waitForRequest("thread/compact/start");
    notifyCompactionTurn(h, { complete: false });
    await h.drain();
    await h.runtime.abort(sessionId);
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");

    pending.resolve();
    expect(await first).toBe("unavailable");
    expect(h.runtime.getStatus(sessionId)?.status).toBe("running");
    expect(clock.pendingDelays()).toEqual([300_000]);
  });

  test("a legacy-first marker keeps its place when the next prompt is already running", async () => {
    const { h, sessionId } = await compactableSession();
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    notifyDeprecatedCompacted(h);
    await h.drain();

    expect(
      await h.runtime.prompt(sessionId, { prompt: "next", requestId: "req-2", attachments: [] }),
    ).toMatchObject({ ok: true });
    notifyCompactionTurn(h);
    await h.drain();

    const messages = await h.runtime.getMessages(sessionId);
    const marker = messages?.findIndex((row) => row.turnId === "turn-compact") ?? -1;
    expect(marker).toBeGreaterThan(0);
    expect(messages?.[marker + 1]?.content).toBe("next");
    expect(h.runtime.getStatus(sessionId)?.status).toBe("running");
    expect(finishFrames(h, sessionId).rows).toBe(1);
  });

  test("an auto-compaction item for the active turn does not release a held compaction", async () => {
    const clock = new ManualClock();
    const { h, sessionId } = await compactableSession({ compactionTimers: clock });
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    const context = h.runtime.getRegistry().getThread("thread-1")!;
    // Admission prevents this overlap. Force it to exercise the event guard.
    context.activeTurn = new TurnAccumulator({
      turnId: "turn-auto",
      threadId: context.threadId,
      engineGeneration: context.engineGeneration,
      assistantMessageId: "msg-auto",
    });
    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-auto",
      item: { id: "auto-1", type: "contextCompaction" },
    });
    await h.drain();

    expect(context.compacting).toBe(true);
    expect(context.compactionAttempt?.turnId).toBeUndefined();
    expect(clock.pendingDelays()).toEqual([300_000]);
    context.activeTurn = null;
    await h.runtime.abort(sessionId);
  });

  test.each(["item", "checkpoint", "both"] as const)(
    "restores one compaction row at the same position from %s records after restart",
    async (mode) => {
      const { h, sessionId } = await compactableSession();
      expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
      notifyCompactionTurn(h);
      await h.drain();
      const live = await h.runtime.getMessages(sessionId);
      expect(live?.at(-1)).toMatchObject({
        turnId: "turn-compact",
        parts: [{ type: "compaction", content: "" }],
      });

      writeRolloutWithTurns("thread-1", [{ turnId: "turn-1", user: "go", assistant: "done" }]);
      const records = [
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-compact" } },
        ...(mode === "item"
          ? []
          : [{ type: "compacted", payload: { message: "summary", replacement_history: [] } }]),
        ...(mode === "checkpoint"
          ? []
          : [
              {
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  thread_id: "thread-1",
                  turn_id: "turn-compact",
                  item: { type: "ContextCompaction", id: "compaction-1" },
                },
              },
            ]),
      ];
      appendFileSync(
        join(codexHome, "sessions", "thread-1.jsonl"),
        records
          .map((record) => JSON.stringify({ timestamp: "2026-11-30T12:00:00Z", ...record }))
          .join("\n") + "\n",
      );
      await h.runtime.stop();
      const restarted = await harness();
      const resumed = await restarted.runtime.resumeSession({
        threadId: "thread-1",
        mode: "build",
      });
      const restored = await restarted.runtime.getMessages(resumed!.sessionId);

      expect(compactionRows(restored)).toHaveLength(1);
      expect(restored?.map(({ turnId, role, content }) => ({ turnId, role, content }))).toEqual(
        live?.map(({ turnId, role, content }) => ({ turnId, role, content })),
      );
      expect(restored?.at(-1)).toMatchObject({
        turnId: "turn-compact",
        parts: [{ type: "compaction", content: "" }],
      });
    },
  );

  test("external rewind removes the standalone compaction turn from the transcript", async () => {
    const { h, sessionId } = await compactableSession(
      {},
      {
        "thread/read": () => ({
          thread: threadPayload("thread-1", {
            turns: [{ id: "turn-1", status: "completed", items: [] }],
          }),
        }),
      },
    );
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    notifyCompactionTurn(h);
    await h.drain();
    expect(compactionRows(await h.runtime.getMessages(sessionId))).toHaveLength(1);
    h.events.length = 0;

    h.child().notify("thread/reverted", { threadId: "thread-1" });
    await waitUntil(
      () =>
        h.events.some(
          (event) => event.type === "session.reconcile-required" && event.sessionId === sessionId,
        ),
      "the compaction rewind was not published",
    );

    const messages = await h.runtime.getMessages(sessionId);
    expect(compactionRows(messages)).toHaveLength(0);
    expect(messages?.some((row) => row.turnId === "turn-1")).toBe(true);
  });

  test("a compaction item for a later turn never drags a running prompt back to idle", async () => {
    const { h, sessionId } = await compactableSession();
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    notifyCompactionTurn(h);
    await h.drain();

    await h.runtime.prompt(sessionId, { prompt: "next", requestId: "req-2", attachments: [] });
    // A stray repeat of the boundary after the hold is gone finishes nothing.
    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-compact",
      item: { id: "compaction-1", type: "contextCompaction" },
    });
    await h.drain();

    expect(h.runtime.getStatus(sessionId)?.status).toBe("running");
    expect(compactionRows(await h.runtime.getMessages(sessionId))).toHaveLength(1);
  });

  test("a compaction that never reports completion is released by the backstop", async () => {
    const clock = new ManualClock();
    const { h, sessionId } = await compactableSession({
      compactionTimeoutMs: 15,
      compactionTimers: clock,
    });

    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    // The compaction turn starts and its item starts, but nothing completes.
    notifyCompactionTurn(h, { complete: false });
    await h.drain();
    clock.advance(14);
    expect(h.runtime.getRegistry().getThread("thread-1")?.compacting).toBe(true);
    clock.advance(1);

    expect(h.runtime.getRegistry().getThread("thread-1")?.compacting).toBe(false);
    expect(h.runtime.getStatus(sessionId)).toMatchObject({
      status: "error",
      error: "Codex never reported that compaction finished. The session was released.",
    });
    expect(h.events.some((event) => event.type === "session.error")).toBe(true);

    // A completion after the backstop released the session changes nothing.
    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-compact",
      item: { id: "compaction-1", type: "contextCompaction" },
    });
    await h.drain();
    expect(h.runtime.getStatus(sessionId)?.status).toBe("error");
    expect(compactionRows(await h.runtime.getMessages(sessionId))).toHaveLength(0);
    expect(
      await h.runtime.prompt(sessionId, { prompt: "next", requestId: "req-2", attachments: [] }),
    ).toMatchObject({ ok: true });
  });
});

describe("the context generation (network-bytes 2032)", () => {
  test("a finished compaction moves it, and a started one does not", async () => {
    const { h, sessionId } = await compactableSession();
    const before = h.runtime.getActivitySnapshot(sessionId).contextGeneration;
    expect(typeof before).toBe("string");
    expect(h.runtime.getActivitySnapshot(sessionId).contextGeneration).toBe(before);

    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    notifyCompactionTurn(h, { complete: false });
    await h.drain();
    expect(h.runtime.getActivitySnapshot(sessionId).contextGeneration).toBe(before);

    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: "turn-compact",
      item: { id: "compaction-1", type: "contextCompaction" },
    });
    await h.drain();
    const after = h.runtime.getActivitySnapshot(sessionId).contextGeneration;
    expect(after).not.toBe(before);
    expect(after?.split(".")[0]).toBe(before?.split(".")[0]);
  });

  test("an older Codex's thread/compacted moves it too", async () => {
    const { h, sessionId } = await compactableSession();
    const before = h.runtime.getActivitySnapshot(sessionId).contextGeneration;
    expect(await h.runtime.compactSession(sessionId)).toBe("accepted");
    notifyDeprecatedCompacted(h);
    await h.drain();
    expect(h.runtime.getActivitySnapshot(sessionId).contextGeneration).not.toBe(before);
  });
});
