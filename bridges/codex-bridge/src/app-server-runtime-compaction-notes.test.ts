/**
 * The project notes a thread gets again after a compaction, driven by
 * scripted app-server events (`compaction-notes.ts`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { compactionNotes as notesText } from "@orkestrator/protocol/compaction-notes";
import { Hono } from "hono";
import {
  deferredSignal,
  harness,
  NO_RESPONSE,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import { compactionNotes, registerCompactionNotesRoute } from "./compaction-notes.js";

useRuntimeHarness();

const NOTES = notesText({ content: "Run the linter.", revision: 3 })!;
const INJECT = "thread/inject_items";

const held = new Set<string>();
afterEach(() => {
  for (const id of held) compactionNotes.forget(id);
  held.clear();
});

async function runningTurn(inject: (params: Record<string, unknown>) => unknown = () => ({})) {
  const h = await harness({ "thread/compact/start": () => ({}), [INJECT]: inject });
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  held.add(sessionId);
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  const compacted = async (turnId = "turn-1", id = "compaction-1") => {
    for (const method of ["item/started", "item/completed"]) {
      h.child().notify(method, {
        threadId: "thread-1",
        turnId,
        item: { id, type: "contextCompaction" },
      });
    }
    await h.drain();
    await h.drain();
  };
  const notify = async (method: "item/completed" | "thread/compacted", id = "compaction-1") => {
    h.child().notify(method, {
      threadId: "thread-1",
      turnId: "turn-1",
      ...(method === "item/completed" ? { item: { id, type: "contextCompaction" } } : {}),
    });
    await h.drain();
    await h.drain();
  };
  const ended = async (status = "completed", turnId = "turn-1") => {
    h.child().notify("turn/completed", { threadId: "thread-1", turn: { id: turnId, status } });
    await h.drain();
  };
  return {
    h,
    sessionId,
    compacted,
    notify,
    ended,
    generation: () => h.runtime.getActivitySnapshot(sessionId).contextGeneration!,
    injected: () => h.child().requests.filter((request) => request.method === INJECT),
  };
}

describe("project notes after a Codex compaction", () => {
  test("are injected into the running turn, once per compaction, and draw no row", async () => {
    const turn = await runningTurn();
    compactionNotes.hold(turn.sessionId, NOTES);
    await turn.compacted();
    expect(turn.injected().map((request) => request.params)).toEqual([
      {
        threadId: "thread-1",
        items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: NOTES.text }],
          },
        ],
      },
    ]);
    const first = compactionNotes.given(turn.sessionId);
    expect(first?.revision).toBe(3);
    // The turn is left running, and is still the only one.
    expect(turn.h.runtime.getStatus(turn.sessionId)?.status).toBe("running");
    expect(turn.h.child().requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect(JSON.stringify(turn.h.events)).not.toContain("Run the linter");

    compactionNotes.hold(turn.sessionId, { ...NOTES, revision: 4 });
    await turn.compacted("turn-1", "compaction-2");
    expect(turn.injected()).toHaveLength(2);
    const second = compactionNotes.given(turn.sessionId);
    expect(second?.revision).toBe(4);
    expect(second?.contextGeneration).not.toBe(first?.contextGeneration);
    await turn.ended();
    expect(compactionNotes.given(turn.sessionId)).toEqual(second);
  });

  test("a compaction reported twice is one", async () => {
    const turn = await runningTurn();
    compactionNotes.hold(turn.sessionId, NOTES);
    await turn.compacted();
    const given = compactionNotes.given(turn.sessionId);
    await turn.notify("item/completed");
    expect(turn.injected()).toHaveLength(1);
    expect(given?.contextGeneration).toBe(turn.generation());
    await turn.notify("item/completed", "compaction-2");
    expect(turn.injected()).toHaveLength(2);
    expect(compactionNotes.given(turn.sessionId)?.contextGeneration).toBe(turn.generation());
    expect(turn.generation()).not.toBe(given!.contextGeneration);
  });

  test.each([
    ["its item first", ["item/completed", "thread/compacted"]],
    ["the older notice first", ["thread/compacted", "item/completed"]],
  ] as const)("one reported in both of Codex's ways is one, %s", async (_order, methods) => {
    const turn = await runningTurn();
    compactionNotes.hold(turn.sessionId, NOTES);
    const rewrites = () => Number(turn.generation().split(".")[1]);
    const before = rewrites();
    for (const id of ["compaction-1", "compaction-2"]) {
      for (const method of methods) await turn.notify(method, id);
    }
    expect(rewrites()).toBe(before + 2);
    expect(turn.injected()).toHaveLength(2);
    expect(compactionNotes.given(turn.sessionId)).toEqual({
      revision: 3,
      contextGeneration: turn.generation(),
    });
  });

  test("an earlier injection answered last does not replace the later one", async () => {
    const answers: Array<() => void> = [];
    const turn = await runningTurn(() => new Promise((resolve) => answers.push(() => resolve({}))));
    const answered = async (index: number) => {
      answers[index]!();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await turn.h.drain();
    };
    compactionNotes.hold(turn.sessionId, NOTES);
    await turn.compacted();
    compactionNotes.hold(turn.sessionId, { ...NOTES, revision: 4 });
    await turn.compacted("turn-1", "compaction-2");
    await answered(1);
    const latest = compactionNotes.given(turn.sessionId);
    expect(latest).toEqual({ revision: 4, contextGeneration: turn.generation() });
    await answered(0);
    expect(compactionNotes.given(turn.sessionId)).toEqual(latest!);
  });

  test("one reported before the turn was known gets them once it is", async () => {
    const started = deferredSignal();
    const h = await harness({
      "turn/start": async () => {
        await started.promise;
        return { turn: { id: "turn-1" } };
      },
      [INJECT]: () => ({}),
    });
    const injected = () => h.child().requests.filter((request) => request.method === INJECT);
    const { sessionId } = h.runtime.createSession({ mode: "build" });
    held.add(sessionId);
    compactionNotes.hold(sessionId, NOTES);
    const sending = h.runtime.prompt(sessionId, {
      prompt: "go",
      requestId: "req-1",
      attachments: [],
    });
    while (!h.child().requests.some((request) => request.method === "turn/start")) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Reported twice, which is still one.
    for (let report = 0; report < 2; report += 1) {
      h.child().notify("item/completed", {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "compaction-1", type: "contextCompaction" },
      });
    }
    await h.engine.getSupervisor().notificationQueue.drainAll();
    expect(injected()).toEqual([]);
    started.resolve();
    await sending;
    await h.drain();
    expect(injected()).toHaveLength(1);
    expect(compactionNotes.given(sessionId)).toEqual({
      revision: 3,
      contextGeneration: h.runtime.getActivitySnapshot(sessionId).contextGeneration!,
    });
  });

  test("an interrupted turn may not have read them, so they do not count", async () => {
    const turn = await runningTurn();
    compactionNotes.hold(turn.sessionId, NOTES);
    await turn.compacted();
    await turn.ended("interrupted");
    expect(compactionNotes.given(turn.sessionId)).toBeUndefined();
  });

  test.each([
    [
      "refused",
      () => {
        throw new Error("unknown method");
      },
    ],
    ["unanswered", () => NO_RESPONSE],
  ])("a %s injection does not count and does not stop the turn", async (_kind, inject) => {
    const turn = await runningTurn(inject);
    compactionNotes.hold(turn.sessionId, NOTES);
    await turn.compacted();
    expect(turn.injected()).toHaveLength(1);
    expect(compactionNotes.given(turn.sessionId)).toBeUndefined();
    expect(turn.h.runtime.getStatus(turn.sessionId)?.status).toBe("running");
    await turn.ended();
    expect(turn.h.runtime.getStatus(turn.sessionId)?.status).toBe("idle");
  });

  test("nothing is injected without notes, or for a compaction the user asked for", async () => {
    const turn = await runningTurn();
    await turn.compacted();
    expect(turn.injected()).toEqual([]);
    await turn.ended();
    compactionNotes.hold(turn.sessionId, NOTES);
    expect(await turn.h.runtime.compactSession(turn.sessionId)).toBe("accepted");
    turn.h.child().notify("turn/started", {
      threadId: "thread-1",
      turn: { id: "turn-compact", status: "inProgress" },
    });
    await turn.compacted("turn-compact");
    await turn.ended("completed", "turn-compact");
    expect(turn.injected()).toEqual([]);
    expect(compactionNotes.given(turn.sessionId)).toBeUndefined();
  });

  test("the route holds a text for any session and answers what was given", async () => {
    const app = new Hono();
    registerCompactionNotesRoute(app);
    held.add("unknown");
    const post = (body: string) =>
      app.request("/session/unknown/project-notes", { method: "POST", body });
    expect(await (await post(JSON.stringify({ projectNotes: NOTES }))).json()).toEqual({
      held: true,
    });
    expect((await post("{")).status).toBe(400);
    expect(compactionNotes.heldFor("unknown")).toEqual(NOTES);
    const read = await app.request("/session/unknown/project-notes");
    expect([read.status, await read.json()]).toEqual([200, {}]);
  });
});
