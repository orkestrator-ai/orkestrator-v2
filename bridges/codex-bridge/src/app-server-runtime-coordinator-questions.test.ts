import { expect, test } from "bun:test";
import { nativeAsyncQuestionRequestId } from "@orkestrator/protocol/native-agent";
import { AppServerTimeoutError } from "./app-server/errors.js";
import {
  NO_RESPONSE,
  harness,
  threadPayload,
  waitUntil,
  writeRolloutWithTurns,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import { codexCoordinatorPolicy } from "./codex-config.js";
import type { NormalizedMessage } from "./messages/types.js";

useRuntimeHarness();

/** Test-controlled app-server answers; unset entries keep the defaults. */
interface Script {
  /** Answers `thread/read`, the authority every reconciliation asks. */
  read?: () => unknown;
  /** Leaves `turn/start` unanswered, making the dispatch ambiguous. */
  hangTurnStart?: boolean;
}

const user = (clientId: string) => ({ type: "userMessage", clientId });
const question = (id: string) => ({ id, type: "agentMessage", text: "Choose" });
const turns = (...entries: Array<{ id: string; status: string; items: unknown[] }>) => ({
  thread: threadPayload("thread-1", { turns: entries }),
});
const questionRow = (rows: readonly NormalizedMessage[], id: string) =>
  rows.find((row) =>
    row.parts.some((part) => part.type === "async-question" && part.asyncQuestion?.itemId === id),
  )!;

/**
 * Holds the ambiguous-dispatch backstop's child restart until the returned
 * release is called. The backstop fires `ambiguousRecoveryTimeoutMs` (20 ms in
 * these tests) after the dispatch turns ambiguous, which a loaded run can
 * spend before the test even sees the dispatch answer; a restart while
 * `thread/read` still fails settles recovery as failed before the test has
 * looked at it.
 */
function holdBackstopRestart(h: Awaited<ReturnType<typeof harness>>): () => void {
  const supervisor = h.engine.getSupervisor();
  const restartNow = supervisor.restartNow.bind(supervisor);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  supervisor.restartNow = async (...args: Parameters<typeof restartNow>) => {
    await released;
    return restartNow(...args);
  };
  return release;
}

async function conversation(
  coordinator = true,
  script: Script = {},
  options: Parameters<typeof harness>[1] = {},
) {
  let turn = 0;
  let reject = false;
  const h = await harness(
    {
      "turn/start": () => {
        if (script.hangTurnStart) return NO_RESPONSE;
        if (reject) throw Object.assign(new Error("ingress queue full"), { rpcCode: -32001 });
        return { turn: { id: `turn-${++turn}` } };
      },
      "thread/revert": () => ({}),
      "turn/steer": () => ({ turnId: `turn-${turn}` }),
      "thread/read": () => (script.read ? script.read() : turns()),
    },
    options,
  );
  const { sessionId } = h.runtime.createSession({
    mode: "build",
    ...(coordinator ? { policy: codexCoordinatorPolicy() } : {}),
  });
  const send = (prompt: string, requestId: string) =>
    h.runtime.prompt(sessionId, { prompt, requestId, attachments: [] });
  const ask = async (id: string, turnId = `turn-${turn}`) => {
    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId,
      item: {
        type: "agentMessage",
        id,
        text: "Choose",
        delivery: "async",
        questions: [{ title: "Choose", options: ["One", "Two"] }],
      },
    });
    await h.drain();
  };
  const finish = async (turnId = `turn-${turn}`) => {
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: turnId, status: "completed" },
    });
    await h.drain();
  };
  const ids = () => h.runtime.getActivitySnapshot(sessionId).asyncQuestionItemIds ?? [];
  await send("Start", "first");
  await ask("first-question");
  expect(ids()).toEqual(["first-question"]);
  return {
    h,
    sessionId,
    send,
    ask,
    finish,
    ids,
    rejectNext: () => {
      reject = true;
    },
  };
}

test("an ordinary coordinator follow-up supersedes earlier questions, mail and targeted answers do not", async () => {
  const { send, ask, finish, ids } = await conversation();
  await ask("second-question");
  await finish();
  expect(ids()).toEqual(["first-question", "second-question"]);
  await send("<orkestrator-peer-message>Update</orkestrator-peer-message>", "mail");
  await finish();
  await send("Answer", nativeAsyncQuestionRequestId("first-question"));
  await finish();
  // The backend matches targeted answers by id.
  expect(ids()).toContain("second-question");
  await send("New subject", "follow-up");
  expect(ids()).toEqual([]);
  await ask("fresh");
  expect(ids()).toEqual(["fresh"]);
});

test("a rejected follow-up leaves the open question intact", async () => {
  const { send, finish, ids, rejectNext } = await conversation();
  await finish();
  rejectNext();
  expect(await send("Follow-up", "rejected")).toMatchObject({ ok: false, status: 503 });
  expect(ids()).toEqual(["first-question"]);
});

test("rewinding a follow-up restores only surviving questions, even across a targeted reply", async () => {
  const { h, sessionId, send, ask, finish, ids } = await conversation();
  await ask("other");
  await finish();
  await send("Answer", nativeAsyncQuestionRequestId("first-question"));
  await finish();
  await send("New subject", "new");
  await ask("new-question");
  await finish();
  expect(ids()).toEqual(["new-question"]);
  const row = (await h.runtime.getMessages(sessionId))!.find(
    (message) => message.content === "New subject",
  )!;
  expect(await h.runtime.rewindMessages(sessionId, row.id)).toBe("rewound");
  expect(ids()).toContain("other");
  expect(ids()).not.toContain("new-question");
});

test("a coordinator steer supersedes earlier questions even if the old row renders again", async () => {
  const { h, sessionId, ask, finish, ids } = await conversation();
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe(
    "accepted",
  );
  const registry = h.runtime.getRegistry();
  const thread = registry.getThreadForSession(sessionId)!;
  const old = thread.messages.find((message) =>
    message.parts.some((part) => part.type === "async-question"),
  )!;
  registry.recordAsyncQuestionMessages(thread, old);
  expect(ids()).toEqual([]);
  await ask("fresh");
  await finish();
  expect(ids()).toEqual(["fresh"]);
});

test("a revised row that no longer carries a question withdraws its id", async () => {
  const { h, sessionId, ids } = await conversation();
  const registry = h.runtime.getRegistry();
  const thread = registry.getThreadForSession(sessionId)!;
  const row = thread.messages.find((message) =>
    message.parts.some((part) => part.type === "async-question"),
  )!;
  row.parts = [{ type: "text", content: "Resolved" }];
  registry.recordAsyncQuestionMessages(thread, row);
  expect(ids()).toEqual([]);
});

test("a detached coordinator cannot keep asking for a card absent from the reloaded transcript", async () => {
  const { h, sessionId, finish, ids } = await conversation();
  await finish();
  const registry = h.runtime.getRegistry();
  registry.detachThread("thread-1");
  expect(ids()).toEqual([]);
  expect(registry.getThreadForSession(sessionId)).toBeUndefined();
});

test("restoring a coordinator never revives a persisted id without a question card", async () => {
  const { h, sessionId, finish, ids } = await conversation();
  await finish();
  expect(ids()).toEqual(["first-question"]);
  await h.runtime.stop();
  writeRolloutWithTurns("thread-1", [{ turnId: "turn-1", user: "Start", assistant: "Choose" }]);
  const restored = await harness();
  const activity = () => restored.runtime.getActivitySnapshot(sessionId);
  expect(activity().activity).toBe("idle");
  expect(activity().asyncQuestionItemIds).toBeUndefined();
  const rows = await restored.runtime.getMessages(sessionId);
  expect(rows?.some((row) => row.content === "Choose")).toBe(true);
  expect(rows?.flatMap((row) => row.parts).some((part) => part.type === "async-question")).toBe(
    false,
  );
  expect(activity().asyncQuestionItemIds).toBeUndefined();
});

test("worker questions still span ordinary follow-ups and a bridge restart", async () => {
  const { h, sessionId, send, finish, ids } = await conversation(false);
  await finish();
  await send("New subject", "follow-up");
  await finish();
  expect(ids()).toEqual(["first-question"]);
  await h.runtime.stop();
  const restored = await harness();
  expect(restored.runtime.getActivitySnapshot(sessionId).asyncQuestionItemIds).toEqual([
    "first-question",
  ]);
});

test("a steer that loses its race with turn completion still supersedes the questions above it", async () => {
  const script: Script = {};
  const { h, sessionId, ask, finish, ids } = await conversation(true, script);
  await ask("earlier");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  script.read = () => {
    reads += 1;
    // The pre-steer check finds nothing; the ordering read after it waits.
    if (reads === 1) return turns();
    return gate.then(() =>
      turns({
        id: "turn-1",
        status: "completed",
        items: [
          user("first"),
          question("first-question"),
          question("earlier"),
          user("steer"),
          question("later"),
        ],
      }),
    );
  };
  const steered = h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer");
  await waitUntil(() => reads >= 2, "the post-steer ordering read never started");
  await ask("later");
  await finish();
  const thread = h.runtime.getRegistry().getThreadForSession(sessionId)!;
  await waitUntil(() => thread.activeTurn === null, "the turn never finished");
  release();
  expect(await steered).toBe("accepted");
  // No row was placed, but the questions above the steer are superseded and
  // the one app-server ordered after it stays.
  expect(ids()).toEqual(["later"]);
});

test("a steer confirmed only by a status read supersedes, a targeted one keeps its siblings", async () => {
  const script: Script = { read: () => turns() };
  const { h, sessionId, ask, ids } = await conversation(true, script);
  await ask("other");
  h.engine.steerTurn = async () => {
    throw new AppServerTimeoutError("turn/steer", 100);
  };
  const answer = nativeAsyncQuestionRequestId("first-question");
  expect(await h.runtime.steerSession(sessionId, "Answer", "turn-1", answer)).toBe("unknown");
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe("unknown");
  expect(ids()).toEqual(["first-question", "other"]);
  script.read = () =>
    turns({
      id: "turn-1",
      status: "inProgress",
      items: [
        user("first"),
        question("first-question"),
        question("other"),
        user(answer),
        user("steer"),
      ],
    });
  expect(await h.runtime.steerDispatchStatus(sessionId, answer)).toBe("dispatched");
  // The backend matches the answered card by its ID; the sibling stays open.
  expect(ids()).toEqual(["first-question", "other"]);
  expect(await h.runtime.steerDispatchStatus(sessionId, "steer")).toBe("dispatched");
  expect(ids()).toEqual([]);
  // A retry still places the row, and does not bring anything back.
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe(
    "accepted",
  );
  expect(ids()).toEqual([]);
});

test("a steer placed above a response already rendered keeps that response's question", async () => {
  let steerAttempted = false;
  const script: Script = {
    read: () =>
      turns({
        id: "turn-1",
        status: "inProgress",
        items: [
          user("first"),
          question("first-question"),
          ...(steerAttempted ? [user("steer"), question("later")] : []),
        ],
      }),
  };
  const { h, sessionId, ask, ids } = await conversation(true, script);
  h.engine.steerTurn = async () => {
    steerAttempted = true;
    throw new AppServerTimeoutError("turn/steer", 100);
  };
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe("unknown");
  // The steer did land: a later question renders before the retry places it.
  await ask("later");
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe(
    "accepted",
  );
  await h.drain();
  expect(ids()).toEqual(["later"]);
  const rows = (await h.runtime.getMessages(sessionId))!;
  const steer = rows.findIndex((row) => row.content === "New subject");
  expect(steer).toBeGreaterThan(rows.indexOf(questionRow(rows, "first-question")));
  expect(steer).toBeLessThan(rows.indexOf(questionRow(rows, "later")));
});

test("a steer placed by the live stream supersedes what is above it and keeps its reply's question", async () => {
  // History never catches up, so only the stream says which question follows.
  const { h, sessionId, ask, ids } = await conversation();
  expect(await h.runtime.steerSession(sessionId, "New subject", "turn-1", "steer")).toBe(
    "accepted",
  );
  expect(ids()).toEqual([]);
  // Asked by the response still running, before the model read the message.
  await ask("late");
  h.child().notify("item/started", {
    threadId: "thread-1",
    turnId: "turn-1",
    item: { ...user("steer"), id: "steer-item", content: [] },
  });
  await h.drain();
  expect(ids()).toEqual([]);
  await ask("reply");
  expect(ids()).toEqual(["reply"]);
});

test("a targeted answer placed by the live stream leaves the other cards open", async () => {
  const { h, sessionId, ask, ids } = await conversation();
  const answer = nativeAsyncQuestionRequestId("first-question");
  await h.runtime.steerSession(sessionId, "One", "turn-1", answer);
  await ask("late");
  h.child().notify("item/started", {
    threadId: "thread-1",
    turnId: "turn-1",
    item: { ...user(answer), id: "answer-item", content: [] },
  });
  await h.drain();
  expect(ids()).toEqual(["first-question", "late"]);
});

test("rows inserted above a follow-up never expose the questions it superseded", async () => {
  const { h, sessionId, send, ask, finish, ids } = await conversation();
  await finish();
  await send("New subject", "follow-up");
  await ask("fresh");
  expect(ids()).toEqual(["fresh"]);
  const registry = h.runtime.getRegistry();
  const thread = registry.getThreadForSession(sessionId)!;
  const marker = (id: string): NormalizedMessage => ({
    id,
    role: "system",
    content: "Context compacted",
    parts: [],
    createdAt: thread.messages[0]!.createdAt,
  });
  thread.messages.splice(0, 0, marker("marker-1"), marker("marker-2"));
  registry.recordAsyncQuestionMessages(thread, questionRow(thread.messages, "fresh"));
  expect(ids()).toEqual(["fresh"]);
  registry.recordAsyncQuestionMessages(thread, questionRow(thread.messages, "first-question"));
  expect(ids()).toEqual(["fresh"]);
});

test("goal carriers, mail and targeted answers sent as steers leave the other cards open", async () => {
  const { h, sessionId, ask, ids } = await conversation();
  await ask("other");
  for (const [input, requestId] of [
    ['<orkestrator-goal version="1">\nKeep going\n</orkestrator-goal>', "goal"],
    ["<orkestrator-peer-message>Update</orkestrator-peer-message>", "mail"],
    ["Answer", nativeAsyncQuestionRequestId("first-question")],
  ] as const) {
    expect(await h.runtime.steerSession(sessionId, input, "turn-1", requestId)).toBe("accepted");
    await h.drain();
    expect(ids()).toEqual(["first-question", "other"]);
  }
});

test("an ambiguous follow-up proven running at once supersedes the questions above it", async () => {
  const script: Script = {};
  const { h, send, ask, finish, ids } = await conversation(true, script);
  await finish();
  script.hangTurnStart = true;
  script.read = () =>
    turns(
      { id: "turn-1", status: "completed", items: [user("first"), question("first-question")] },
      { id: "turn-9", status: "inProgress", items: [user("follow-up")] },
    );
  const pending = send("New subject", "follow-up");
  await h.child().waitForRequest("turn/start", 2);
  h.child().exit(1);
  expect(await pending).toMatchObject({ ok: true, result: { turnId: "turn-9" } });
  await h.drain();
  expect(ids()).toEqual([]);
  await ask("fresh", "turn-9");
  expect(ids()).toEqual(["fresh"]);
});

for (const outcome of ["ran", "absent"] as const) {
  test(`a follow-up still recovering settles its questions once recovery proves it ${outcome}`, async () => {
    const script: Script = {};
    const { h, sessionId, send, finish, ids } = await conversation(true, script, {
      ambiguousRecoveryTimeoutMs: 20,
    });
    await finish();
    let readable = false;
    script.read = () => {
      if (!readable) throw new Error("thread/read unavailable");
      return turns(
        { id: "turn-1", status: "completed", items: [user("first"), question("first-question")] },
        ...(outcome === "ran"
          ? [{ id: "turn-9", status: "completed", items: [user("follow-up")] }]
          : []),
      );
    };
    // The write's answer is lost and the first reconciliation fails too, so
    // the dispatch stays recovering until the backstop replaces the child.
    const releaseRestart = holdBackstopRestart(h);
    const startTurn = h.engine.startTurn.bind(h.engine);
    h.engine.startTurn = async () => {
      throw new AppServerTimeoutError("turn/start", 100);
    };
    expect(await send("New subject", "follow-up")).toMatchObject({
      ok: true,
      result: { duplicate: true },
    });
    const registry = h.runtime.getRegistry();
    expect(registry.getThreadForSession(sessionId)?.phase).toBe("recovering");
    // Unproven: the follow-up supersedes nothing yet.
    expect(ids()).toEqual(["first-question"]);
    h.engine.startTurn = startTurn;
    readable = true;
    releaseRestart();
    await waitUntil(
      () => registry.getThreadForSession(sessionId)?.phase !== "recovering",
      "recovery never settled",
      5_000,
    );
    await h.drain();
    expect(ids()).toEqual(outcome === "ran" ? [] : ["first-question"]);
    // A rescan agrees: an undelivered row supersedes nothing.
    const thread = registry.getThreadForSession(sessionId)!;
    registry.recordAsyncQuestionMessages(thread, questionRow(thread.messages, "first-question"));
    expect(ids()).toEqual(outcome === "ran" ? [] : ["first-question"]);
  });
}

test("a targeted answer recovered late from an ambiguous dispatch keeps its siblings after a rewind", async () => {
  const script: Script = {};
  const { h, sessionId, send, ask, finish, ids } = await conversation(true, script, {
    ambiguousRecoveryTimeoutMs: 20,
  });
  await ask("other");
  await finish();
  const answer = nativeAsyncQuestionRequestId("first-question");
  let readable = false;
  script.read = () => {
    if (!readable) throw new Error("thread/read unavailable");
    return turns({ id: "turn-9", status: "completed", items: [user(answer)] });
  };
  const releaseRestart = holdBackstopRestart(h);
  const startTurn = h.engine.startTurn.bind(h.engine);
  h.engine.startTurn = async () => {
    throw new AppServerTimeoutError("turn/start", 100);
  };
  await send("Answer", answer);
  const registry = h.runtime.getRegistry();
  expect(registry.getThreadForSession(sessionId)?.phase).toBe("recovering");
  h.engine.startTurn = startTurn;
  readable = true;
  releaseRestart();
  await waitUntil(
    () => registry.getThreadForSession(sessionId)?.phase !== "recovering",
    "recovery never settled",
    5_000,
  );
  await h.drain();
  expect(ids()).toEqual(["first-question", "other"]);
  script.read = undefined;
  await send("New subject", "new");
  await finish();
  expect(ids()).toEqual([]);
  const row = (await h.runtime.getMessages(sessionId))!.find(
    (message) => message.content === "New subject",
  )!;
  expect(await h.runtime.rewindMessages(sessionId, row.id)).toBe("rewound");
  // The newest surviving user row is the recovered answer, which supersedes
  // nothing, so both cards are open again.
  expect(ids()).toEqual(["first-question", "other"]);
});

test("the question epoch holds through overflow and advances when a rewind withdraws a card", async () => {
  const { h, sessionId, send, ask, finish, ids } = await conversation();
  const epoch = () => h.runtime.getActivitySnapshot(sessionId).asyncQuestionEpoch;
  await finish();
  await send("New subject", "follow-up");
  const older = Array.from({ length: 64 }, (_, i) => `o${i + 1}`);
  for (const id of older) await ask(id);
  await finish();
  expect(ids()).toEqual(older);
  const full = epoch();
  // Mail supersedes nothing, so its question only pushes the oldest card out.
  await send("<orkestrator-peer-message>Update</orkestrator-peer-message>", "mail");
  await ask("new");
  await finish();
  expect(ids()).toEqual([...older.slice(1), "new"]);
  expect(epoch()).toBe(full);
  const mail = (await h.runtime.getMessages(sessionId))!.find((row) =>
    row.content.includes("orkestrator-peer-message"),
  )!;
  expect(await h.runtime.rewindMessages(sessionId, mail.id)).toBe("rewound");
  // The list is full again, so only the epoch can tell the backend that the
  // missing card was withdrawn rather than pushed out.
  expect(ids()).toEqual(older);
  expect(epoch()).not.toBe(full);
});
