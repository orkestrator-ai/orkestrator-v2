/**
 * A turn lost with its Codex process or its bridge says so and blames nobody;
 * a turn the user stopped says that, whatever dies afterwards.
 *
 * Codex writes both down as `turn_aborted`, reason `interrupted`, so every case
 * here has that same record (or none) in the rollout.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unrefTimers } from "@orkestrator/protocol/timers";
import {
  codexHome,
  deferredSignal,
  harness,
  NO_RESPONSE,
  threadPayload,
  waitUntil,
  type Harness,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import { invalidateTranscriptCatalogCache } from "./history/rollout.js";
import type { NormalizedPart } from "./messages/types.js";
import { CODEX_SERVER_OVERLOADED_MESSAGE } from "./sessions/capacity-retry.js";
import { CODEX_RESTARTED_MID_TURN_MESSAGE } from "./sessions/thread-registry.js";
import { readTurnStops, recordTurnStop, turnStopsPath } from "./sessions/turn-stops.js";
import { clearTranscriptCache } from "./transcript-cache.js";

useRuntimeHarness();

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
  /** The error Codex ended the turn on. */
  failed?: string;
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
    else if (turn.failed) {
      records.push(event("task_complete", turn.id, { error: { message: turn.failed } }));
    } else if (turn.aborted !== false) {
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
  options: Parameters<typeof harness>[1] = {},
): Promise<{ h: Harness; sessionId: string }> {
  const h = await harness(handlers, options);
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

/** Every record written, including the ones a read passes over. */
function writtenStops(): Array<{ turnId: string; by: string }> {
  return readFileSync(turnStopsPath(codexHome, "thread-1")!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { turnId: string; by: string });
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

  test("Stop pressed while it was already being settled does not make it the user's", async () => {
    const { h, sessionId } = await runningTurn(interruptedTurns(TURN_1));
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);
    const settling = deferredSignal();
    const release = deferredSignal();
    const journal = h.runtime.getJournal();
    const markTerminal = journal.markTerminal.bind(journal);
    journal.markTerminal = async (...args) => {
      settling.resolve();
      await release.promise;
      await markTerminal(...args);
    };
    h.child().exit(null, "SIGKILL");
    const ready = h.engine.getSupervisor().ensureReady();
    await settling.promise;

    const aborting = h.runtime.abort(sessionId);
    await waitUntil(
      () => h.runtime.getStatus(sessionId)?.phase === "cancelling",
      "the stop never reached the turn",
    );
    release.resolve();
    await Promise.all([ready, aborting]);
    await h.drain();
    expect((await readTurnStops(codexHome, "thread-1")).get("turn-1")?.by).toBe("restart");
    expect(writtenStops().map((stop) => stop.by)).toEqual(["restart"]);

    const next = await nextBridge(TURN_1);
    expect(await interruptions(next, sessionId)).toEqual([]);
  });

  test("the next bridge could not read it back either: recorded under the id its rollout has", async () => {
    const { sessionId } = await runningTurn();
    writeRollout([{ id: "turn-1", prompt: "go", said: "Working on it" }]);

    clearTranscriptCache();
    const second = await harness(
      {
        "thread/read": () => {
          throw new Error("history read failed");
        },
      },
      { ambiguousRecoveryTimeoutMs: 10 },
    );
    await waitUntil(
      () => second.runtime.getStatus(sessionId)?.status === "error",
      "the turn was never given up on",
      5_000,
    );
    await second.drain();
    expect(second.children.length).toBeGreaterThan(1);
    expect(second.runtime.getJournal().get("req-1")).toMatchObject({
      state: "terminal",
      turnId: "turn-1",
    });
    expect((await readTurnStops(codexHome, "thread-1")).get("turn-1")?.by).toBe("restart");

    const third = await nextBridge(TURN_1);
    expect(await interruptions(third, sessionId)).toEqual([]);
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
        async () => (await readTurnStops(codexHome, "thread-1")).get("turn-1")?.by === "user",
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

  test("a slow end of the stop does not replace what the restart it caused found", async () => {
    const { h, sessionId } = await runningTurn(
      {
        "turn/interrupt": () => {
          throw new Error("interrupt transport failed");
        },
      },
      { interruptTimers: unrefTimers },
    );
    const settling = deferredSignal();
    const release = deferredSignal();
    const journal = h.runtime.getJournal();
    const markTerminal = journal.markTerminal.bind(journal);
    journal.markTerminal = async (...args) => {
      settling.resolve();
      await release.promise;
      await markTerminal(...args);
    };
    const reconciled = deferredSignal();
    const reconcile = h.engine.reconcileRequest.bind(h.engine);
    h.engine.reconcileRequest = async (...args) => {
      const outcome = await reconcile(...args);
      reconciled.resolve();
      return outcome;
    };

    // Codex ignores the stop, so it is restarted and has no trace of the turn.
    await h.runtime.abort(sessionId);
    await Promise.all([settling.promise, reconciled.promise]);
    // Long enough for a recovery that did not wait to give its verdict first.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release.resolve();
    await waitUntil(
      () => h.runtime.getStatus(sessionId)?.phase === "failed",
      "the restart's verdict never arrived",
    );
    await h.drain();
    expect(h.runtime.getStatus(sessionId)?.phase).toBe("failed");
    // The message may be sent again, so its request must not read as finished.
    expect(journal.get("req-1")).toBeUndefined();
  });

  test("its tab closing after the stop does not make it the session's", async () => {
    const { h, sessionId } = await runningTurn({ "turn/interrupt": () => NO_RESPONSE });
    const recorded = async (times: number) => {
      await waitUntil(
        async () =>
          (await readTurnStops(codexHome, "thread-1")).size > 0 && writtenStops().length === times,
        `stop ${times} was never written down`,
      );
    };
    void h.runtime.abort(sessionId);
    await recorded(1);
    void h.runtime.abort(sessionId, "session");
    await recorded(2);
    expect(h.runtime.getJournal().get("req-1")?.state).toBe("accepted");
    writeRollout([{ id: "turn-1", prompt: "go" }]);

    const second = await nextBridge(TURN_1);
    expect(await interruptions(second, sessionId)).toEqual(STOPPED_BY_USER);
    const third = await nextBridge(TURN_1);
    expect(await interruptions(third, sessionId)).toEqual(STOPPED_BY_USER);
  });

  test.each(["user", "session"] as const)(
    "stopped by the %s during the wait to retry a capacity refusal: the stop, not the refusal",
    async (source) => {
      const { h, sessionId } = await runningTurn(
        {},
        { capacityRetry: { baseDelayMs: 8_000 }, capacityRetryRandom: () => 1 },
      );
      h.child().notify("turn/completed", {
        threadId: "thread-1",
        turn: {
          id: "turn-1",
          status: "failed",
          error: { message: CODEX_SERVER_OVERLOADED_MESSAGE, codexErrorInfo: "serverOverloaded" },
        },
      });
      await h.drain();
      expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "running" });
      await h.runtime.abort(sessionId, source);
      await h.drain();
      const live = await interruptions(h, sessionId);
      expect(live.map((part) => part.interruption)).toEqual([{ source }]);
      // Codex itself only ever saw the refusal.
      writeRollout([{ id: "turn-1", prompt: "go", failed: CODEX_SERVER_OVERLOADED_MESSAGE }]);

      const next = await nextBridge(TURN_1);
      expect((await next.runtime.getMessages(sessionId))!.at(-1)!.parts).toEqual(live);
      expect(next.runtime.getStatus(sessionId)).toMatchObject({ status: "idle" });
    },
  );

  test("a turn that failed on its own before the stop reached it keeps its error", async () => {
    const { h, sessionId } = await runningTurn();
    await h.runtime.abort(sessionId);
    const message = "You've hit your usage limit.";
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: {
        id: "turn-1",
        status: "failed",
        error: { message, codexErrorInfo: "usageLimitExceeded" },
      },
    });
    await h.drain();
    writeRollout([{ id: "turn-1", prompt: "go", failed: message }]);

    const next = await nextBridge(TURN_1);
    expect((await next.runtime.getMessages(sessionId))!.at(-1)!.parts).toEqual([
      { type: "status", severity: "error", content: message },
    ]);
  });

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
  await recordTurnStop(codexHome, "thread-1", "turn-0", { by: "restart", settled: true });
  // Many more stops than fit in one read of the file came after it.
  appendFileSync(
    turnStopsPath(codexHome, "thread-1")!,
    Array.from(
      { length: 6_000 },
      (_, index) => `${JSON.stringify({ turnId: `later-${index}`, by: "user", settled: true })}\n`,
    ).join(""),
  );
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
