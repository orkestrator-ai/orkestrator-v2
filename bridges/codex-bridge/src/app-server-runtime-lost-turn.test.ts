/**
 * A turn lost with its Codex process or its bridge says so and blames nobody;
 * a turn the user stopped says that, whatever dies afterwards.
 *
 * Codex writes both down as `turn_aborted`, reason `interrupted`, so every case
 * here has that same record (or none) in the rollout.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  codexHome,
  harness,
  NO_RESPONSE,
  threadPayload,
  waitUntil,
  type Harness,
} from "./app-server-runtime-test-harness.js";
import { invalidateTranscriptCatalogCache } from "./history/rollout.js";
import type { NormalizedPart } from "./messages/types.js";
import { CODEX_RESTARTED_MID_TURN_MESSAGE } from "./sessions/thread-registry.js";
import { readTurnStops, recordTurnStop } from "./sessions/turn-stops.js";
import { clearTranscriptCache } from "./transcript-cache.js";

jest.setTimeout(30_000);

const AT = "2026-12-03T10:00:00.000Z";

afterEach(() => {
  invalidateTranscriptCatalogCache();
  clearTranscriptCache();
});

interface RolloutTurn {
  id: string;
  prompt: string;
  /** What the model said before the turn ended, if anything. */
  said?: string;
  /** False when Codex died before it could write the turn's end. */
  aborted?: boolean;
  completed?: boolean;
}

function writeRollout(turns: RolloutTurn[], threadId = "thread-1"): void {
  const root = join(codexHome, "sessions", "2026", "12", "03");
  mkdirSync(root, { recursive: true });
  const message = (role: string, type: string, text: string) => ({
    timestamp: AT,
    type: "response_item",
    payload: { type: "message", role, content: [{ type, text }] },
  });
  const event = (type: string, turnId: string, extra: object = {}) => ({
    timestamp: AT,
    type: "event_msg",
    payload: { type, turn_id: turnId, ...extra },
  });
  const records: object[] = [
    { timestamp: AT, type: "session_meta", payload: { id: threadId, timestamp: AT } },
  ];
  for (const turn of turns) {
    records.push(event("task_started", turn.id), message("user", "input_text", turn.prompt));
    if (turn.said) records.push(message("assistant", "output_text", turn.said));
    if (turn.completed) records.push(event("task_complete", turn.id));
    else if (turn.aborted !== false) {
      records.push(event("turn_aborted", turn.id, { reason: "interrupted" }));
    }
  }
  writeFileSync(
    join(root, `rollout-2026-12-03T10-00-00-${threadId}.jsonl`),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  invalidateTranscriptCatalogCache();
  clearTranscriptCache();
}

/** What a replacement app-server reports for turns its predecessor never finished. */
function interruptedTurns(...turns: Array<{ id: string; requestId: string }>) {
  return {
    "thread/read": () => ({
      thread: threadPayload("thread-1", {
        turns: turns.map(({ id, requestId }) => ({
          id,
          status: "interrupted",
          items: [{ type: "userMessage", clientId: requestId }],
        })),
      }),
    }),
  };
}

const TURN_1 = { id: "turn-1", requestId: "req-1" };

async function runningTurn(
  handlers: Parameters<typeof harness>[0] = {},
): Promise<{ h: Harness; sessionId: string }> {
  const h = await harness(handlers);
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  await h.drain();
  return { h, sessionId };
}

/** A new bridge process on the same state; the old one is simply never heard of again. */
async function nextBridge(...turns: Array<{ id: string; requestId: string }>): Promise<Harness> {
  clearTranscriptCache();
  const h = await harness({
    ...interruptedTurns(...turns),
    "turn/start": () => ({ turn: { id: `turn-${turns.length + 1}` } }),
  });
  await h.drain();
  return h;
}

async function interruptions(h: Harness, sessionId: string): Promise<NormalizedPart[]> {
  const messages = (await h.runtime.getMessages(sessionId)) ?? [];
  return messages.flatMap((message) => message.parts).filter((part) => part.interruption);
}

const STOPPED_BY_USER = [
  {
    type: "status",
    content: "Interrupted by user",
    severity: "info",
    interruption: { source: "user" },
  },
] as NormalizedPart[];

describe("a lost turn", () => {
  test.each([undefined, "Working on it"])(
    "its bridge died (model output: %p): the error, and no row blaming the user, on every reload",
    async (said) => {
      const { sessionId } = await runningTurn();
      writeRollout([{ id: "turn-1", prompt: "go", ...(said ? { said } : {}) }]);

      const second = await nextBridge(TURN_1);
      expect(await interruptions(second, sessionId)).toEqual([]);
      expect(second.runtime.getStatus(sessionId)).toMatchObject({
        status: "error",
        error: CODEX_RESTARTED_MID_TURN_MESSAGE,
        interruption: "restart",
      });
      const rows = (await second.runtime.getMessages(sessionId))!;
      expect(rows[0]).toMatchObject({ role: "user", content: "go" });
      expect(rows.some((row) => row.content === "Working on it")).toBe(said !== undefined);

      // The restart notice goes with the next prompt; the row must not come back.
      const third = await nextBridge(TURN_1);
      expect(await interruptions(third, sessionId)).toEqual([]);
      await third.runtime.prompt(sessionId, {
        prompt: "continue",
        requestId: "req-2",
        attachments: [],
      });
      expect(third.runtime.getRegistry().getSession(sessionId)?.restartFailure).toBeUndefined();
      // That one is stopped by the user, then a last bridge replays both turns.
      await third.runtime.abort(sessionId);
      third.child().notify("turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-2", status: "interrupted" },
      });
      await third.drain();
      writeRollout([
        { id: "turn-1", prompt: "go", ...(said ? { said } : {}) },
        { id: "turn-2", prompt: "continue" },
      ]);
      const fourth = await nextBridge(TURN_1, { id: "turn-2", requestId: "req-2" });
      expect(await interruptions(fourth, sessionId)).toEqual(STOPPED_BY_USER);
      const last = (await fourth.runtime.getMessages(sessionId))!.at(-1);
      expect(last).toMatchObject({ turnId: "turn-2", parts: STOPPED_BY_USER });
    },
  );

  test("its app-server died: no row live, and none on a reload", async () => {
    const { h, sessionId } = await runningTurn(interruptedTurns(TURN_1));
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);
    h.child().exit(null, "SIGKILL");
    await h.engine.getSupervisor().ensureReady();
    await h.drain();
    expect(h.runtime.getStatus(sessionId)).toMatchObject({
      status: "error",
      error: CODEX_RESTARTED_MID_TURN_MESSAGE,
    });
    expect(await interruptions(h, sessionId)).toEqual([]);

    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual([]);
    expect(next.runtime.getStatus(sessionId)).toMatchObject({ status: "error" });
  });

  test("its thread could not be read back after the crash: still nobody is blamed", async () => {
    const { h, sessionId } = await runningTurn({
      "thread/read": () => {
        throw new Error("replacement read failed");
      },
    });
    writeRollout([{ id: "turn-1", prompt: "go" }]);
    h.child().exit(1);
    await h.engine.getSupervisor().ensureReady();
    await h.drain();
    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "error" });

    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual([]);
  });

  test("the bridge died before it learned the turn's id: the replayed row is withdrawn", async () => {
    const h = await harness({ "turn/start": () => NO_RESPONSE });
    const { sessionId } = h.runtime.createSession({ mode: "build" });
    void h.runtime
      .prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] })
      .catch(() => undefined);
    await h.child().waitForRequest("turn/start");
    expect(h.runtime.getJournal().get("req-1")?.state).toBe("prepared");
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);

    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual([]);
    expect(next.runtime.getStatus(sessionId)).toMatchObject({ interruption: "restart" });
    // A reader that already saw the row is told it changed.
    expect(
      next.events.some((event) => {
        const message = (event.data as { message?: { content?: string; parts?: NormalizedPart[] } })
          ?.message;
        return (
          event.type === "message.updated" &&
          message?.content === "Working on it" &&
          !message.parts?.some((part) => part.interruption)
        );
      }),
    ).toBe(true);
  });

  test("a conversation reopened after its tab was closed shows no row either", async () => {
    const { sessionId } = await runningTurn();
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);
    const second = await nextBridge(TURN_1);
    await second.runtime.getMessages(sessionId);
    expect(await second.runtime.closeSessionRetaining(sessionId)).toBe("closed");

    const reopened = await second.runtime.resumeSession({ threadId: "thread-1", mode: "build" });
    expect(reopened!.sessionId).not.toBe(sessionId);
    expect(await interruptions(second, reopened!.sessionId)).toEqual([]);
  });
});

describe("a turn the user stopped", () => {
  test("says so once, with no error, after a restart", async () => {
    const { h, sessionId } = await runningTurn();
    await h.runtime.abort(sessionId);
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "interrupted" },
    });
    await h.drain();
    expect(await interruptions(h, sessionId)).toEqual(STOPPED_BY_USER);
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);

    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual(STOPPED_BY_USER);
    expect(next.runtime.getStatus(sessionId)).toMatchObject({ status: "idle" });
    expect(next.runtime.getStatus(sessionId)?.error).toBeUndefined();
  });

  test.each([true, false])(
    "the bridge died before the stop settled (Codex wrote its end: %p): still a stop, no error",
    async (aborted) => {
      const { h, sessionId } = await runningTurn({ "turn/interrupt": () => NO_RESPONSE });
      void h.runtime.abort(sessionId);
      await waitUntil(
        async () => (await readTurnStops(codexHome, "thread-1")).get("turn-1") === "user",
        "the stop was never written down",
      );
      expect(h.runtime.getJournal().get("req-1")?.state).toBe("accepted");
      writeRollout([{ id: "turn-1", prompt: "go", aborted }]);

      const second = await nextBridge(TURN_1);
      expect(await interruptions(second, sessionId)).toEqual(STOPPED_BY_USER);
      expect(second.runtime.getStatus(sessionId)).toMatchObject({ status: "idle", phase: "idle" });
      expect(second.runtime.getStatus(sessionId)?.error).toBeUndefined();
      expect(second.events.some((event) => event.type === "session.error")).toBe(false);
      expect(second.runtime.getJournal().get("req-1")).toMatchObject({
        terminalStatus: "interrupted",
      });

      const third = await nextBridge(TURN_1);
      expect(await interruptions(third, sessionId)).toEqual(STOPPED_BY_USER);
    },
  );

  test("the backend dying after the stop does not make it the system's", async () => {
    const { h, sessionId } = await runningTurn();
    await h.runtime.abort(sessionId);
    const exiting = h.runtime.interruptForParentExit(1_000);
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "interrupted" },
    });
    await exiting;
    await h.drain();
    writeRollout([{ id: "turn-1", prompt: "go" }]);
    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual(STOPPED_BY_USER);
  });

  test("a stop that came after the turn had finished adds no row", async () => {
    const { h, sessionId } = await runningTurn();
    await h.runtime.abort(sessionId);
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await h.drain();
    writeRollout([{ id: "turn-1", prompt: "go", said: "Done", completed: true }]);
    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual([]);
  });
});

test("a fork keeps who stopped each of its parent's turns", async () => {
  const h = await harness({
    "thread/fork": () => ({ thread: threadPayload("thread-fork") }),
  });
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  h.child().notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: "turn-1", status: "completed" },
  });
  await h.drain();
  await recordTurnStop(codexHome, "thread-1", "turn-0", "restart");
  writeRollout(
    [
      { id: "turn-0", prompt: "lost" },
      { id: "turn-1", prompt: "go", said: "Done", completed: true },
    ],
    "thread-fork",
  );
  const fork = await h.runtime.forkSession(sessionId);
  expect(fork.outcome).toBe("created");
  if (fork.outcome !== "created") return;
  const messages = (await h.runtime.getMessages(fork.sessionId))!;
  expect(messages.map((message) => message.content)).toEqual(["lost", "go", "Done"]);
});
