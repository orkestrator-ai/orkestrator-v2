import { describe, expect, test } from "bun:test";
import { normalizeClaudeBackgroundTasks } from "./claude-runtime.js";

describe("normalizeClaudeBackgroundTasks", () => {
  test("carries Claude's subagent type as the neutral agent role", () => {
    /*
     * A card the transcript cannot place has only the snapshot to read, so the
     * role is what tells a delegated agent from a backgrounded main session
     * when neither carries a description.
     */
    expect(
      normalizeClaudeBackgroundTasks({
        agent: { status: "running", subagentType: "Explore" },
        main: { status: "running", subagentType: " main-session " },
        shell: { status: "running", description: "Watch" },
      }),
    ).toEqual([
      { id: "agent", status: "running", agentRole: "Explore", cancellable: true },
      { id: "main", status: "running", agentRole: "main-session", cancellable: true },
      { id: "shell", status: "running", description: "Watch", cancellable: true },
    ]);
  });

  test("drops a role that is not a usable name rather than cutting it down", () => {
    expect(
      normalizeClaudeBackgroundTasks({
        blank: { status: "running", subagentType: "   " },
        number: { status: "running", subagentType: 7 },
        control: { status: "running", subagentType: "Explore\nInjected" },
        long: { status: "running", subagentType: "x".repeat(257) },
      }),
    ).toEqual([
      { id: "blank", status: "running", cancellable: true },
      { id: "number", status: "running", cancellable: true },
      { id: "control", status: "running", cancellable: true },
      { id: "long", status: "running", cancellable: true },
    ]);
  });

  test("carries task metadata in neutral terms", () => {
    const [task] = normalizeClaudeBackgroundTasks({
      "shell-1": {
        status: "killed",
        taskType: "local_bash",
        parentTaskId: "agent-1",
        command: "bun test",
        outputTail: "1 fail",
        lastToolName: "Bash",
        progressSummary: "  Running the suite  ",
        pausedMs: 1500,
        endReason: "worker_restart",
        ambient: true,
      },
    })!;
    expect(task).toMatchObject({
      kind: "shell",
      parentTaskId: "agent-1",
      command: "bun test",
      outputTail: "1 fail",
      lastToolName: "Bash",
      progressSummary: "Running the suite",
      pausedMs: 1500,
      endReason: "process-restart",
      ambient: true,
    });
  });

  test("carries a resume cleanup as its own end reason", () => {
    const [task] = normalizeClaudeBackgroundTasks({
      bfs6uwwmn: { status: "killed", endReason: "resume_cleanup" },
    })!;
    expect(task?.endReason).toBe("resume-cleanup");
  });

  test("projects whole-workflow counts when the snapshot omits the agent list", () => {
    const [outline, invalid] = normalizeClaudeBackgroundTasks({
      outline: {
        status: "running",
        taskType: "local_workflow",
        workflowAgentsOmitted: 80,
        workflowAgentCounts: {
          total: 80,
          running: 1,
          queued: 9,
          finished: 70,
          failed: 1,
          partial: true,
        },
      },
      invalid: {
        status: "running",
        taskType: "local_workflow",
        workflowAgentCounts: { total: 1, running: 2, queued: 0, finished: 0, failed: 0 },
      },
    })!;
    expect(outline).toMatchObject({
      workflowAgentsOmitted: 80,
      workflowAgentCounts: {
        total: 80,
        running: 1,
        queued: 9,
        finished: 70,
        failed: 1,
        partial: true,
      },
    });
    expect(outline?.workflowAgents).toBeUndefined();
    expect(invalid?.workflowAgentCounts).toBeUndefined();
  });

  test("carries a workflow's agents in neutral terms", () => {
    const [task] = normalizeClaudeBackgroundTasks({
      wf: {
        status: "running",
        taskType: "local_workflow",
        workflowAgentsOmitted: 2,
        workflowAgentCounts: { total: 8, running: 1, queued: 1, finished: 6, failed: 1 },
        workflowAgents: [
          { index: 0, label: "Plan", state: "done", durationMs: 4000, tokens: 10, toolCalls: 1 },
          { index: 1, label: "Skip", state: "error", skipped: true, error: "skipped by user" },
          {
            index: 2,
            label: "Build: saved",
            state: "progress",
            phaseTitle: "Build",
            agentId: "agent-2",
            agentType: "workflow-subagent",
            model: "claude-opus-5-5",
            lastToolName: "Edit",
            lastToolSummary: "Editing saved.tsx",
            startedAt: 0,
            cached: true,
          },
          { index: 3, label: "Build: later", state: "start", agentType: "Explore" },
          { index: 4, label: "Fail", state: "error", error: "boom" },
          { index: 5, label: "Cut", state: "error", error: "x", endedWithRun: "stopped" },
          { index: 6, label: "Bad", state: "exploded" },
          { index: -1, label: "Bad", state: "done" },
          { index: 7, label: "   ", state: "done" },
        ],
      },
    })!;
    expect(task?.workflowAgentsOmitted).toBe(2);
    expect(task?.workflowAgentCounts).toEqual({
      total: 8,
      running: 1,
      queued: 1,
      finished: 6,
      failed: 1,
    });
    expect(task?.workflowAgents?.map((agent) => [agent.index, agent.status])).toEqual([
      [0, "completed"],
      [1, "skipped"],
      [2, "running"],
      [3, "queued"],
      [4, "failed"],
      [5, "stopped"],
    ]);
    expect(task?.workflowAgents?.[0]).toEqual({
      index: 0,
      label: "Plan",
      status: "completed",
      totalTokens: 10,
      toolUses: 1,
      durationMs: 4000,
    });
    expect(task?.workflowAgents?.[3]?.agentRole).toBe("Explore");
    // The provider's agent id, and its default agent type, are not part of the protocol.
    expect(task?.workflowAgents?.[2]).toEqual({
      index: 2,
      label: "Build: saved",
      status: "running",
      phase: "Build",
      model: "claude-opus-5-5",
      lastToolName: "Edit",
      activity: "Editing saved.tsx",
      startedAt: "1970-01-01T00:00:00.000Z",
      cached: true,
    });
    expect(
      normalizeClaudeBackgroundTasks({ wf: { status: "running", workflowAgents: "nope" } }),
    ).toEqual([{ id: "wf", status: "running", cancellable: true }]);
  });

  test("maps every provider kind and preserves prompt and workflow name", () => {
    const kinds = {
      local_bash: "shell",
      local_agent: "agent",
      local_workflow: "workflow",
      remote_agent: "remote-agent",
      mcp_task: "mcp",
      monitor_mcp: "mcp",
      in_process_teammate: "teammate",
    } as const;
    for (const [taskType, kind] of Object.entries(kinds)) {
      expect(
        normalizeClaudeBackgroundTasks({
          task: { status: "running", taskType, prompt: "Review docs", workflowName: "spec" },
        }),
      ).toEqual([
        {
          id: "task",
          status: "running",
          kind,
          prompt: "Review docs",
          workflowName: "spec",
          cancellable: true,
        },
      ]);
    }
  });

  test("a settled task carries its duration and no stop control", () => {
    const [shell, agent, live, bogus] = normalizeClaudeBackgroundTasks({
      // The CLI's own figure (task_notification `duration_ms`) wins.
      shell: { status: "completed", startedAt: 1_000, endedAt: 9_000, durationMs: 4_250 },
      // Otherwise the distance between start and end.
      agent: { status: "failed", startedAt: 1_000, endedAt: 3_500 },
      // A running task has no duration yet, and can be stopped.
      live: { status: "running", startedAt: 1_000, durationMs: 50 },
      bogus: { status: "killed", startedAt: 5_000, endedAt: 1_000, durationMs: -1 },
    })!;
    expect(shell).toMatchObject({ durationMs: 4_250, cancellable: false });
    expect(agent).toMatchObject({ durationMs: 2_500, cancellable: false });
    expect(live?.durationMs).toBeUndefined();
    expect(live?.cancellable).toBe(true);
    expect(bogus?.durationMs).toBeUndefined();
    expect(bogus?.cancellable).toBe(false);
  });

  test("a bridge's own neutral kind and cancellable: false win", () => {
    const [cursorChild, acpChild, claudeTask] = normalizeClaudeBackgroundTasks({
      // A Cursor sub-agent: running, but the SDK has no per-child stop.
      cursorChild: { status: "running", kind: "agent", taskType: "local_bash", cancellable: false },
      // A neutral kind the Claude map does not know is still kept.
      acpChild: { status: "running", kind: "media" },
      // An unknown neutral kind falls back to the Claude task type.
      claudeTask: { status: "running", kind: "bogus", taskType: "local_agent" },
    })!;
    expect(cursorChild).toMatchObject({ kind: "agent", cancellable: false });
    expect(acpChild).toMatchObject({ kind: "media", cancellable: true });
    expect(claudeTask).toMatchObject({ kind: "agent", cancellable: true });
  });

  test("names an unknown task kind other and drops unusable metadata", () => {
    const [task] = normalizeClaudeBackgroundTasks({
      odd: {
        status: "running",
        taskType: "dream",
        parentTaskId: "bad\nid",
        pausedMs: -1,
        endReason: "boredom",
        ambient: "yes",
      },
    })!;
    expect(task?.kind).toBe("other");
    expect(task?.parentTaskId).toBeUndefined();
    expect(task?.pausedMs).toBeUndefined();
    expect(task?.endReason).toBeUndefined();
    expect(task?.ambient).toBeUndefined();
  });
});
