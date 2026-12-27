/**
 * Where a message sent into a running turn stands in the live transcript.
 *
 * app-server echoes a steer as a live `userMessage` item, carrying the client
 * id, when the model picks it up: after everything the response before it
 * produced and before the first item of the reply. Thread history lags behind:
 * right after `turn/steer` is accepted it holds neither the message nor a
 * reply that is still streaming (pinned by `app-server/live-steer-order.test.ts`
 * on the real binary). These cases stream around that gap.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  codexHome,
  deferredSignal,
  harness,
  threadPayload,
  type Harness,
} from "./app-server-runtime-test-harness.js";
import { AppServerTimeoutError } from "./app-server/errors.js";
import type { NormalizedMessage } from "./messages/types.js";

type Handlers = NonNullable<Parameters<typeof harness>[0]>;

const TURN = { threadId: "thread-1", turnId: "turn-1" };

/**
 * History as app-server serves it around a steer: only the original prompt,
 * never the steer or anything still streaming. `gate` holds the read that
 * follows an accepted steer until the test releases it.
 */
function laggingHistory(gate?: { reading: () => void; release: Promise<void> }): Handlers {
  let steered = false;
  const payload = () => ({
    thread: threadPayload("thread-1", {
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          itemsView: "full",
          items: [{ type: "userMessage", clientId: "req-original" }],
        },
      ],
    }),
  });
  return {
    "turn/steer": () => {
      steered = true;
      return { turnId: "turn-1" };
    },
    "thread/read": () => {
      if (!steered || !gate) return payload();
      gate.reading();
      return gate.release.then(payload);
    },
  };
}

async function working(handlers: Handlers): Promise<{ h: Harness; sessionId: string }> {
  const h = await harness(handlers);
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, {
    prompt: "investigate",
    requestId: "req-original",
    attachments: [],
  });
  return { h, sessionId };
}

function delta(h: Harness, itemId: string, text: string): void {
  h.child().notify("item/agentMessage/delta", { ...TURN, itemId, delta: text });
}

function say(h: Harness, id: string, text: string): void {
  h.child().notify("item/completed", { ...TURN, item: { id, type: "agentMessage", text } });
}

function command(h: Harness, id: string): void {
  h.child().notify("item/completed", {
    ...TURN,
    item: { id, type: "commandExecution", command: id, status: "completed", aggregatedOutput: "" },
  });
}

/** The model picking a steer up, as app-server streams it: started, then completed. */
function pickUp(h: Harness, clientId: string | null, text: string): void {
  const item = {
    id: `item-${clientId}`,
    type: "userMessage",
    clientId,
    content: [{ type: "text", text, text_elements: [] }],
  };
  h.child().notify("item/started", { ...TURN, item });
  h.child().notify("item/completed", { ...TURN, item });
}

function finish(h: Harness): void {
  h.child().notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: "turn-1", status: "completed" },
  });
}

/** One entry per row: a user's text, or an assistant row's text and tool calls. */
function shape(messages: readonly NormalizedMessage[]): string[] {
  return messages
    .map((message) =>
      message.role === "user"
        ? `user: ${message.content}`
        : message.parts
            .map((part) => (part.type === "tool-invocation" ? `[${part.toolUseId}]` : part.content))
            .join(" "),
    )
    .filter((row) => row.length > 0);
}

/** What a reader sees now, without the attach or hydration `getMessages` may do. */
const live = (h: Harness, sessionId: string) =>
  shape(h.runtime.getCachedMessages(sessionId)!.messages);

describe("a message sent while Codex is working", () => {
  for (const [name, before, above] of [
    ["text", (h: Harness) => say(h, "before", "looking"), "looking"],
    ["a tool call", (h: Harness) => command(h, "before"), "[before]"],
  ] as const) {
    test(`stands above a reply that starts during the history read, after ${name}`, async () => {
      const reading = deferredSignal();
      const release = deferredSignal();
      const { h, sessionId } = await working(
        laggingHistory({ reading: reading.resolve, release: release.promise }),
      );
      before(h);
      await h.drain();

      const steering = h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
      await reading.promise;
      pickUp(h, "req-steer", "write notes");
      delta(h, "reply", "I'll write");
      await h.drain();
      release.resolve();
      expect(await steering).toBe("accepted");
      delta(h, "reply", " the notes");
      command(h, "after");
      await h.drain();

      const rows = [
        "user: investigate",
        above,
        "user: write notes",
        "I'll write the notes [after]",
      ];
      expect(live(h, sessionId)).toEqual(rows);
      finish(h);
      await h.drain();
      expect(live(h, sessionId)).toEqual(rows);
    });
  }

  test("stands above a reply that starts while queued notifications drain", async () => {
    let h!: Harness;
    const script = laggingHistory();
    const started = await working({
      ...script,
      "turn/steer": (params) => {
        const answer = script["turn/steer"]!(params);
        pickUp(h, "req-steer", "write notes");
        delta(h, "reply", "I'll write");
        return answer;
      },
    });
    h = started.h;
    delta(h, "before", "looking");
    await h.drain();

    expect(
      await h.runtime.steerSession(started.sessionId, "write notes", "turn-1", "req-steer"),
    ).toBe("accepted");
    await h.drain();
    expect(live(h, started.sessionId)).toEqual([
      "user: investigate",
      "looking",
      "user: write notes",
      "I'll write",
    ]);
  });

  test("moves below what the previous response still produced, once", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    expect(await h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer")).toBe(
      "accepted",
    );
    await h.drain();
    // Shown at once, below what was already on screen.
    expect(live(h, sessionId)).toEqual(["user: investigate", "looking", "user: write notes"]);

    // The interrupted response finishes: its text stays where it was, and a
    // call it still made is not an answer to the message.
    say(h, "before", "looking around");
    command(h, "late-call");
    await h.drain();
    const events = h.events.length;
    pickUp(h, "req-steer", "write notes");
    delta(h, "reply", "I'll write");
    await h.drain();

    const rows = [
      "user: investigate",
      "looking around",
      "[late-call]",
      "user: write notes",
      "I'll write",
    ];
    expect(live(h, sessionId)).toEqual(rows);
    // Readers are told once, about the same row.
    const sent = h.events
      .slice(events)
      .filter((event) => event.type === "message.updated")
      .map((event) => event.data!.message as NormalizedMessage)
      .filter((message) => message.role === "user");
    const row = h.runtime
      .getCachedMessages(sessionId)!
      .messages.find((message) => message.content === "write notes")!;
    expect(sent.map((message) => message.id)).toEqual([row.id]);
    finish(h);
    await h.drain();
    expect(live(h, sessionId)).toEqual(rows);
  });

  test("two messages keep the order they were sent, each above its answer", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    for (const id of ["one", "two"]) {
      expect(await h.runtime.steerSession(sessionId, id, "turn-1", `req-${id}`)).toBe("accepted");
    }
    pickUp(h, "req-one", "one");
    say(h, "answer-one", "first answer");
    pickUp(h, "req-two", "two");
    say(h, "answer-two", "second answer");
    await h.drain();
    expect(live(h, sessionId)).toEqual([
      "user: investigate",
      "looking",
      "user: one",
      "first answer",
      "user: two",
      "second answer",
    ]);
  });

  test("two messages picked up together stay in order at every step", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    await h.runtime.steerSession(sessionId, "one", "turn-1", "req-one");
    command(h, "between");
    await h.drain();
    await h.runtime.steerSession(sessionId, "two", "turn-1", "req-two");
    command(h, "late-call");
    await h.drain();

    const expected = [
      "user: investigate",
      "looking",
      "[between]",
      "[late-call]",
      "user: one",
      "user: two",
    ];
    // The second message was sent later, so it never shows above the first.
    pickUp(h, "req-one", "one");
    await h.drain();
    expect(live(h, sessionId)).toEqual(expected);
    pickUp(h, "req-two", "two");
    delta(h, "reply", "both");
    await h.drain();
    expect(live(h, sessionId)).toEqual([...expected, "both"]);
  });

  test("messages sent at the same moment keep their order when the first is recorded last", async () => {
    let steers = 0;
    const slow = deferredSignal();
    const script = laggingHistory();
    const { h, sessionId } = await working({
      ...script,
      "turn/steer": (params) => {
        const answer = script["turn/steer"]!(params);
        steers += 1;
        return steers === 1 ? slow.promise.then(() => answer) : answer;
      },
    });
    delta(h, "before", "looking");
    await h.drain();
    const first = h.runtime.steerSession(sessionId, "one", "turn-1", "req-one");
    await h.child().waitForRequest("turn/steer");
    expect(await h.runtime.steerSession(sessionId, "two", "turn-1", "req-two")).toBe("accepted");
    slow.resolve();
    expect(await first).toBe("accepted");
    await h.drain();
    expect(live(h, sessionId)).toEqual(["user: investigate", "looking", "user: one", "user: two"]);
  });

  test("is shown once when Codex never reports it in the live stream", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    expect(await h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer")).toBe(
      "accepted",
    );
    // An item with no client id names no steer.
    pickUp(h, null, "write notes");
    delta(h, "reply", "I'll write");
    finish(h);
    await h.drain();
    expect(live(h, sessionId)).toEqual([
      "user: investigate",
      "looking",
      "user: write notes",
      "I'll write",
    ]);
    expect(h.runtime.getStatus(sessionId)?.status).toBe("idle");
  });

  test("is not lost when the turn ends before the history read does", async () => {
    const reading = deferredSignal();
    const release = deferredSignal();
    const { h, sessionId } = await working(
      laggingHistory({ reading: reading.resolve, release: release.promise }),
    );
    delta(h, "before", "looking");
    await h.drain();
    const steering = h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
    await reading.promise;
    pickUp(h, "req-steer", "write notes");
    say(h, "reply", "done");
    finish(h);
    await h.drain();
    release.resolve();
    expect(await steering).toBe("accepted");
    await h.drain();
    expect(live(h, sessionId)).toEqual([
      "user: investigate",
      "looking",
      "user: write notes",
      "done",
    ]);
  });

  test("a retry after a lost answer neither sends nor shows it again", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    let sends = 0;
    h.engine.steerTurn = async () => {
      sends += 1;
      throw new AppServerTimeoutError("turn/steer", 100);
    };
    const steer = () => h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
    expect(await steer()).toBe("unknown");
    // It did land: the stream says so before history does.
    pickUp(h, "req-steer", "write notes");
    delta(h, "reply", "I'll write");
    await h.drain();
    expect(await steer()).toBe("accepted");
    await h.drain();
    expect(sends).toBe(1);
    expect(live(h, sessionId)).toEqual([
      "user: investigate",
      "looking",
      "user: write notes",
      "I'll write",
    ]);
  });

  test("a message app-server refused leaves nothing behind", async () => {
    const { h, sessionId } = await working({
      ...laggingHistory(),
      "turn/steer": () => {
        throw new Error("expectedTurnId does not match");
      },
    });
    delta(h, "before", "looking");
    await h.drain();
    expect(await h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer")).toBe(
      "mismatch",
    );
    delta(h, "before", " on");
    await h.drain();
    expect(live(h, sessionId)).toEqual(["user: investigate", "looking on"]);
  });

  test("reads in the same order when the conversation is reopened", async () => {
    const { h, sessionId } = await working(laggingHistory());
    delta(h, "before", "looking");
    await h.drain();
    await h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
    say(h, "before", "looking");
    command(h, "late-call");
    await h.drain();
    pickUp(h, "req-steer", "write notes");
    say(h, "reply", "I'll write");
    finish(h);
    await h.drain();

    // The rollout Codex writes for that turn, in the order it recorded it.
    const message = (role: string, type: string, text: string) => ({
      type: "response_item",
      payload: { type: "message", role, content: [{ type, text }] },
    });
    const records = [
      { type: "session_meta", payload: { id: "thread-1", cwd: "/tmp/ws" } },
      { type: "turn_context", payload: { turn_id: "turn-1", cwd: "/tmp/ws" } },
      message("user", "input_text", "investigate"),
      message("assistant", "output_text", "looking"),
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "late-call",
          arguments: JSON.stringify({ cmd: "late-call" }),
        },
      },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "late-call", output: "" },
      },
      message("user", "input_text", "write notes"),
      message("assistant", "output_text", "I'll write"),
    ];
    mkdirSync(join(codexHome, "sessions"), { recursive: true });
    writeFileSync(
      join(codexHome, "sessions", "thread-1.jsonl"),
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    );
    const reopened = await harness();
    const resumed = await reopened.runtime.resumeSession({ threadId: "thread-1" });
    const reloaded = shape((await reopened.runtime.getMessages(resumed.sessionId!))!);
    // A reload folds one response into one row; the order of what is said and
    // done is what must agree.
    expect(reloaded.join(" ")).toBe(live(h, sessionId).join(" "));
  });
});
