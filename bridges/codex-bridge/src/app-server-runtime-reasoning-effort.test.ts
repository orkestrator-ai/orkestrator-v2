/**
 * A session's reasoning level is sent on every `turn/start`, so a control
 * update between turns changes the next turn's effort. Persistent is the case
 * that matters: Codex turns it on and off per turn, from the effort alone.
 */
import { describe, expect, test } from "bun:test";

import { harness, type Harness } from "./app-server-runtime-test-harness.js";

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
