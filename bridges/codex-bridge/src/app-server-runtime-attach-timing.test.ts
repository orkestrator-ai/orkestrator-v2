/**
 * `codex.attached`: a detached thread re-attached by a read logs its resume
 * and replay phases, the replayed rollout's size and the open ID the backend
 * sent, and no transcript content.
 */
import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { activeRead } from "@orkestrator/protocol/node/open-timing";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  codexHome,
  harness,
  writeRolloutWithTurns,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";

useRuntimeHarness();

test("a re-attach logs its phases, rollout size and open ID", async () => {
  const logs = captureLogs();
  try {
    let clock = 1_000_000;
    const h = await harness({}, { now: () => clock, threadIdleMs: 1_000, sweepIntervalMs: 0 });
    const { sessionId } = h.runtime.createSession({ mode: "build" });
    await h.runtime.prompt(sessionId, { prompt: "hello", requestId: "req-1", attachments: [] });
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await h.drain();
    const secret = "private transcript text that must not be logged";
    writeRolloutWithTurns("thread-1", [{ turnId: "turn-1", user: "hello", assistant: secret }]);
    clock += 60_000;
    expect(await h.runtime.sweepIdle()).toMatchObject({ detached: 1 });

    const openId = "1d2c3b4a-5f6e-4d8c-9b0a-1f2e3d4c5b6a";
    const messages = await activeRead.run({ openId }, () => h.runtime.getMessages(sessionId));
    expect(messages?.length).toBeGreaterThan(0);
    const attached = logs.records().filter((r) => r.event === "codex.attached");
    expect(attached).toHaveLength(1);
    const fields = attached[0]!.fields!;
    expect(fields).toMatchObject({
      openId,
      rolloutBytes: statSync(join(codexHome, "sessions", "thread-1.jsonl")).size,
      rows: messages!.length,
      folded: 0,
    });
    expect(fields.resumeMs).toBeNumber();
    expect(fields.replayMs).toBeNumber();
    expect(logs.lines.join("\n")).not.toContain(secret);
  } finally {
    logs.restore();
  }
});
