import { describe, expect, test } from "bun:test";
import type { PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { NativeAgentBackgroundTaskSummary } from "@orkestrator/protocol/native-agent";
import type { ProviderSessionObservation } from "../agent-provider-contract.js";
import { recordPipelineSessionActivity } from "./session-activity.js";
import { pipeline, startBuilding, withService } from "./service-test-support.js";

function session(overrides: Partial<PipelineSession> = {}): PipelineSession {
  return {
    phase: "build",
    iteration: 0,
    sessionKey: "build-0",
    sdkSessionId: "sdk-build",
    status: "running",
    startedAt: "2026-12-06T20:00:00.000Z",
    label: "Build",
    ...overrides,
  };
}

const comparison: NativeAgentBackgroundTaskSummary = {
  id: "bash-1",
  status: "running",
  description: "Run the comparison",
  kind: "shell",
  toolUseId: "toolu_compare",
  startedAt: "2026-12-06T20:01:00.000Z",
  outputTail: "390 of 644",
};

describe("recordPipelineSessionActivity", () => {
  test("a task starting is a transition the caller saves at once", () => {
    const target = session();
    const change = recordPipelineSessionActivity(
      target,
      { backgroundTasks: [comparison], turn: { thinkingTokens: 400 } },
      true,
    );
    expect(change).toEqual({ changed: true, transition: true });
    expect(target.activity).toEqual({
      backgroundTasks: [comparison],
      turn: { thinkingTokens: 400 },
    });
  });

  test("output movement waits for the persist boundary", () => {
    const target = session({ activity: { backgroundTasks: [comparison] } });
    const change = recordPipelineSessionActivity(
      target,
      { backgroundTasks: [{ ...comparison, outputTail: "450 of 644" }] },
      true,
    );
    expect(change).toEqual({ changed: true, transition: false });
    expect(target.activity?.backgroundTasks?.[0]?.outputTail).toBe("450 of 644");
  });

  test("an unchanged report changes nothing", () => {
    const target = session();
    recordPipelineSessionActivity(target, { backgroundTasks: [comparison] }, true);
    const before = target.activity;
    expect(recordPipelineSessionActivity(target, { backgroundTasks: [comparison] }, true)).toEqual({
      changed: false,
      transition: false,
    });
    expect(target.activity).toBe(before);
  });

  test("a turn that ended keeps its tasks but no longer reports compacting", () => {
    const target = session({
      activity: { backgroundTasks: [comparison], turn: { compacting: true } },
    });
    const change = recordPipelineSessionActivity(
      target,
      { backgroundTasks: [comparison], turn: { compacting: true } },
      false,
    );
    expect(change).toEqual({ changed: true, transition: true });
    expect(target.activity).toEqual({ backgroundTasks: [comparison] });
  });

  test("a provider that reports nothing leaves the tasks, and drops a stale turn", () => {
    const kept = session({ activity: { backgroundTasks: [comparison] } });
    expect(recordPipelineSessionActivity(kept, undefined, false).changed).toBe(false);
    expect(kept.activity).toEqual({ backgroundTasks: [comparison] });

    const ended = session({ activity: { turn: { thinkingTokens: 100 } } });
    expect(recordPipelineSessionActivity(ended, undefined, false).changed).toBe(true);
    expect(ended.activity).toBeUndefined();
  });

  test("a read that reports only the turn keeps the tasks", () => {
    const target = session({ activity: { backgroundTasks: [comparison] } });
    recordPipelineSessionActivity(target, { turn: { compacting: true } }, true);
    expect(target.activity).toEqual({
      backgroundTasks: [comparison],
      turn: { compacting: true },
    });
  });

  test("an empty report clears what was there", () => {
    const target = session({ activity: { backgroundTasks: [comparison] } });
    expect(recordPipelineSessionActivity(target, { backgroundTasks: [] }, true)).toEqual({
      changed: true,
      transition: true,
    });
    expect(target.activity).toBeUndefined();
  });
});

describe("build stage activity", () => {
  test("keeps the stage's tasks through its background wait and after it ends", async () => {
    await withService(async (service, storage, provider) => {
      const { started } = await startBuilding(service, storage);
      let observation: ProviderSessionObservation = {
        status: "running",
        activity: { backgroundTasks: [comparison], turn: { compacting: true } },
      };
      Object.assign(provider, { observeSession: async () => observation });

      await service.advanceNow(started.id);
      expect((await pipeline(storage, started.id)).sessions[0]?.activity).toEqual({
        backgroundTasks: [comparison],
        turn: { compacting: true },
      });

      // The turn ends while the comparison runs on: the stage holds, and the
      // status line has nothing left to say about the turn.
      observation = {
        status: "idle",
        backgroundWorkLive: true,
        activity: { backgroundTasks: [comparison] },
      };
      await service.advanceNow(started.id);
      const waiting = await pipeline(storage, started.id);
      expect(waiting.phase).toBe("building");
      expect(waiting.sessions[0]).toMatchObject({
        awaitingBackgroundWork: true,
        activity: { backgroundTasks: [comparison] },
      });
      expect(waiting.sessions[0]?.activity?.turn).toBeUndefined();

      // The comparison settles and the stage moves on; its card keeps the end.
      const settled = {
        ...comparison,
        status: "completed" as const,
        settledAt: "2026-12-06T21:50:00.000Z",
      };
      observation = { status: "idle", activity: { backgroundTasks: [settled] } };
      await service.advanceNow(started.id);
      const finished = await pipeline(storage, started.id);
      expect(finished.phase).not.toBe("building");
      expect(finished.sessions[0]?.activity).toEqual({ backgroundTasks: [settled] });
    });
  });
});
