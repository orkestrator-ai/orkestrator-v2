/**
 * A session's reasoning level is sent on every `turn/start`, so a control
 * update between turns changes the next turn's effort. Persistent is the case
 * that matters: Codex turns it on and off per turn, from the effort alone.
 */
import { describe, expect, test } from "bun:test";

import { harness, threadPayload, type Harness } from "./app-server-runtime-test-harness.js";

function numberedTurns(): Record<string, () => unknown> {
  let turns = 0;
  return { "turn/start": () => ({ turn: { id: `turn-${++turns}` } }) };
}

function turnStarts(h: Harness) {
  return h.child().requests.filter((request) => request.method === "turn/start");
}

function complete(h: Harness, turnId: string): void {
  h.child().notify("turn/completed", {
    threadId: "thread-1",
    turn: { id: turnId, status: "completed" },
  });
}

describe("reasoning effort across turns", () => {
  test("a control update moves the next turn from Persistent to High", async () => {
    const h = await harness(numberedTurns());
    const { sessionId } = h.runtime.createSession({
      mode: "build",
      modelReasoningEffort: "persistent",
    });

    await h.runtime.prompt(sessionId, { prompt: "first", requestId: "req-1", attachments: [] });
    await h.child().waitForRequest("turn/start", 1);
    complete(h, "turn-1");
    await h.drain();
    expect(h.runtime.getStatus(sessionId)).toMatchObject({ status: "idle" });

    expect(
      await h.runtime.updateConfig(sessionId, { mode: "build", modelReasoningEffort: "high" }),
    ).toBe("updated");
    await h.runtime.prompt(sessionId, { prompt: "second", requestId: "req-2", attachments: [] });
    await h.child().waitForRequest("turn/start", 2);
    complete(h, "turn-2");
    await h.drain();

    expect(turnStarts(h).map((request) => request.params.effort)).toEqual(["persistent", "high"]);
  });
});

describe("resuming a Codex thread", () => {
  test.each([
    [{}, "persistent"],
    [{ model: "astra", modelReasoningEffort: "high" }, "high"],
    [{ model: "sol" }, undefined],
  ] as const)("uses the resumed effort unless overridden by %j", async (overrides, expected) => {
    const h = await harness({
      ...numberedTurns(),
      "thread/resume": () => ({
        thread: threadPayload("thread-1"),
        model: "astra",
        reasoningEffort: "persistent",
      }),
    });
    const resumed = await h.runtime.resumeSession({
      threadId: "thread-1",
      mode: "build",
      ...overrides,
    });
    const sessionId = resumed!.sessionId;
    const config = await h.runtime.getConfig(sessionId);
    expect(config?.model).toBe("model" in overrides ? overrides.model : "astra");
    expect(config?.modelReasoningEffort).toBe(expected);
    await h.runtime.prompt(sessionId, { prompt: "continue", requestId: "req-1", attachments: [] });
    await h.child().waitForRequest("turn/start", 1);
    expect(turnStarts(h)[0]?.params.effort ?? undefined).toBe(expected);
    complete(h, "turn-1");
    await h.drain();
  });

  test("a settings notification can supply a missing effort but cannot undo a user edit", async () => {
    const h = await harness();
    const { sessionId } = (await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" }))!;
    const notify = () =>
      h.child().notify("thread/settings/updated", {
        threadId: "thread-1",
        threadSettings: { model: "astra", effort: "persistent" },
      });
    notify();
    await h.drain();
    expect(await h.runtime.getConfig(sessionId)).toMatchObject({
      model: "astra",
      modelReasoningEffort: "persistent",
    });
    await h.runtime.updateConfig(sessionId, {
      mode: "build",
      model: "astra",
      modelReasoningEffort: "high",
    });
    notify();
    await h.drain();
    expect((await h.runtime.getConfig(sessionId))?.modelReasoningEffort).toBe("high");
  });
});
