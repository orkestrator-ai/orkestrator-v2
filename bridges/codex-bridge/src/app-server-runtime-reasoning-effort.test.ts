/**
 * A session's reasoning level is sent on every `turn/start`, so a control
 * update between turns changes the next turn's effort. Persistent is the case
 * that matters: Codex turns it on and off per turn, from the effort alone.
 */
import { describe, expect, test } from "bun:test";

import {
  codexHome,
  harness,
  threadPayload,
  type Harness,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";
import { BridgeSessionStore } from "./sessions/persistence.js";

useRuntimeHarness();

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

/** The effort the bridge's session store holds for one session. */
async function persistedEffort(
  sessionId: string,
  now: () => number = Date.now,
): Promise<string | undefined> {
  // Read at the runtime's clock, or retention would hide a fake-clock record.
  const store = new BridgeSessionStore({ codexHome, cwd: "/tmp/ws", now });
  const record = (await store.load()).find((entry) => entry.bridgeSessionId === sessionId);
  return record && "config" in record ? record.config.reasoningEffort : undefined;
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not reached");
}

describe("re-attaching a Codex thread restores its effort", () => {
  /** A resume answer whose effort the test sets per call. */
  function resumeAnswering(effort: () => string | undefined) {
    return {
      ...numberedTurns(),
      "thread/resume": () => ({
        thread: threadPayload("thread-1"),
        model: "astra",
        ...(effort() ? { reasoningEffort: effort() } : {}),
      }),
    };
  }

  test("after an idle detach, the next request adopts and persists the thread's effort", async () => {
    let clock = 1_000_000;
    let restored: string | undefined;
    const h = await harness(
      resumeAnswering(() => restored),
      {
        now: () => clock,
        threadIdleMs: 1_000,
        sweepIntervalMs: 0,
      },
    );
    const { sessionId } = (await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" }))!;
    expect((await h.runtime.getConfig(sessionId))?.modelReasoningEffort).toBeUndefined();

    clock += 60_000;
    expect(await h.runtime.sweepIdle()).toMatchObject({ detached: 1 });
    restored = "persistent";
    await h.runtime.prompt(sessionId, { prompt: "continue", requestId: "req-1", attachments: [] });
    await h.child().waitForRequest("turn/start", 1);

    expect(turnStarts(h)[0]?.params.effort).toBe("persistent");
    expect(await h.runtime.getConfig(sessionId)).toMatchObject({
      model: "astra",
      modelReasoningEffort: "persistent",
    });
    expect(
      h.events.some(
        (event) =>
          event.type === "session.updated" &&
          event.sessionId === sessionId &&
          (event.data as { modelReasoningEffort?: string }).modelReasoningEffort === "persistent",
      ),
    ).toBe(true);
    await eventually(async () => (await persistedEffort(sessionId, () => clock)) === "persistent");
    complete(h, "turn-1");
    await h.drain();
  });

  test("a controlled restart's resume adopts the thread's effort", async () => {
    let fingerprint = "sha256:one";
    let restored: string | undefined;
    const h = await harness(
      resumeAnswering(() => restored),
      {
        fingerprintEnvironment: () => fingerprint,
      },
    );
    const { sessionId } = (await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" }))!;
    await h.runtime.prompt(sessionId, { prompt: "first", requestId: "req-1", attachments: [] });
    await h.child().waitForRequest("turn/start", 1);
    complete(h, "turn-1");
    await h.drain();
    expect(turnStarts(h)[0]?.params.effort ?? undefined).toBeUndefined();

    fingerprint = "sha256:two";
    restored = "persistent";
    await h.runtime.prompt(sessionId, { prompt: "second", requestId: "req-2", attachments: [] });
    await h.child().waitForRequest("turn/start", 1);

    expect(h.children).toHaveLength(2);
    expect(turnStarts(h)[0]?.params.effort).toBe("persistent");
    expect((await h.runtime.getConfig(sessionId))?.modelReasoningEffort).toBe("persistent");
    await eventually(async () => (await persistedEffort(sessionId)) === "persistent");
    complete(h, "turn-1");
    await h.drain();
  });

  test("an edit made while the resume is in flight is kept and persisted", async () => {
    let clock = 1_000_000;
    const gatedResumes: Array<() => void> = [];
    let gated = false;
    const h = await harness(
      {
        ...numberedTurns(),
        "thread/resume": () => {
          const answer = {
            thread: threadPayload("thread-1"),
            model: "astra",
            reasoningEffort: "persistent",
          };
          if (!gated) return { ...answer, reasoningEffort: undefined };
          return new Promise((resolve) => gatedResumes.push(() => resolve(answer)));
        },
      },
      { now: () => clock, threadIdleMs: 1_000, sweepIntervalMs: 0 },
    );
    const { sessionId } = (await h.runtime.resumeSession({ threadId: "thread-1", mode: "build" }))!;
    clock += 60_000;
    expect(await h.runtime.sweepIdle()).toMatchObject({ detached: 1 });

    gated = true;
    const prompted = h.runtime.prompt(sessionId, {
      prompt: "continue",
      requestId: "req-1",
      attachments: [],
    });
    await h.child().waitForRequest("thread/resume", 2);
    // The user picks High while the prompt's resume is still in flight. The
    // update re-attaches too; its own resume answers at once.
    gated = false;
    const updated = h.runtime.updateConfig(sessionId, {
      mode: "build",
      model: "astra",
      modelReasoningEffort: "high",
    });
    await Promise.race([updated, new Promise((resolve) => setTimeout(resolve, 50))]);
    for (const release of gatedResumes.splice(0)) release();
    expect(await updated).toBe("updated");
    await prompted;
    await h.child().waitForRequest("turn/start", 1);

    expect(turnStarts(h)[0]?.params.effort).toBe("high");
    expect((await h.runtime.getConfig(sessionId))?.modelReasoningEffort).toBe("high");
    await eventually(async () => (await persistedEffort(sessionId, () => clock)) === "high");
    complete(h, "turn-1");
    await h.drain();
  });
});
