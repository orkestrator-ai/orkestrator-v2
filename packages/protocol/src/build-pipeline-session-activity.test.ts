import { describe, expect, test } from "bun:test";
import {
  MAX_PIPELINE_SESSION_ACTIVITY_BYTES,
  MAX_PIPELINE_SESSION_BACKGROUND_TASKS,
  isPipelineSessionActivity,
  isPipelineSessionActivityTransition,
  pipelineSessionActivity,
} from "./build-pipeline-session-activity.js";
import type { NativeAgentBackgroundTaskSummary } from "./native-agent.js";

function task(
  id: string,
  fields: Partial<NativeAgentBackgroundTaskSummary> = {},
): NativeAgentBackgroundTaskSummary {
  return { id, status: "running", description: `Task ${id}`, ...fields };
}

describe("pipelineSessionActivity", () => {
  test("keeps the tasks and turn activity a stage view draws", () => {
    const activity = pipelineSessionActivity({
      backgroundTasks: [
        task("b1", {
          kind: "shell",
          command: "bun run compare",
          outputTail: "390 of 644",
          startedAt: "2026-12-06T21:00:00.000Z",
          toolUseId: "toolu_1",
          cancellable: true,
          usage: { totalTokens: 10, toolUses: 1, durationMs: 5 },
        }),
      ],
      turn: { compacting: true, thinkingTokens: 1200 },
    });
    expect(activity).toEqual({
      backgroundTasks: [
        {
          id: "b1",
          status: "running",
          description: "Task b1",
          kind: "shell",
          command: "bun run compare",
          outputTail: "390 of 644",
          startedAt: "2026-12-06T21:00:00.000Z",
          toolUseId: "toolu_1",
          cancellable: true,
          usage: { totalTokens: 10, toolUses: 1, durationMs: 5 },
        },
      ],
      turn: { compacting: true, thinkingTokens: 1200 },
    });
    expect(isPipelineSessionActivity(activity)).toBe(true);
  });

  test("is undefined when there is nothing to show", () => {
    expect(pipelineSessionActivity({})).toBeUndefined();
    expect(pipelineSessionActivity({ backgroundTasks: [], turn: {} })).toBeUndefined();
    expect(
      pipelineSessionActivity({ backgroundTasks: [{ id: "x", status: "exploded" }, null, 3] }),
    ).toBeUndefined();
  });

  test("drops unknown fields and values of the wrong type", () => {
    const activity = pipelineSessionActivity({
      backgroundTasks: [
        {
          id: "b1",
          status: "completed",
          description: 42,
          kind: "spaceship",
          secret: "not kept",
          usage: { totalTokens: -1, toolUses: 1, durationMs: 1 },
        },
      ],
    });
    expect(activity).toEqual({ backgroundTasks: [{ id: "b1", status: "completed" }] });
  });

  test("clamps long text, keeping the end of an output tail", () => {
    const tail = `${"a".repeat(5_000)}LATEST`;
    const activity = pipelineSessionActivity({
      backgroundTasks: [task("b1", { outputTail: tail, prompt: "p".repeat(5_000) })],
    });
    const kept = activity!.backgroundTasks![0]!;
    expect(kept.outputTail!.endsWith("LATEST")).toBe(true);
    expect(kept.outputTail!.length).toBe(1_000);
    expect(kept.prompt!.length).toBe(1_000);
    expect(isPipelineSessionActivity(activity)).toBe(true);
  });

  test("keeps live tasks and the most recently settled ones, in snapshot order", () => {
    const settled = Array.from({ length: 40 }, (_, index) =>
      task(`s${index}`, {
        status: "completed",
        settledAt: new Date(Date.UTC(2026, 11, 6, 0, index)).toISOString(),
      }),
    );
    const live = task("live");
    const activity = pipelineSessionActivity({ backgroundTasks: [live, ...settled] });
    const ids = activity!.backgroundTasks!.map((entry) => entry.id);
    expect(ids).toHaveLength(MAX_PIPELINE_SESSION_BACKGROUND_TASKS);
    expect(ids[0]).toBe("live");
    expect(ids).toContain("s39");
    expect(ids).not.toContain("s0");
    expect(ids.slice(1)).toEqual(
      ids.slice(1).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))),
    );
  });

  test("fits the byte budget by shedding settled detail before live tasks", () => {
    const big = "x".repeat(4_000);
    const tasks = Array.from({ length: MAX_PIPELINE_SESSION_BACKGROUND_TASKS }, (_, index) =>
      task(`t${index}`, {
        status: index < 4 ? "running" : "completed",
        settledAt: index < 4 ? undefined : new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        description: big,
        error: big,
        summary: big,
        progressSummary: big,
        command: big,
        prompt: big,
        outputTail: big,
      }),
    );
    const activity = pipelineSessionActivity({ backgroundTasks: tasks });
    expect(isPipelineSessionActivity(activity)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(activity)).byteLength).toBeLessThanOrEqual(
      MAX_PIPELINE_SESSION_ACTIVITY_BYTES,
    );
    const ids = activity!.backgroundTasks!.map((entry) => entry.id);
    for (const liveId of ["t0", "t1", "t2", "t3"]) expect(ids).toContain(liveId);
    expect(activity!.backgroundTasks!.find((entry) => entry.id === "t0")!.outputTail).toBeDefined();
  });
});

describe("isPipelineSessionActivity", () => {
  test("rejects shapes the sanitizer never produces", () => {
    expect(isPipelineSessionActivity(null)).toBe(false);
    expect(isPipelineSessionActivity({ backgroundTasks: "nope" })).toBe(false);
    expect(isPipelineSessionActivity({ backgroundTasks: [{ id: "", status: "running" }] })).toBe(
      false,
    );
    expect(
      isPipelineSessionActivity({ backgroundTasks: [{ id: "a", status: "running", prompt: 3 }] }),
    ).toBe(false);
    expect(
      isPipelineSessionActivity({
        backgroundTasks: [{ id: "a", status: "running", prompt: "p".repeat(1_001) }],
      }),
    ).toBe(false);
    expect(isPipelineSessionActivity({ turn: { compacting: false } })).toBe(false);
    expect(
      isPipelineSessionActivity({
        backgroundTasks: Array.from({ length: MAX_PIPELINE_SESSION_BACKGROUND_TASKS + 1 }, (_, i) =>
          task(`t${i}`),
        ),
      }),
    ).toBe(false);
  });
});

describe("isPipelineSessionActivityTransition", () => {
  const running = { backgroundTasks: [task("a")] };
  test("a task starting, settling or going away is a transition", () => {
    expect(isPipelineSessionActivityTransition(undefined, running)).toBe(true);
    expect(
      isPipelineSessionActivityTransition(running, {
        backgroundTasks: [task("a", { status: "completed" })],
      }),
    ).toBe(true);
    expect(isPipelineSessionActivityTransition(running, undefined)).toBe(true);
  });

  test("compaction starting or ending is a transition", () => {
    expect(isPipelineSessionActivityTransition(undefined, { turn: { compacting: true } })).toBe(
      true,
    );
    expect(isPipelineSessionActivityTransition({ turn: { compacting: true } }, undefined)).toBe(
      true,
    );
  });

  test("output and token movement is not", () => {
    expect(
      isPipelineSessionActivityTransition(running, {
        backgroundTasks: [task("a", { outputTail: "more" })],
        turn: { thinkingTokens: 500 },
      }),
    ).toBe(false);
  });
});
