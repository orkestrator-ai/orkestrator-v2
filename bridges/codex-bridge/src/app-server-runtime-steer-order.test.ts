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
  waitUntil,
  type Harness,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import { AppServerTimeoutError } from "./app-server/errors.js";
import type { NormalizedMessage } from "./messages/types.js";

useRuntimeHarness();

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

/**
 * Holds the history read that follows `requestId`'s acceptance until released;
 * it then names `followingItemIds` after the message. Every other read finds
 * nothing.
 */
function holdOrderingRead(h: Harness, requestId: string, followingItemIds: string[]) {
  const reading = deferredSignal();
  const release = deferredSignal();
  let reads = 0;
  h.engine.reconcileRequest = async (_threadId, id) => {
    if (id !== requestId) return { result: "absent" };
    reads += 1;
    // The first read is the one before the send.
    if (reads === 1) return { result: "absent" };
    reading.resolve();
    await release.promise;
    return { result: "attach", turnId: "turn-1", precedingItemIds: [], followingItemIds };
  };
  return { reading: reading.promise, release: release.resolve };
}

const record = {
  message: (role: "user" | "assistant", text: string) => ({
    type: "response_item",
    payload: {
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  }),
  command: (id: string) => [
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: id,
        arguments: JSON.stringify({ cmd: id }),
      },
    },
    { type: "response_item", payload: { type: "function_call_output", call_id: id, output: "" } },
  ],
};

/** The rows of the conversation reopened from the rollout Codex wrote for the turn. */
async function reopened(records: readonly object[]): Promise<string[]> {
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  const lines = [
    { type: "session_meta", payload: { id: "thread-1", cwd: "/tmp/ws" } },
    { type: "turn_context", payload: { turn_id: "turn-1", cwd: "/tmp/ws" } },
    ...records,
  ];
  writeFileSync(
    join(codexHome, "sessions", "thread-1.jsonl"),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  const again = await harness();
  const resumed = await again.runtime.resumeSession({ threadId: "thread-1" });
  return shape((await again.runtime.getMessages(resumed.sessionId!))!);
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

  test("a message recorded after a later one still stands above its own answer", async () => {
    const { h, sessionId } = await working(laggingHistory());
    command(h, "before");
    await h.drain();
    const ordering = holdOrderingRead(h, "req-one", ["answer-one"]);
    const first = h.runtime.steerSession(sessionId, "one", "turn-1", "req-one");
    await ordering.reading;
    // Its answer opens a row, then the second message is recorded below that.
    // Neither is reported in the live stream.
    say(h, "answer-one", "first answer");
    await h.drain();
    expect(await h.runtime.steerSession(sessionId, "two", "turn-1", "req-two")).toBe("accepted");
    ordering.release();
    expect(await first).toBe("accepted");
    say(h, "answer-two", "second answer");
    await h.drain();
    expect(live(h, sessionId)).toEqual([
      "user: investigate",
      "[before]",
      "user: one",
      "first answer",
      "user: two",
      "second answer",
    ]);
  });

  for (const [name, before, above] of [
    ["splits the row holding both", (h: Harness) => say(h, "before", "looking"), "looking"],
    ["goes above the reply's own row", (h: Harness) => command(h, "before"), "[before]"],
  ] as const) {
    test(`a late live item leaves it where history put it: ${name}`, async () => {
      const { h, sessionId } = await working(laggingHistory());
      before(h);
      await h.drain();
      const ordering = holdOrderingRead(h, "req-steer", ["reply"]);
      const steering = h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
      await ordering.reading;
      say(h, "reply", "I'll write");
      await h.drain();
      ordering.release();
      expect(await steering).toBe("accepted");
      await h.drain();
      const rows = ["user: investigate", above, "user: write notes", "I'll write"];
      expect(live(h, sessionId)).toEqual(rows);

      pickUp(h, "req-steer", "write notes");
      await h.drain();
      expect(live(h, sessionId)).toEqual(rows);
      say(h, "more", "the notes");
      await h.drain();
      expect(live(h, sessionId)).toEqual([...rows.slice(0, -1), "I'll write the notes"]);
    });
  }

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

  test("a turn that ends first, with no live item, leaves the message to a reopen", async () => {
    const { h, sessionId } = await working(laggingHistory());
    say(h, "before", "looking");
    await h.drain();
    const ordering = holdOrderingRead(h, "req-steer", ["reply"]);
    const steer = () => h.runtime.steerSession(sessionId, "write notes", "turn-1", "req-steer");
    const steering = steer();
    await ordering.reading;
    pickUp(h, null, "write notes");
    say(h, "reply", "done");
    finish(h);
    const thread = h.runtime.getRegistry().getThreadForSession(sessionId)!;
    await waitUntil(() => thread.activeTurn === null, "the turn never finished");
    ordering.release();
    // Delivered, so never reported as unsent and never sent again. Its place is
    // inside a finished row, so no row is shown rather than one below the reply.
    expect(await steering).toBe("accepted");
    expect(await steer()).toBe("accepted");
    await h.drain();
    expect(h.child().requests.filter(({ method }) => method === "turn/steer")).toHaveLength(1);
    expect(live(h, sessionId)).toEqual(["user: investigate", "looking done"]);
    expect(h.runtime.getStatus(sessionId)?.status).toBe("idle");

    const reloaded = await reopened([
      record.message("user", "investigate"),
      record.message("assistant", "looking"),
      record.message("user", "write notes"),
      record.message("assistant", "done"),
    ]);
    expect(reloaded).toEqual(["user: investigate", "looking", "user: write notes", "done"]);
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

  for (const [name, held] of [
    ["first", 1],
    ["second", 2],
  ] as const) {
    test(`a live item that arrives during a retry's ${name} history read stops a second send`, async () => {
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

      const reading = deferredSignal();
      const release = deferredSignal();
      let reads = 0;
      h.engine.reconcileRequest = async () => {
        reads += 1;
        if (reads === held) {
          reading.resolve();
          await release.promise;
        }
        return { result: "absent" };
      };
      const retry = steer();
      await reading.promise;
      pickUp(h, "req-steer", "write notes");
      delta(h, "reply", "I'll write");
      await h.drain();
      release.resolve();
      expect(await retry).toBe("accepted");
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
  }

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

    // In the order Codex records the turn.
    const reloaded = await reopened([
      record.message("user", "investigate"),
      record.message("assistant", "looking"),
      ...record.command("late-call"),
      record.message("user", "write notes"),
      record.message("assistant", "I'll write"),
    ]);
    // A reload folds one response into one row; the order of what is said and
    // done is what must agree.
    expect(reloaded.join(" ")).toBe(live(h, sessionId).join(" "));
  });
});
