import { expect, test } from "bun:test";
import { nativeAsyncQuestionRequestId } from "@orkestrator/protocol/native-agent";
import { harness, writeRolloutWithTurns } from "./app-server-runtime-test-harness.js";
import { codexCoordinatorPolicy } from "./codex-config.js";

async function conversation(coordinator = true) {
  let turn = 0;
  let reject = false;
  const h = await harness({
    "turn/start": () => {
      if (reject) throw Object.assign(new Error("ingress queue full"), { rpcCode: -32001 });
      return { turn: { id: `turn-${++turn}` } };
    },
    "thread/revert": () => ({}),
    "turn/steer": () => ({ turnId: `turn-${turn}` }),
  });
  const { sessionId } = h.runtime.createSession({
    mode: "build",
    ...(coordinator ? { policy: codexCoordinatorPolicy() } : {}),
  });
  const send = (prompt: string, requestId: string) =>
    h.runtime.prompt(sessionId, { prompt, requestId, attachments: [] });
  const ask = async (id: string) => {
    h.child().notify("item/completed", {
      threadId: "thread-1",
      turnId: `turn-${turn}`,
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
  const finish = async () => {
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: `turn-${turn}`, status: "completed" },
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
