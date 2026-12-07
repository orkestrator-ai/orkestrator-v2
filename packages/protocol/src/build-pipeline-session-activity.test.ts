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

  test("keeps full output paths or omits them", () => {
    const outputFile = `/tmp/${"a".repeat(1_020)}`;
    const activity = pipelineSessionActivity({
      backgroundTasks: [
        task("long", { outputFile }),
        task("over-limit", { outputFile: outputFile.repeat(5) }),
      ],
    });
    expect(activity?.backgroundTasks?.[0]?.outputFile).toBe(outputFile);
    expect(activity?.backgroundTasks?.[1]?.outputFile).toBeUndefined();
    expect(isPipelineSessionActivity(activity)).toBe(true);
  });

  test("compacts long multibyte fields without losing live card identities or outcomes", () => {
    const detail = "界".repeat(1_000);
    const tasks = Array.from({ length: MAX_PIPELINE_SESSION_BACKGROUND_TASKS }, (_, index) =>
      task(`live-${index}`, {
        kind: "shell",
        description: detail,
        command: detail,
        progressSummary: detail,
        status: index % 2 === 0 ? "running" : "pending",
      }),
    );
    const activity = pipelineSessionActivity({ backgroundTasks: tasks });
    expect(isPipelineSessionActivity(activity)).toBe(true);
    expect(activity?.backgroundTasks?.map(({ id, status }) => ({ id, status }))).toEqual(
      tasks.map(({ id, status }) => ({ id, status })),
    );
  });

  test("counts the agents removed by both the row cap and the byte budget", () => {
    const workflowAgents = Array.from({ length: 30 }, (_, index) => ({
      index,
      label: `Agent ${index}`,
      status: "running" as const,
    }));
    for (const count of [17, 30]) {
      const activity = pipelineSessionActivity({
        backgroundTasks: [
          task("workflow", {
            workflowAgents: workflowAgents.slice(0, count),
            workflowAgentsOmitted: 2,
          }),
        ],
      });
      expect(activity?.backgroundTasks?.[0]?.workflowAgents).toHaveLength(16);
      expect(activity?.backgroundTasks?.[0]?.workflowAgentsOmitted).toBe(2 + count - 16);
    }
    const verboseAgents = workflowAgents.map((agent) => ({ ...agent, activity: "界".repeat(500) }));
    const pressured = pipelineSessionActivity({
      backgroundTasks: Array.from({ length: 5 }, (_, index) =>
        task(`workflow-${index}`, { workflowAgents: verboseAgents, workflowAgentsOmitted: 2 }),
      ),
    });
    expect(pressured?.backgroundTasks).toHaveLength(5);
    for (const task of pressured!.backgroundTasks!) {
      expect(task.workflowAgents).toBeUndefined();
      expect(task.workflowAgentsOmitted).toBe(32);
    }
    expect(isPipelineSessionActivity(pressured)).toBe(true);
  });

  test("a settled card survives an output tail crossing the byte budget", () => {
    const tasks = Array.from({ length: 20 }, (_, index) =>
      task(`task-${index}`, {
        status: index === 19 ? "completed" : "running",
        description: "界".repeat(1_000),
      }),
    );
    const before = pipelineSessionActivity({ backgroundTasks: tasks });
    const after = pipelineSessionActivity({
      backgroundTasks: tasks.map((entry) => ({ ...entry, outputTail: "界".repeat(1_000) })),
    });
    expect(before).not.toEqual(after);
    expect(after?.backgroundTasks).toHaveLength(tasks.length);
    expect(isPipelineSessionActivityTransition(before, after)).toBe(false);
    expect(isPipelineSessionActivityTransition(after, before)).toBe(false);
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
