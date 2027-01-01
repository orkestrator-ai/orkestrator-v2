import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { describe, expect, test } from "bun:test";
import type { ClaudeMessage, ClaudeMessagePart } from "@/lib/claude-types";
import type { NativeMessage } from "./native-message-types";
import { buildPromptWithTranscriptAnnotations } from "./transcript-annotations";
import {
  applyClaudeBackgroundTaskStates,
  childBackgroundTasksByParent,
  coalesceAdjacentToolMessages,
  collectRenderedBackgroundTaskIds,
  dedupeStreamedNativeParts,
  dropEmptyThinkingParts,
  findPreviousNativeMessage,
  getNativeSourceMessageId,
  groupNativeAgentActivity,
  groupNativeToolActivity,
  isTaskTool,
  messageHasVisibleContent,
  normalizeClaudeMessage,
  normalizeClaudeMessages,
  normalizeClaudeMessagesForDisplay,
  normalizeClaudePart,
  normalizeNativeMessage,
  normalizeNativeMessages,
  parseNativeAttachmentsFromContent,
  rowlessBackgroundTaskMessages,
  splitAssistantTranscriptBlocks,
} from "./native-message-adapters";

describe("Claude activity in the shared native transcript", () => {
  /*
   * The Claude bridge reports subagents and background tasks as ordinary tool
   * rows. These cover the join that lets the shared transcript render them as
   * the same agent card every other provider gets, rather than as flat tool
   * rows plus a Claude-only list beside the transcript.
   */
  const agentLaunch = (toolState: NativeMessage["parts"][number]["toolState"]): NativeMessage => ({
    id: "assistant-agent",
    role: "assistant",
    content: "",
    createdAt: "2026-08-16T10:00:00.000Z",
    parts: [
      {
        type: "tool-invocation",
        content: "Agent",
        toolName: "Agent",
        toolUseId: "agent-1",
        toolState,
        toolArgs: { description: "Review the bridge" },
      },
      {
        type: "tool-invocation",
        content: "Read",
        toolName: "Read",
        toolUseId: "child-1",
        toolState: "success",
        parentTaskUseId: "agent-1",
        toolArgs: { file_path: "/w/bridge.ts" },
      },
    ],
  });

  test.each([
    ["pending", "active"],
    ["success", "finished"],
    ["failure", "failed"],
  ] as const)(
    "promotes a %s foreground subagent launch into an agent card",
    (toolState, expectedAgentState) => {
      const [decorated] = applyClaudeBackgroundTaskStates([agentLaunch(toolState)], {});
      expect(decorated?.parts[0]?.agentState).toBe(expectedAgentState);

      const [normalized] = normalizeNativeMessages([decorated!]);
      const group = normalized?.parts[0];
      expect(group?.type).toBe("task-group");
      // The child tool nests inside the card rather than sitting beside it.
      expect(group?.type === "task-group" && group.childTools).toHaveLength(1);
    },
  );

  describe("a launch with no result once nothing can be running it (to-do 8303, retired)", () => {
    test("is ended, not active, when the turn has settled and no task is live", () => {
      const [decorated] = applyClaudeBackgroundTaskStates(
        [agentLaunch("pending")],
        {},
        {
          turnSettled: true,
        },
      );
      expect(decorated?.parts[0]?.agentState).toBe("ended");
    });

    test("stays active while the turn could still be running it", () => {
      const [decorated] = applyClaudeBackgroundTaskStates(
        [agentLaunch("pending")],
        {},
        {
          turnSettled: false,
        },
      );
      expect(decorated?.parts[0]?.agentState).toBe("active");
    });

    test("stays active only while its linked background agent parent is live", () => {
      const launch = agentLaunch("pending");
      launch.parts[0]!.parentTaskUseId = "other-launch";
      const [decorated] = applyClaudeBackgroundTaskStates(
        [launch],
        { worker: { id: "worker", toolUseId: "other-launch", status: "running" } },
        { turnSettled: true },
      );
      expect(decorated?.parts[0]?.agentState).toBe("active");
    });

    test.each(["shell", "agent"] as const)(
      "an unrelated live %s task cannot keep a launch active",
      (kind) => {
        const [decorated] = applyClaudeBackgroundTaskStates(
          [agentLaunch("pending")],
          { worker: { id: "worker", toolUseId: "unrelated", status: "running", kind } },
          { turnSettled: true },
        );
        expect(decorated?.parts[0]?.agentState).toBe("ended");
      },
    );

    test("uses the snapshot turn start when paging has removed the user boundary", () => {
      const [decorated] = applyClaudeBackgroundTaskStates(
        [agentLaunch("pending")],
        {},
        { turnSettled: false, turnStartedAt: Date.parse("2026-08-16T11:00:00.000Z") },
      );
      expect(decorated?.parts[0]?.agentState).toBe("ended");
    });

    test.each([
      ["agent", "running", "active"],
      ["agent", "paused", "active"],
      ["agent", "pending", "active"],
      ["agent", "completed", "ended"],
      ["shell", "running", "ended"],
    ] as const)("a linked %s parent that is %s leaves its child %s", (kind, status, expected) => {
      const launch = agentLaunch("pending");
      launch.parts[0]!.parentTaskUseId = "parent-call";
      const [decorated] = applyClaudeBackgroundTaskStates(
        [launch],
        {
          parent: { id: "parent", toolUseId: "parent-call", kind, status },
        },
        { turnSettled: true },
      );
      expect(decorated?.parts[0]?.agentState).toBe(expected);
    });

    test("a cyclic parent edge settles instead of walking forever", () => {
      const launch = agentLaunch("pending");
      launch.parts[0]!.parentTaskUseId = "agent-1";
      const [decorated] = applyClaudeBackgroundTaskStates([launch], {}, { turnSettled: false });
      expect(decorated?.parts[0]?.agentState).toBe("ended");
    });

    test("follows a foreground parent and stops at its result", () => {
      for (const toolState of ["pending", "success", "failure"] as const) {
        const parent = agentLaunch(toolState);
        const child = agentLaunch("pending");
        child.id = "nested";
        child.parts[0]!.toolUseId = "nested-child";
        child.parts[0]!.parentTaskUseId = "agent-1";
        const decorated = applyClaudeBackgroundTaskStates(
          [parent, child],
          {},
          { turnSettled: false },
        );
        expect(decorated[1]?.parts[0]?.agentState).toBe(
          toolState === "pending" ? "active" : "ended",
        );
      }
    });

    test("does not relabel a launch that reported its result", () => {
      for (const [toolState, expected] of [
        ["success", "finished"],
        ["failure", "failed"],
      ] as const) {
        const [decorated] = applyClaudeBackgroundTaskStates(
          [agentLaunch(toolState)],
          {},
          {
            turnSettled: true,
          },
        );
        expect(decorated?.parts[0]?.agentState).toBe(expected);
      }
    });
  });

  test("leaves a subagent launch a plain tool row without the Claude join", () => {
    // The shared normalizer refuses to read a child lifecycle out of a
    // task-shaped tool name: other providers use those names for foreground work.
    const [normalized] = normalizeNativeMessages([agentLaunch("pending")]);
    expect(normalized?.parts[0]?.type).toBe("tool-group");
  });

  const backgroundLaunch = (): NativeMessage => ({
    id: "assistant-background",
    role: "assistant",
    content: "",
    createdAt: "2026-08-16T10:00:00.000Z",
    parts: [
      {
        type: "tool-invocation",
        content: "Bash",
        toolName: "Bash",
        toolUseId: "bash-1",
        toolState: "success",
        toolArgs: {
          command: "bun run dev",
          description: "Run the dev server",
          run_in_background: true,
        },
      },
    ],
  });

  test("re-decorates a launch row when its task's report arrives", () => {
    // The terminal report lands after the status flips, so a row already
    // decorated as completed must still pick it up rather than be kept as-is.
    const completed = {
      id: "bg-dev",
      toolUseId: "bash-1",
      description: "Run the dev server",
      status: "completed" as const,
    };
    const [first] = applyClaudeBackgroundTaskStates([backgroundLaunch()], { "bg-dev": completed });
    const [second] = applyClaudeBackgroundTaskStates([first!], {
      "bg-dev": {
        ...completed,
        summary: 'Background command "Run the dev server" completed (exit code 0)',
        outputFile: "/tmp/claude/tasks/bg-dev.output",
      },
    });

    expect(second).not.toBe(first);
    expect(second?.parts[0]?.backgroundTask).toMatchObject({
      summary: 'Background command "Run the dev server" completed (exit code 0)',
      outputFile: "/tmp/claude/tasks/bg-dev.output",
    });
  });

  test("promotes a running background task into a stoppable task card", () => {
    const [decorated] = applyClaudeBackgroundTaskStates([backgroundLaunch()], {
      "bg-dev": {
        id: "bg-dev",
        toolUseId: "bash-1",
        description: "Run the dev server",
        status: "running",
        startedAt: "2026-08-16T09:59:58.000Z",
      },
    });

    expect(decorated?.parts[0]?.backgroundTask).toEqual({
      id: "bg-dev",
      description: "Run the dev server",
      status: "running",
      startedAt: "2026-08-16T09:59:58.000Z",
    });
    // The launch tool succeeded; the task it launched has not.
    expect(decorated?.parts[0]?.toolState).toBe("success");
    expect(decorated?.parts[0]?.agentState).toBe("active");

    const [normalized] = normalizeNativeMessages([decorated!]);
    expect(normalized?.parts[0]?.type).toBe("task-group");
    expect(collectRenderedBackgroundTaskIds([normalized!])).toEqual(new Set(["bg-dev"]));
  });

  test("normalizes the bridge's epoch launch clock into the card's ISO form", () => {
    // The projection carries `startedAt` as ISO and the bridge's own record
    // carries it as epoch milliseconds. The card reads one shape.
    const [decorated] = applyClaudeBackgroundTaskStates([backgroundLaunch()], {
      "bg-dev": {
        id: "bg-dev",
        toolUseId: "bash-1",
        status: "running",
        startedAt: Date.parse("2026-08-16T09:59:58.000Z"),
      },
    });

    expect(decorated?.parts[0]?.backgroundTask?.startedAt).toBe("2026-08-16T09:59:58.000Z");
  });

  test("drops a launch clock no date can represent rather than throwing", () => {
    /*
     * A bridge reporting nanoseconds lands outside the range `Date` covers, and
     * `toISOString` throws there. This decoration runs inside a render-path
     * memo, so a throw would take the whole transcript down to lose one timer.
     */
    const decorate = () =>
      applyClaudeBackgroundTaskStates([backgroundLaunch()], {
        "bg-dev": {
          id: "bg-dev",
          toolUseId: "bash-1",
          status: "running",
          startedAt: 1.7e18,
        },
      });

    expect(decorate).not.toThrow();
    expect(decorate()[0]?.parts[0]?.backgroundTask?.startedAt).toBeUndefined();
  });

  test("falls back to the launch row's own clock when the snapshot has none", () => {
    const launch = backgroundLaunch();
    launch.parts[0]!.createdAt = "2026-08-16T09:59:00.000Z";

    const [decorated] = applyClaudeBackgroundTaskStates([launch], {
      "bg-dev": { id: "bg-dev", toolUseId: "bash-1", status: "running" },
    });

    expect(decorated?.parts[0]?.backgroundTask?.startedAt).toBe("2026-08-16T09:59:00.000Z");
  });

  test("applies a late settle stamp when the terminal status is unchanged", () => {
    /*
     * Claude can report the terminal status before the notification carrying
     * its end time. The second snapshot therefore changes only `settledAt`;
     * treating it as an identity-preserving no-op strands the terminal card at
     * the bottom even though the backend now knows its transcript position.
     */
    const [terminalWithoutStamp] = applyClaudeBackgroundTaskStates([backgroundLaunch()], {
      "bg-dev": {
        id: "bg-dev",
        toolUseId: "bash-1",
        description: "Run the dev server",
        status: "completed",
      },
    });
    const [terminalWithStamp] = applyClaudeBackgroundTaskStates([terminalWithoutStamp!], {
      "bg-dev": {
        id: "bg-dev",
        toolUseId: "bash-1",
        description: "Run the dev server",
        status: "completed",
        settledAt: "2026-08-16T10:05:00.000Z",
      },
    });

    expect(terminalWithStamp).not.toBe(terminalWithoutStamp);
    expect(terminalWithStamp?.parts[0]?.backgroundTask?.settledAt).toBe("2026-08-16T10:05:00.000Z");
  });

  describe("tasks the transcript cannot show", () => {
    const watchTask = {
      id: "orphan-task",
      description: "Watch the server",
      status: "running",
    } as const;
    const transcript: NativeMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        content: "Working",
        parts: [],
        createdAt: "2026-08-16T10:00:00.000Z",
      },
    ];

    test("builds a stoppable card row for a live task with no launch row", () => {
      const rows = rowlessBackgroundTaskMessages([watchTask], transcript);

      expect(rows).toHaveLength(1);
      const part = rows[0]?.parts[0];
      expect(part?.type).toBe("task-group");
      if (part?.type !== "task-group") throw new Error("expected a task card");
      // Active lifecycle plus a resolved task is what carries the stop control.
      expect(part.task.agentState).toBe("active");
      expect(part.task.backgroundTask).toEqual({
        id: "orphan-task",
        status: "running",
        description: "Watch the server",
      });
      // Not an agent launch: a background command reports none of the tool and
      // update counts the sub-agent card would advertise.
      expect(isTaskTool(part.task.toolName)).toBe(false);
      // It sits at the bottom, so it carries the newest row's clock.
      expect(rows[0]?.createdAt).toBe("2026-08-16T10:00:00.000Z");
    });

    test("keeps one card for a Workflow tool launch after it settles", () => {
      const source: NativeMessage[] = [
        {
          ...transcript[0]!,
          parts: [
            {
              type: "tool-invocation",
              content: "Workflow",
              toolName: "Workflow",
              toolUseId: "toolu_workflow",
              toolState: "success",
              toolArgs: { script: "fixture workflow" },
              toolOutput:
                "Workflow launched in background. Task ID: wf-task\nSummary: Review the fixture",
            },
          ],
        },
      ];
      const running = {
        id: "wf-task",
        kind: "workflow",
        toolUseId: "toolu_workflow",
        status: "running",
        description: "Review the fixture",
        workflowAgents: [{ index: 0, label: "Inspect", status: "running" }],
      } as const;
      const stopped = {
        ...running,
        status: "killed",
        settledAt: "2026-08-16T10:00:15.000Z",
        workflowAgents: [
          { index: 0, label: "Inspect", status: "stopped", error: "Workflow stopped" },
          { index: 1, label: "Verify", status: "failed", error: "Check failed" },
        ],
      } as const;
      for (const snapshot of [running, stopped]) {
        const task = { ...snapshot, workflowAgents: [...snapshot.workflowAgents] };
        const display = normalizeNativeMessages(
          applyClaudeBackgroundTaskStates(source, { [task.id]: task }),
        );
        expect(collectRenderedBackgroundTaskIds(display)).toEqual(new Set(["wf-task"]));
        expect(rowlessBackgroundTaskMessages([task], display)).toEqual([]);
        expect(display.flatMap(({ parts }) => parts)).toContainEqual(
          expect.objectContaining({
            type: "task-group",
            task: expect.objectContaining({
              toolUseId: "toolu_workflow",
              backgroundTask: expect.objectContaining({
                status: task.status,
                workflowAgents: task.workflowAgents,
              }),
            }),
          }),
        );
      }
      expect(
        rowlessBackgroundTaskMessages(
          [{ ...stopped, workflowAgents: [...stopped.workflowAgents] }],
          transcript,
        ),
      ).toHaveLength(1);
    });

    test("carries a workflow's agents onto its card", () => {
      const workflowAgents = [{ index: 0, label: "Plan", status: "running" as const }];
      const rows = rowlessBackgroundTaskMessages(
        [{ ...watchTask, kind: "workflow", workflowAgents, workflowAgentsOmitted: 3 }],
        transcript,
      );
      const part = rows[0]?.parts[0];
      if (part?.type !== "task-group") throw new Error("expected a task card");
      expect(part.task.backgroundTask).toMatchObject({ workflowAgents, workflowAgentsOmitted: 3 });
    });

    test("clocks a live task from its own launch when nothing is loaded yet", () => {
      /*
       * A tab that resumes a session with a task already running has the
       * snapshot before it has the transcript, so there is no row to borrow a
       * clock from. The task's own launch time is the honest answer, and is why
       * the snapshot carries one: without it this fell to the epoch, and the
       * card's header read as having started in 1970.
       */
      const rows = rowlessBackgroundTaskMessages(
        [{ ...watchTask, startedAt: "2026-08-16T09:59:00.000Z" }],
        [],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.createdAt).toBe("2026-08-16T09:59:00.000Z");
      const part = rows[0]?.parts[0];
      expect(part?.type === "task-group" && part.task.createdAt).toBe("2026-08-16T09:59:00.000Z");
      expect(part?.type === "task-group" && part.task.backgroundTask?.startedAt).toBe(
        "2026-08-16T09:59:00.000Z",
      );
    });

    test("prefers the transcript's newest clock to the launch clock for a live task", () => {
      // A live card sits at the bottom of the transcript, so its header should
      // agree with the position it holds rather than with when it started.
      const rows = rowlessBackgroundTaskMessages(
        [{ ...watchTask, startedAt: "2026-08-16T09:59:00.000Z" }],
        transcript,
      );

      expect(rows[0]?.createdAt).toBe("2026-08-16T10:00:00.000Z");
    });

    test("hands the task over when its launch row finally arrives", () => {
      // Two cards for one task would mean two stop controls, with nothing to
      // tell the reader which of them the task actually belongs to.
      const [launched] = normalizeNativeMessages(
        applyClaudeBackgroundTaskStates([backgroundLaunch()], {
          "bg-dev": {
            id: "bg-dev",
            toolUseId: "bash-1",
            description: "Run the dev server",
            status: "running",
          },
        }),
      );

      const rows = rowlessBackgroundTaskMessages(
        [{ id: "bg-dev", description: "Run the dev server", status: "running" }],
        [launched!],
      );

      expect(rows).toHaveLength(0);
    });

    test("keeps the row for a task that settled inside the loaded transcript", () => {
      // It stopped somewhere the reader can see, so its card belongs there —
      // and the backend's own stamp is what says so, not anything this render
      // watched happen.
      const rows = rowlessBackgroundTaskMessages(
        [
          {
            ...watchTask,
            status: "completed",
            settledAt: "2026-08-16T10:05:00.000Z",
          },
        ],
        transcript,
      );

      expect(rows).toHaveLength(1);
      const part = rows[0]?.parts[0];
      expect(part?.type === "task-group" && part.task.agentState).toBe("finished");
      // The row carries the settle stamp, which is what places the card.
      expect(part?.type === "task-group" && part.task.backgroundTask?.settledAt).toBe(
        "2026-08-16T10:05:00.000Z",
      );
      expect(rows[0]?.createdAt).toBe("2026-08-16T10:05:00.000Z");
    });

    test("carries the task's report onto a row the transcript cannot show", () => {
      // The synthesised card has no command or launch output of its own, so
      // the record's report is the only thing it can expand to.
      const details = {
        error: "exit code 1",
        summary: 'Background command "Watch the server" failed with exit code 1',
        outputFile: "/tmp/claude/tasks/orphan-task.output",
        usage: { totalTokens: 0, toolUses: 0, durationMs: 2_000 },
      };
      const rows = rowlessBackgroundTaskMessages(
        [{ ...watchTask, status: "failed", settledAt: "2026-08-16T10:05:00.000Z", ...details }],
        transcript,
      );

      const part = rows[0]?.parts[0];
      expect(part?.type === "task-group" && part.task.backgroundTask).toMatchObject(details);
    });

    test("ignores a task that settled before the loaded transcript begins", () => {
      // A snapshot carries the provider's task history. Rendering all of it
      // would drop a pile of finished cards into a conversation that never
      // mentioned them and has no position for them.
      expect(
        rowlessBackgroundTaskMessages(
          [
            {
              ...watchTask,
              status: "completed",
              settledAt: "2026-08-16T09:00:00.000Z",
            },
          ],
          transcript,
        ),
      ).toHaveLength(0);
    });

    test("ignores a terminal task the backend never stamped", () => {
      // No recorded edge is no position. A bridge that predates the field
      // leaves its finished tasks out rather than guessing where they go.
      expect(
        rowlessBackgroundTaskMessages([{ ...watchTask, status: "completed" }], transcript),
      ).toHaveLength(0);
    });

    describe("a foreground command Claude reported as a task", () => {
      const foreground = (parentTaskUseId?: string): NativeMessage => ({
        id: "assistant-command",
        role: "assistant",
        content: "",
        createdAt: "2026-08-16T10:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolUseId: "bash-fg",
            toolState: "success",
            toolArgs: { command: "bun test", description: "Run the tests" },
            ...(parentTaskUseId ? { parentTaskUseId } : {}),
          },
        ],
      });
      const task = {
        id: "fg-task",
        toolUseId: "bash-fg",
        description: "Run the tests",
      } as const;

      test("adds no card once it settles, because its own row shows it", () => {
        /*
         * A long turn runs dozens of these. Carding each one as well stacks the
         * duplicates under whichever row they settled beside, and the reader
         * sees a wall of commands in place of the text between them.
         */
        const [row] = normalizeNativeMessages([foreground()]);

        expect(
          rowlessBackgroundTaskMessages(
            [{ ...task, status: "completed", settledAt: "2026-08-16T10:01:00.000Z" }],
            [row!],
          ),
        ).toHaveLength(0);
      });

      test("recognises the launch inside a promoted task's child tools", () => {
        const agentLaunch: NativeMessage = {
          id: "assistant-agent",
          role: "assistant",
          content: "",
          createdAt: "2026-08-16T09:59:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolUseId: "agent-1",
              toolState: "pending",
              agentState: "active",
            },
          ],
        };
        agentLaunch.parts.push(...foreground("agent-1").parts);
        const rows = normalizeNativeMessages([agentLaunch]);
        const parent = rows[0]?.parts[0];
        expect(parent?.type).toBe("task-group");
        if (parent?.type !== "task-group") throw new Error("expected a task group");
        expect(parent.childTools.some((part) => part.toolUseId === "bash-fg")).toBe(true);

        expect(
          rowlessBackgroundTaskMessages(
            [{ ...task, status: "completed", settledAt: "2026-08-16T10:01:00.000Z" }],
            rows,
          ),
        ).toHaveLength(0);
      });

      test("recognises a promoted task's own launch inside an agent group", () => {
        const [row] = normalizeNativeMessages([
          {
            id: "assistant-agents",
            role: "assistant",
            content: "",
            createdAt: "2026-08-16T10:00:00.000Z",
            parts: [
              {
                type: "tool-invocation",
                content: "Agent",
                toolName: "Agent",
                toolUseId: "agent-other",
                toolState: "success",
                agentState: "finished",
              },
              {
                type: "tool-invocation",
                content: "Agent",
                toolName: "Agent",
                toolUseId: "agent-1",
                toolState: "success",
                agentState: "finished",
              },
            ],
          },
        ]);
        expect(row?.parts[0]?.type).toBe("agent-group");
        expect(row?.parts[0]?.type === "agent-group" && row.parts[0].parts[1]?.type).toBe(
          "task-group",
        );
        expect(
          rowlessBackgroundTaskMessages(
            [
              {
                ...task,
                toolUseId: "agent-1",
                status: "completed",
                settledAt: "2026-08-16T10:01:00.000Z",
              },
            ],
            [row!],
          ),
        ).toHaveLength(0);
      });

      test("recognises the launch inside a subagent's actions", () => {
        const [row] = normalizeNativeMessages([
          {
            id: "assistant-subagent",
            role: "assistant",
            content: "",
            createdAt: "2026-08-16T10:00:00.000Z",
            parts: [
              {
                type: "subagent",
                content: "Run the tests",
                subagentId: "child-1",
                subagentActions: foreground().parts,
              },
            ],
          },
        ]);
        expect(row?.parts[0]?.type).toBe("subagent");
        expect(row?.parts[0]?.subagentActions?.[0]?.toolUseId).toBe("bash-fg");
        expect(
          rowlessBackgroundTaskMessages(
            [{ ...task, status: "completed", settledAt: "2026-08-16T10:01:00.000Z" }],
            [row!],
          ),
        ).toHaveLength(0);
      });

      test("keeps a settled card when its identified launch is outside the loaded window", () => {
        const rows = rowlessBackgroundTaskMessages(
          [{ ...task, status: "completed", settledAt: "2026-08-16T10:01:00.000Z" }],
          transcript,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.parts[0]?.type).toBe("task-group");
      });

      test("keeps a settled card when the snapshot omits its launch identifier", () => {
        // Without a shared identifier, the visible Bash row cannot be proven
        // to belong to this task; retaining the card preserves its lifecycle.
        const [row] = normalizeNativeMessages([foreground()]);
        const rows = rowlessBackgroundTaskMessages(
          [
            {
              id: task.id,
              description: task.description,
              status: "completed",
              settledAt: "2026-08-16T10:01:00.000Z",
            },
          ],
          [row!],
        );
        expect(rows).toHaveLength(1);
      });

      test("keeps a card while it runs, for the stop control", () => {
        const [row] = normalizeNativeMessages([foreground()]);

        expect(
          rowlessBackgroundTaskMessages([{ ...task, status: "running" }], [row!]),
        ).toHaveLength(1);
      });
    });
  });

  test("keeps an unresolved background launch a plain tool row", () => {
    // Nothing behind the id: no snapshot, and no id in the launch output. A
    // card here would promise a stop control with no target.
    const [normalized] = normalizeNativeMessages(
      applyClaudeBackgroundTaskStates([backgroundLaunch()], {}),
    );
    expect(normalized?.parts[0]?.type).toBe("tool-group");
    expect(collectRenderedBackgroundTaskIds([normalized!]).size).toBe(0);
  });

  test("does not let a background task adopt the tools that follow it", () => {
    const message = backgroundLaunch();
    message.parts.push({
      type: "tool-invocation",
      content: "Read",
      toolName: "Read",
      toolUseId: "after-1",
      toolState: "success",
      toolArgs: { file_path: "/w/a.ts" },
    });

    const [normalized] = normalizeNativeMessages(
      applyClaudeBackgroundTaskStates([message], {
        "bg-dev": { id: "bg-dev", toolUseId: "bash-1", status: "running" },
      }),
    );

    const group = normalized?.parts[0];
    expect(group?.type).toBe("task-group");
    expect(group?.type === "task-group" && group.childTools).toHaveLength(0);
    expect(normalized?.parts[1]?.type).toBe("tool-group");
  });

  test("reports no rendered task for an action row that only names one", () => {
    const [normalized] = normalizeNativeMessages(
      applyClaudeBackgroundTaskStates(
        [
          {
            id: "assistant-stop",
            role: "assistant",
            content: "",
            createdAt: "2026-08-16T10:00:00.000Z",
            parts: [
              {
                type: "tool-invocation",
                content: "TaskStop",
                toolName: "TaskStop",
                toolState: "success",
                toolArgs: { task_id: "bg-dev" },
              },
            ],
          },
        ],
        {
          "bg-dev": { id: "bg-dev", description: "Run the dev server", status: "killed" },
        },
      ),
    );

    // A stop row is not a card and offers nothing to act on, so the tab must
    // not treat it as evidence that the task is already on screen.
    expect(collectRenderedBackgroundTaskIds([normalized!]).size).toBe(0);
  });

  const lateBackgroundLaunch = (backgroundTaskId: string): NativeMessage => ({
    id: "assistant-late-background",
    role: "assistant",
    content: "",
    createdAt: "2026-08-16T10:00:00.000Z",
    parts: [
      {
        type: "tool-invocation",
        content: "Bash",
        toolName: "Bash",
        toolUseId: "bash-late",
        toolState: "success",
        // No `run_in_background`: this command was started in the foreground and
        // backgrounded afterwards, so only its result names the task.
        toolArgs: { command: "bun run dev", description: "Run the dev server" },
        backgroundTaskId,
      },
    ],
  });

  test.each(["running", "paused"] as const)(
    "cards a command backgrounded after it started, reported as %s",
    (status) => {
      const [decorated] = applyClaudeBackgroundTaskStates([lateBackgroundLaunch("bg-dev")], {
        "bg-dev": { id: "bg-dev", description: "Run the dev server", status },
      });

      expect(decorated?.parts[0]?.backgroundTask).toEqual({
        id: "bg-dev",
        description: "Run the dev server",
        status,
      });
      expect(decorated?.parts[0]?.agentState).toBe("active");

      const [normalized] = normalizeNativeMessages([decorated!]);
      expect(normalized?.parts[0]?.type).toBe("task-group");
      expect(collectRenderedBackgroundTaskIds([normalized!])).toEqual(new Set(["bg-dev"]));
    },
  );

  test("recovers a late launch id from an inline result when nothing deferred it", () => {
    // Optimistic and bridge-direct messages still carry their result inline,
    // which is the only path on which the output scan can fire.
    const message = lateBackgroundLaunch("");
    delete message.parts[0]!.backgroundTaskId;
    message.parts[0]!.toolOutput = "Command was manually backgrounded by user with ID: bg-dev";

    const [decorated] = applyClaudeBackgroundTaskStates([message], {
      "bg-dev": { id: "bg-dev", status: "running" },
    });
    expect(decorated?.parts[0]?.backgroundTask).toMatchObject({
      id: "bg-dev",
      status: "running",
    });
  });

  test("refuses to card a non-shell row whose result merely quotes the note", () => {
    const quotedNote: NativeMessage = {
      id: "assistant-read",
      role: "assistant",
      content: "",
      createdAt: "2026-08-16T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolUseId: "read-1",
          toolState: "success",
          toolArgs: { file_path: "/repo/native-message-adapters.ts" },
          toolOutput: "Command running in background with ID: bg-dev. …",
        },
      ],
    };
    const [decorated] = applyClaudeBackgroundTaskStates([quotedNote], {
      "bg-dev": { id: "bg-dev", description: "Run the dev server", status: "running" },
    });

    expect(decorated?.parts[0]?.backgroundTask).toBeUndefined();
    const [normalized] = normalizeNativeMessages([decorated!]);
    expect(collectRenderedBackgroundTaskIds([normalized!]).size).toBe(0);
  });

  test("leaves an action row a plain tool row even once it carries lifecycle", () => {
    // `TaskOutput` is decorated with the task's status so the row can label it,
    // but it launched nothing: promoting it would put a second card — and a
    // second stop control — on screen for one task.
    const actionRow: NativeMessage = {
      id: "assistant-output",
      role: "assistant",
      content: "",
      createdAt: "2026-08-16T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "TaskOutput",
          toolName: "TaskOutput",
          toolState: "success",
          toolArgs: { task_id: "bg-dev" },
        },
      ],
    };
    const [decorated] = applyClaudeBackgroundTaskStates([actionRow], {
      "bg-dev": { id: "bg-dev", description: "Run the dev server", status: "running" },
    });

    expect(decorated?.parts[0]?.backgroundTask).toMatchObject({ id: "bg-dev" });
    const [normalized] = normalizeNativeMessages([decorated!]);
    expect(normalized?.parts[0]?.type).toBe("tool-group");
    expect(collectRenderedBackgroundTaskIds([normalized!]).size).toBe(0);
  });
});

describe("native message adapters", () => {
  test("promotes an ACP background Task launch into shared sub-agent activity", () => {
    const normalized = normalizeNativeMessage({
      id: "cursor-background-subagent",
      role: "assistant",
      content: "",
      createdAt: "2026-08-15T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Task: Validate the change",
          toolName: "task",
          toolTitle: "Task: Validate the change",
          toolUseId: "cursor-task-1",
          toolState: "success",
          agentState: "active",
          toolOutput: JSON.stringify({ durationMs: 42, isBackground: true }),
        },
      ],
    });

    expect(normalized.parts).toEqual([
      {
        type: "task-group",
        content: "Task: Validate the change",
        task: expect.objectContaining({
          toolUseId: "cursor-task-1",
          toolState: "success",
          agentState: "active",
        }),
        childTools: [],
      },
    ]);
  });

  test.each(["active", "finished"] as const)(
    "keeps an unparented ACP tool beside a %s background Task",
    (agentState) => {
      const normalized = normalizeNativeMessage({
        id: `cursor-background-subagent-${agentState}`,
        role: "assistant",
        content: "",
        createdAt: "2026-08-15T10:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "Task: Validate the change",
            toolName: "task",
            toolUseId: "cursor-task-1",
            toolState: "success",
            agentState,
          },
          {
            type: "tool-invocation",
            content: "Edit parent-owned file",
            toolName: "Edit",
            toolUseId: "parent-edit-1",
            toolState: "success",
          },
        ],
      });

      expect(normalized.parts.map((part) => part.type)).toEqual(["task-group", "tool-group"]);
      expect(normalized.parts[0]).toMatchObject({
        type: "task-group",
        childTools: [],
      });
      expect(normalized.parts[1]).toMatchObject({
        type: "tool-group",
        parts: [expect.objectContaining({ toolUseId: "parent-edit-1" })],
      });
    },
  );

  test("groups an ACP child tool only when it explicitly names its parent Task", () => {
    const normalized = normalizeNativeMessage({
      id: "cursor-correlated-subagent-child",
      role: "assistant",
      content: "",
      createdAt: "2026-08-15T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Task: Validate the change",
          toolName: "task",
          toolUseId: "cursor-task-1",
          toolState: "success",
          agentState: "active",
        },
        {
          type: "tool-invocation",
          content: "Read child-owned file",
          toolName: "Read",
          toolUseId: "child-read-1",
          parentTaskUseId: "cursor-task-1",
          toolState: "success",
        },
      ],
    });

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]).toMatchObject({
      type: "task-group",
      childTools: [expect.objectContaining({ toolUseId: "child-read-1" })],
    });
  });

  test("nests Cursor JSONL-hydrated text and tools under the parent Task card", () => {
    const normalized = normalizeNativeMessage({
      id: "cursor-jsonl-subagent-child",
      role: "assistant",
      content: "",
      createdAt: "2026-08-16T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Task: Validate the change",
          toolName: "task",
          toolUseId: "cursor-task-1",
          toolState: "success",
          agentState: "active",
        },
        {
          type: "text",
          content: "Checking the suite.",
          parentTaskUseId: "cursor-task-1",
        },
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolUseId: "child-wait-1:0:1",
          parentTaskUseId: "cursor-task-1",
          toolState: "pending",
          toolArgs: { path: "package.json" },
        },
      ],
    });

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]).toMatchObject({
      type: "task-group",
      childTools: [
        expect.objectContaining({ type: "text", content: "Checking the suite." }),
        expect.objectContaining({ type: "tool-invocation", toolName: "Read" }),
      ],
    });
  });

  test("promotes Grok's spawn_subagent tool into shared sub-agent activity", () => {
    const normalized = normalizeNativeMessage({
      id: "grok-background-subagent",
      role: "assistant",
      content: "",
      createdAt: "2026-08-15T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Launch validation agent",
          toolName: "spawn_subagent",
          toolTitle: "Launch validation agent",
          toolUseId: "grok-task-1",
          toolState: "success",
          agentState: "active",
          toolArgs: {
            variant: "Task",
            run_in_background: true,
            description: "Validate the implementation",
            subagent_type: "explore",
          },
        },
      ],
    });

    expect(normalized.parts).toEqual([
      {
        type: "task-group",
        content: "Launch validation agent",
        task: expect.objectContaining({
          toolName: "spawn_subagent",
          toolUseId: "grok-task-1",
          agentState: "active",
        }),
        childTools: [],
      },
    ]);
  });

  test("does not infer a sub-agent from an ordinary Task tool name alone", () => {
    const normalized = normalizeNativeMessage({
      id: "foreground-task-tool",
      role: "assistant",
      content: "",
      createdAt: "2026-08-15T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Task",
          toolName: "task",
          toolUseId: "task-1",
          toolState: "success",
        },
      ],
    });

    expect(normalized.parts[0]?.type).toBe("tool-group");
  });

  test("joins authoritative Claude background-agent state by tool use id", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-background-agent",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "Agent",
            toolName: "Agent",
            toolUseId: "agent-launch",
            toolState: "success",
          },
        ],
      },
    ];

    const active = applyClaudeBackgroundTaskStates(messages, {
      "child-task": {
        id: "child-task",
        toolUseId: "agent-launch",
        status: "running",
      },
    });
    expect(active[0]?.parts[0]).toMatchObject({
      toolState: "success",
      agentState: "active",
      backgroundTask: {
        id: "child-task",
        status: "running",
      },
    });
    expect(messages[0]?.parts[0]?.agentState).toBeUndefined();

    const finished = applyClaudeBackgroundTaskStates(messages, {
      "child-task": {
        id: "child-task",
        toolUseId: "agent-launch",
        status: "completed",
      },
    });
    expect(finished[0]?.parts[0]).toMatchObject({ agentState: "finished" });
  });

  test.each([
    ["pending", "active"],
    ["running", "active"],
    ["paused", "active"],
    ["completed", "finished"],
    ["failed", "failed"],
    ["killed", "failed"],
  ] as const)(
    "maps Claude background task status %s to agent state %s",
    (status, expectedAgentState) => {
      const messages: ClaudeMessage[] = [
        {
          id: `assistant-${status}`,
          role: "assistant",
          content: "",
          createdAt: "2026-06-18T12:00:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolUseId: "agent-launch",
              toolState: "success",
            },
          ],
        },
      ];

      const updated = applyClaudeBackgroundTaskStates(messages, {
        task: {
          id: "task",
          toolUseId: "agent-launch",
          status,
        },
      });

      expect(updated[0]?.parts[0]?.agentState).toBe(expectedAgentState);
      expect(updated[0]?.parts[0]?.backgroundTask).toMatchObject({ id: "task", status });
    },
  );

  test("ignores background tasks and message parts without a usable correlation", () => {
    const nonToolPart: ClaudeMessagePart = {
      type: "text",
      content: "Agent",
    };
    const missingToolUseId: ClaudeMessagePart = {
      type: "tool-invocation",
      content: "",
      toolName: "Agent",
      toolState: "success",
    };
    const nonAgentTool: ClaudeMessagePart = {
      type: "tool-invocation",
      content: "",
      toolName: "Read",
      toolUseId: "read-tool",
      toolState: "success",
    };
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-guards",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [nonToolPart, missingToolUseId, nonAgentTool],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      missingToolUseId: {
        id: "missingToolUseId",
        status: "running",
      },
      unmatched: {
        id: "unmatched",
        toolUseId: "different-tool",
        status: "completed",
      },
      read: {
        id: "read",
        toolUseId: "read-tool",
        status: "failed",
      },
    });

    // No task is joined onto any of these rows. The agent row still reports a
    // lifecycle, but it is read from its own tool result rather than borrowed
    // from a task that does not name it.
    expect(updated[0]?.parts.map((part) => part.backgroundTask)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(updated[0]?.parts[0]).toBe(nonToolPart);
    expect(updated[0]?.parts[1]?.agentState).toBe("finished");
    expect(updated[0]?.parts[2]).toBe(nonAgentTool);
  });

  test("preserves identity when agent and background-task state are already current", () => {
    const part: ClaudeMessagePart = {
      type: "tool-invocation",
      content: "",
      toolName: "Task",
      toolUseId: "task-launch",
      toolState: "success",
      agentState: "active",
      backgroundTask: { id: "task", status: "running" },
    };
    const message: ClaudeMessage = {
      id: "assistant-current-state",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [part],
    };
    const messages = [message];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      task: {
        id: "task",
        toolUseId: "task-launch",
        status: "running",
      },
    });

    expect(updated).toBe(messages);
    expect(updated[0]).toBe(message);
    expect(updated[0]?.parts[0]).toBe(part);
  });

  test("never correlates Claude background tasks by description", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-unmatched-agent",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Task",
            toolUseId: "different-tool-use",
            toolState: "success",
            toolArgs: { description: "Same description" },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      task: {
        id: "task",
        toolUseId: "actual-tool-use",
        description: "Same description",
        status: "running",
      },
    });

    // The running task would have made this agent "active"; its own successful
    // result makes it "finished". The matching description buys it nothing.
    expect(updated[0]?.parts[0]?.backgroundTask).toBeUndefined();
    expect(updated[0]?.parts[0]?.agentState).toBe("finished");
  });

  test("recovers background task names for launch, output, and stop rows from transcript results", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolUseId: "bash-launch",
            toolState: "success",
            toolArgs: {
              command: "sleep 300; echo waited",
              description: "Wait for remaining review thread",
              run_in_background: true,
            },
            toolOutput:
              "Command running in background with ID: bg-wait. Output is being written to: /tmp/bg-wait.output.",
          },
        ],
      },
      {
        id: "assistant-output",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "TaskOutput",
            toolState: "success",
            toolArgs: { task_id: "bg-wait" },
          },
        ],
      },
      {
        id: "assistant-stop",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:02:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-wait" },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {});

    for (const message of updated) {
      expect(message.parts[0]?.backgroundTask).toEqual({
        id: "bg-wait",
        description: "Wait for remaining review thread",
        status: undefined,
      });
    }
    expect(messages[0]?.parts[0]?.backgroundTask).toBeUndefined();
  });

  test("uses authoritative lifecycle status and description on background command and stop rows", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolUseId: "bash-launch",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Old description",
              run_in_background: true,
            },
          },
        ],
      },
      {
        id: "assistant-stop",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-suite" },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      "bg-suite": {
        id: "bg-suite",
        toolUseId: "bash-launch",
        description: "Run the full suite",
        status: "killed",
      },
    });

    expect(updated[0]?.parts[0]?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: "killed",
    });
    expect(updated[1]?.parts[0]?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: "killed",
    });
    expect(normalizeClaudePart(updated[1]!.parts[0]!)?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: "killed",
    });
  });

  const backgroundLaunchNotes = [
    [
      "started in the background",
      "Command running in background with ID: bg-wait. Output is being written to: /tmp/bg-wait.output.",
    ],
    [
      "manually backgrounded by the user",
      "Command was manually backgrounded by user with ID: bg-wait. Output is being written to: /tmp/bg-wait.output",
    ],
    [
      "moved to the background after a timeout",
      "Command did not complete within its 120s timeout and was moved to the background (ID: bg-wait). Output is being written to: /tmp/bg-wait.output.",
    ],
  ] as const;

  test.each(backgroundLaunchNotes)(
    "recovers the task id from a command %s",
    (_label, toolOutput) => {
      const messages: ClaudeMessage[] = [
        {
          id: "assistant-launch",
          role: "assistant",
          content: "",
          createdAt: "2026-06-18T12:00:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "",
              toolName: "Bash",
              toolState: "success",
              toolArgs: {
                command: "sleep 300; echo waited",
                description: "Wait for remaining review thread",
                run_in_background: true,
              },
              toolOutput,
            },
          ],
        },
        {
          id: "assistant-stop",
          role: "assistant",
          content: "",
          createdAt: "2026-06-18T12:02:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "",
              toolName: "TaskStop",
              toolState: "success",
              toolArgs: { task_id: "bg-wait" },
            },
          ],
        },
      ];

      const updated = applyClaudeBackgroundTaskStates(messages, {});

      for (const message of updated) {
        expect(message.parts[0]?.backgroundTask).toEqual({
          id: "bg-wait",
          description: "Wait for remaining review thread",
          status: undefined,
        });
      }
    },
  );

  test.each(["backgroundTaskId", "task_id", "taskId"] as const)(
    "recovers the task id from a structured launch result carrying %s",
    (idField) => {
      const messages: ClaudeMessage[] = [
        {
          id: "assistant-launch",
          role: "assistant",
          content: "",
          createdAt: "2026-06-18T12:00:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "",
              toolName: "Bash",
              toolState: "success",
              toolArgs: {
                command: "bun test",
                description: "Run the full suite",
                run_in_background: true,
              },
              toolOutput: JSON.stringify({ [idField]: "bg-suite" }),
            },
          ],
        },
      ];

      expect(applyClaudeBackgroundTaskStates(messages, {})[0]?.parts[0]?.backgroundTask).toEqual({
        id: "bg-suite",
        description: "Run the full suite",
        status: undefined,
      });
    },
  );

  test("recovers a launch from projection metadata after heavy output is deferred", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Run the full suite",
              run_in_background: true,
            },
            backgroundTaskId: "bg-suite",
            detailRef: "deferred-output",
          },
        ],
      },
    ];

    expect(applyClaudeBackgroundTaskStates(messages, {})[0]?.parts[0]?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: undefined,
    });
  });

  test("reapplying the same lifecycle leaves every message and part identical", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolUseId: "bash-launch",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Run the full suite",
              run_in_background: true,
            },
          },
        ],
      },
      {
        id: "assistant-stop",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-suite" },
          },
        ],
      },
    ];
    const tasks = {
      "bg-suite": {
        id: "bg-suite",
        toolUseId: "bash-launch",
        description: "Run the full suite",
        status: "killed",
      },
    } as const;

    // The join must converge: the memo that calls this re-runs on every
    // streamed update, so a second pass that keeps producing new objects would
    // re-render the whole transcript forever.
    const once = applyClaudeBackgroundTaskStates(messages, tasks);
    const twice = applyClaudeBackgroundTaskStates(once, tasks);

    expect(twice).toBe(once);
    expect(twice[0]).toBe(once[0]!);
    expect(twice[0]?.parts[0]).toBe(once[0]!.parts[0]!);
    expect(twice[1]?.parts[0]).toBe(once[1]!.parts[0]!);
  });

  test("leaves a transcript untouched when there is no background work to join", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-plain",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolUseId: "bash-foreground",
            toolState: "success",
            toolArgs: { command: "bun test", description: "Run the full suite" },
          },
          {
            // A launch whose id was never persisted stays undecorated rather
            // than inventing an identity from the description.
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolState: "success",
            toolArgs: {
              command: "sleep 300",
              description: "Wait a while",
              run_in_background: true,
            },
            toolOutput: "Command completed with no id in the result.",
          },
          {
            // A stop for a task with no launch and no snapshot behind it.
            type: "tool-invocation",
            content: "",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-unknown" },
          },
        ],
      },
    ];

    expect(applyClaudeBackgroundTaskStates(messages, {})).toBe(messages);
  });

  test("does not decorate a task action whose id matches no known task", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Run the full suite",
              run_in_background: true,
            },
            toolOutput: "Command running in background with ID: bg-suite.",
          },
        ],
      },
      {
        id: "assistant-stop",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-other" },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {});

    expect(updated[0]?.parts[0]?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: undefined,
    });
    expect(updated[1]?.parts[0]?.backgroundTask).toBeUndefined();
    expect(updated[1]).toBe(messages[1]!);
  });

  test.each([
    ["TaskStop", "task_id"],
    ["taskstop", "taskId"],
    ["task_stop", "task_id"],
    [" TaskOutput ", "taskId"],
    ["task_output", "task_id"],
  ] as const)("joins a %s row addressed by %s", (toolName, idKey) => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-action",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName,
            toolState: "success",
            toolArgs: { [idKey]: "bg-suite" },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      "bg-suite": {
        id: "bg-suite",
        description: "Run the full suite",
        status: "running",
      },
    });

    expect(updated[0]?.parts[0]?.backgroundTask).toEqual({
      id: "bg-suite",
      description: "Run the full suite",
      status: "running",
    });
  });

  test("treats a backgrounded Agent launch as an agent, not a background command", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-agent-launch",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Agent",
            toolUseId: "agent-launch",
            toolState: "success",
            toolArgs: {
              description: "Review the diff",
              run_in_background: true,
            },
          },
        ],
      },
    ];

    const updated = applyClaudeBackgroundTaskStates(messages, {
      "child-task": {
        id: "child-task",
        toolUseId: "agent-launch",
        description: "Review the diff",
        status: "running",
      },
    });

    expect(updated[0]?.parts[0]?.agentState).toBe("active");
    expect(updated[0]?.parts[0]?.backgroundTask).toEqual({
      id: "child-task",
      description: "Review the diff",
      status: "running",
    });
    const [normalized] = normalizeNativeMessages(updated);
    expect(normalized?.parts[0]?.type).toBe("task-group");
    expect(collectRenderedBackgroundTaskIds([normalized!])).toEqual(new Set(["child-task"]));
  });

  test("preserves model attribution through provider-neutral normalization", () => {
    const message: NativeMessage = {
      id: "native-model",
      role: "assistant",
      content: "Done",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [{ type: "text", content: "Done" }],
      modelId: "provider/model",
    };

    expect(normalizeNativeMessage(message).modelId).toBe("provider/model");
    expect(normalizeNativeMessage(message).modelId).toBe("provider/model");
  });

  test("propagates Claude model attribution to every timestamp-split row", () => {
    const normalized = normalizeClaudeMessage({
      id: "claude-model",
      role: "assistant",
      content: "FirstSecond",
      createdAt: "2026-06-18T12:00:00.000Z",
      modelId: "claude-opus-5",
      parts: [
        {
          type: "text",
          content: "First",
          createdAt: "2026-06-18T12:00:00.000Z",
        },
        {
          type: "thinking",
          content: "Inspecting",
          createdAt: "2026-06-18T12:01:00.000Z",
        },
        {
          type: "text",
          content: "Second",
          createdAt: "2026-06-18T12:03:00.000Z",
        },
      ],
    });

    expect(normalized.modelId).toBe("claude-opus-5");
    expect(splitAssistantTranscriptBlocks(normalized).map((row) => row.modelId)).toEqual([
      "claude-opus-5",
      "claude-opus-5",
      "claude-opus-5",
    ]);
  });

  test("groups consecutive native tool activity into a tool group", () => {
    const message: NativeMessage = {
      id: "native-1",
      role: "assistant",
      content: "Done",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        { type: "text", content: "Before" },
        { type: "tool-invocation", content: "Read", toolName: "Read" },
        { type: "tool-invocation", content: "Grep", toolName: "Grep" },
        { type: "text", content: "After" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["text", "tool-group", "text"]);
    expect(normalized.parts[1]?.type).toBe("tool-group");
    if (normalized.parts[1]?.type === "tool-group") {
      expect(normalized.parts[1].parts.map((part) => part.toolName)).toEqual(["Read", "Grep"]);
    }
  });

  test("groups thinking with adjacent tool activity", () => {
    const message: NativeMessage = {
      id: "native-thinking-tools",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        { type: "thinking", content: "Looking around" },
        { type: "tool-invocation", content: "Bash", toolName: "Bash" },
        { type: "text", content: "Done" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["tool-group", "text"]);
    expect(normalized.parts[0]?.type).toBe("tool-group");
    if (normalized.parts[0]?.type === "tool-group") {
      expect(normalized.parts[0].parts.map((part) => part.type)).toEqual([
        "thinking",
        "tool-invocation",
      ]);
    }
  });

  test("drops thinking parts that carry no text", () => {
    expect(
      dropEmptyThinkingParts([
        { type: "thinking", content: "" },
        { type: "thinking", content: "   \n\t " },
        { type: "thinking", content: "Real reasoning" },
        { type: "text", content: "" },
      ]),
    ).toEqual([
      { type: "thinking", content: "Real reasoning" },
      { type: "text", content: "" },
    ]);
  });

  test("does not build an activity group for empty reasoning alone", () => {
    const message: NativeMessage = {
      id: "native-empty-thinking",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        { type: "thinking", content: "" },
        { type: "text", content: "Done" },
      ],
    };

    expect(normalizeNativeMessage(message).parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("drops empty Claude reasoning parts during normalization", () => {
    const message: ClaudeMessage = {
      id: "claude-empty-thinking",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        { type: "thinking", content: "  " },
        { type: "text", content: "Done" },
      ],
    } as ClaudeMessage;

    expect(normalizeClaudeMessage(message).parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("collapses adjacent streamed text and thinking prefixes", () => {
    const message: NativeMessage = {
      id: "native-stream-prefixes",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        { type: "thinking", content: "I" },
        { type: "thinking", content: "I should inspect the project" },
        { type: "text", content: "I'll take a look" },
        { type: "text", content: "I'll take a look" },
        { type: "text", content: "I'll take a look at the files." },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["tool-group", "text"]);
    expect(normalized.parts[0]?.type).toBe("tool-group");
    if (normalized.parts[0]?.type === "tool-group") {
      expect(normalized.parts[0].parts).toEqual([
        { type: "thinking", content: "I should inspect the project" },
      ]);
    }
    expect(normalized.parts[1]).toEqual({
      type: "text",
      content: "I'll take a look at the files.",
    });
  });

  test("normalizes Claude timestamps, attachments, and user text", () => {
    const message: ClaudeMessage = {
      id: "claude-user",
      role: "user",
      content: `Inspect this\n<attached-files>\n<attachment type="image" path="/workspace/screen.png" filename="screen.png" />\n</attached-files>`,
      createdAt: "2026-06-18T12:01:00.000Z",
      parts: [{ type: "text", content: "ignored raw xml" }],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.createdAt).toBe(message.createdAt);
    expect(normalized.content).toBe("Inspect this");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Inspect this" },
      {
        type: "file",
        content: "/workspace/screen.png",
        fileUrl: "/workspace/screen.png",
        filename: "screen.png",
      },
    ]);
  });

  test("copies Claude text and thinking timestamps onto native parts", () => {
    const textTimestamp = "2026-06-18T12:01:00.000Z";
    const thinkingTimestamp = "2026-06-18T12:02:00.000Z";

    expect(
      normalizeClaudePart({
        type: "text",
        content: "Answer",
        createdAt: textTimestamp,
      }),
    ).toMatchObject({
      type: "text",
      content: "Answer",
      createdAt: textTimestamp,
    });
    expect(
      normalizeClaudePart({
        type: "thinking",
        content: "Reasoning",
        createdAt: thinkingTimestamp,
      }),
    ).toMatchObject({
      type: "thinking",
      content: "Reasoning",
      createdAt: thinkingTimestamp,
    });
  });

  test("normalizes Claude Task tools into native task groups", () => {
    const message: ClaudeMessage = {
      id: "claude-assistant",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "Task",
          content: "Run subagent",
          toolUseId: "task-1",
        },
        {
          type: "tool-invocation",
          toolName: "Read",
          content: "Read",
          parentTaskUseId: "task-1",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(normalized.parts[0].task.toolName).toBe("Task");
      expect(normalized.parts[0].childTools.map((part) => part.toolName)).toEqual(["Read"]);
    }
  });

  test("normalizes Claude Agent tools into native task groups", () => {
    const message: ClaudeMessage = {
      id: "claude-agent-assistant",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "Agent",
          content: "Run presentation reviewer",
          toolUseId: "agent-1",
          toolArgs: {
            description: "Review presentation polish",
            prompt: "Inspect the SwiftUI views.",
            subagent_type: "explorer",
          },
        },
        {
          type: "tool-invocation",
          toolName: "Read",
          content: "Read",
          parentTaskUseId: "agent-1",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(normalized.parts[0].task.toolName).toBe("Agent");
      expect(normalized.parts[0].task.toolArgs?.description).toBe("Review presentation polish");
      expect(normalized.parts[0].childTools.map((part) => part.toolName)).toEqual(["Read"]);
    }
  });

  test("associates an adjacent child tool positionally when no parent id is available", () => {
    const message: ClaudeMessage = {
      id: "claude-agent-positional-child",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "Agent",
          content: "Run reviewer",
          toolUseId: "agent-positional",
        },
        {
          type: "tool-invocation",
          toolName: "Read",
          content: "Read without parent metadata",
          toolUseId: "read-positional",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(normalized.parts[0].task.toolUseId).toBe("agent-positional");
      expect(normalized.parts[0].childTools).toEqual([
        expect.objectContaining({
          toolName: "Read",
          toolUseId: "read-positional",
        }),
      ]);
    }
  });

  test("discards standalone Claude tool-result parts from display grouping", () => {
    const message: ClaudeMessage = {
      id: "claude-standalone-tool-result",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-result",
          toolName: "Read",
          content: "raw provider result",
          toolState: "success",
        },
      ],
    };

    expect(normalizeClaudeMessage(message).parts).toEqual([]);
  });

  test("keeps subagent thinking, text, and edits inside the Agent group", () => {
    const message: ClaudeMessage = {
      id: "claude-agent-activity",
      role: "assistant",
      content: "Subagent answer",
      createdAt: "2026-07-28T08:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "Agent",
          content: "Run reviewer",
          toolUseId: "agent-activity-1",
        },
        {
          type: "thinking",
          content: "Inspecting files",
          parentTaskUseId: "agent-activity-1",
        },
        {
          type: "text",
          content: "Subagent answer",
          parentTaskUseId: "agent-activity-1",
        },
        {
          type: "tool-invocation",
          toolName: "Edit",
          content: "Edit",
          toolUseId: "edit-1",
          parentTaskUseId: "agent-activity-1",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts).toHaveLength(1);
    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(
        normalized.parts[0].childTools.map((part) => ({
          type: part.type,
          content: part.content,
          parentTaskUseId: part.parentTaskUseId,
        })),
      ).toEqual([
        {
          type: "thinking",
          content: "Inspecting files",
          parentTaskUseId: "agent-activity-1",
        },
        {
          type: "text",
          content: "Subagent answer",
          parentTaskUseId: "agent-activity-1",
        },
        {
          type: "tool-invocation",
          content: "Edit",
          parentTaskUseId: "agent-activity-1",
        },
      ]);
    }
  });

  test("carries external tmux usage counts onto the normalized task part", () => {
    const message: ClaudeMessage = {
      id: "claude-agent-usage",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "Agent",
          content: "Run reviewer",
          toolUseId: "agent-usage",
          toolUseCount: 8,
          tokenCount: 20_400,
          tokenCountText: "20.4k tokens",
          agentUsageDisplay: "token-only",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(normalized.parts[0].task.toolUseCount).toBe(8);
      expect(normalized.parts[0].task.tokenCount).toBe(20_400);
      expect(normalized.parts[0].task.tokenCountText).toBe("20.4k tokens");
      expect(normalized.parts[0].task.agentUsageDisplay).toBe("token-only");
    }
  });

  test("matches the agent task tool case-insensitively", () => {
    const message: ClaudeMessage = {
      id: "claude-agent-upper",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "AGENT",
          content: "Run reviewer",
          toolUseId: "agent-2",
        },
        {
          type: "tool-invocation",
          toolName: "Read",
          content: "Read",
          parentTaskUseId: "agent-2",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    expect(normalized.parts[0]?.type).toBe("task-group");
    if (normalized.parts[0]?.type === "task-group") {
      expect(normalized.parts[0].task.toolName).toBe("AGENT");
      expect(normalized.parts[0].childTools.map((part) => part.toolName)).toEqual(["Read"]);
    }
  });

  test("does not treat tool names that merely contain 'agent' as task tools", () => {
    const message: ClaudeMessage = {
      id: "claude-agentic",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:02:30.000Z",
      parts: [
        {
          type: "tool-invocation",
          toolName: "agentic",
          content: "Agentic tool",
          toolUseId: "agentic-1",
        },
        {
          type: "tool-invocation",
          toolName: "Read",
          content: "Read",
          parentTaskUseId: "agentic-1",
        },
      ],
    };

    const normalized = normalizeClaudeMessage(message);

    // No task-group should be created; the parts stay as plain grouped tools.
    const taskGroupTypes = normalized.parts.flatMap((part) =>
      part.type === "tool-group" ? part.parts.map((child) => child.type) : [part.type],
    );
    expect(taskGroupTypes).not.toContain("task-group");
  });

  test("keeps agent parts in their own block outside grouped tool activity", () => {
    const message: NativeMessage = {
      id: "codex-1",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:03:00.000Z",
      parts: [
        { type: "subagent", content: "worker", subagentName: "worker" },
        { type: "tool-invocation", content: "Read", toolName: "Read" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["subagent", "tool-group"]);
    expect(normalized.parts[0]?.type).toBe("subagent");
    expect(normalized.parts[1]?.type).toBe("tool-group");
    if (normalized.parts[1]?.type === "tool-group") {
      expect(normalized.parts[1].parts.map((part) => part.toolName)).toEqual(["Read"]);
    }
  });

  test("collects adjacent agents into one inline agent block", () => {
    const message: NativeMessage = {
      id: "codex-agents",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:04:00.000Z",
      parts: [
        { type: "text", content: "Delegating" },
        { type: "subagent", content: "reviewer", subagentId: "agent-1" },
        { type: "subagent", content: "tester", subagentId: "agent-2" },
        { type: "subagent", content: "researcher", subagentId: "agent-3" },
        { type: "text", content: "Parent continued" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["text", "agent-group", "text"]);
    expect(normalized.parts[1]?.type).toBe("agent-group");
    if (normalized.parts[1]?.type === "agent-group") {
      expect(normalized.parts[1].parts.map((part) => part.subagentId)).toEqual([
        "agent-1",
        "agent-2",
        "agent-3",
      ]);
    }
  });

  test("does not group agents separated by parent activity", () => {
    const message: NativeMessage = {
      id: "codex-separated-agents",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:05:00.000Z",
      parts: [
        { type: "subagent", content: "reviewer", subagentId: "agent-1" },
        { type: "text", content: "Parent update" },
        { type: "subagent", content: "tester", subagentId: "agent-2" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.map((part) => part.type)).toEqual(["subagent", "text", "subagent"]);
  });

  test("parses multiple attachment blocks and ignores malformed attachment entries", () => {
    const parsed = parseNativeAttachmentsFromContent(
      [
        "Inspect these",
        '<attached-files><attachment type="image" path="/workspace/a.png" filename="a.png" />',
        '<attachment type="text" path="/workspace/readme.md" filename="readme.md" />',
        '<attachment type="image" filename="missing-path.png" /></attached-files>',
        "then compare",
        '<attached-files><attachment path="/workspace/b.jpg" filename="b.jpg" type="image" /></attached-files>',
      ].join("\n"),
    );

    expect(parsed.cleanContent).toBe("Inspect these\n\nthen compare");
    expect(parsed.attachments).toEqual([
      {
        type: "file",
        content: "/workspace/a.png",
        fileUrl: "/workspace/a.png",
        filename: "a.png",
      },
      {
        type: "file",
        content: "/workspace/readme.md",
        fileUrl: undefined,
        filename: "readme.md",
      },
      {
        type: "file",
        content: "/workspace/b.jpg",
        fileUrl: "/workspace/b.jpg",
        filename: "b.jpg",
      },
    ]);
  });

  test("parses initial-prompt attachments for every native agent", () => {
    const rawContent = [
      "Compare this layout",
      '<attached-files><attachment type="image" path="/tmp/layout&amp;notes.png" filename="layout&amp;notes.png" /></attached-files>',
    ].join("\n");
    const message: NativeMessage = {
      id: "native-initial-prompt",
      role: "user",
      content: rawContent,
      createdAt: "2026-08-14T18:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.content).toBe("Compare this layout");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Compare this layout" },
      {
        type: "file",
        content: "/tmp/layout&notes.png",
        fileUrl: "/tmp/layout&notes.png",
        filename: "layout&notes.png",
      },
    ]);
  });

  test("renders transcript annotations as structured reference parts for every native agent", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("Can you confirm this?", [
      {
        id: "reference-1",
        text: "The trigger is configured in europe-west2.",
        comment: "Check it",
      },
      { id: "reference-2", text: "Run the deployment", comment: "" },
    ]);
    const message: NativeMessage = {
      id: "native-annotated-prompt",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T14:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.content).toBe("Can you confirm this?");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Can you confirm this?" },
      {
        type: "transcript-reference",
        content: "The trigger is configured in europe-west2.",
        reference: 1,
        comment: "Check it",
      },
      {
        type: "transcript-reference",
        content: "Run the deployment",
        reference: 2,
      },
    ]);
  });

  test("keeps where each quote was collected", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("Look", [
      { id: "a", text: "Save", comment: "page note", source: "browser" },
      { id: "b", text: "Header frame", comment: "Tighten", source: "design" },
      { id: "c", text: "Earlier answer", comment: "Why?" },
    ]);
    const { parts } = normalizeNativeMessage({
      id: "native-quote-sources",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T14:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    });

    expect(parts.slice(1)).toEqual([
      {
        type: "transcript-reference",
        content: "Save",
        reference: 1,
        comment: "page note",
        source: "browser",
      },
      {
        type: "transcript-reference",
        content: "Header frame",
        reference: 2,
        comment: "Tighten",
        source: "design",
      },
      { type: "transcript-reference", content: "Earlier answer", reference: 3, comment: "Why?" },
    ]);
  });

  test("normalizes an annotation-only prompt without losing its reference", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("", [
      { id: "reference-1", text: "Only quoted context", comment: "Explain this" },
    ]);

    expect(
      normalizeNativeMessage({
        id: "native-reference-only",
        role: "user",
        content: rawContent,
        createdAt: "2026-09-08T14:00:00.000Z",
        parts: [{ type: "text", content: rawContent }],
      }),
    ).toMatchObject({
      content: "",
      parts: [
        {
          type: "transcript-reference",
          content: "Only quoted context",
          reference: 1,
          comment: "Explain this",
        },
      ],
    });
  });

  test("renders Claude transcript annotations as structured reference parts", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("Explain", [
      { id: "reference-1", text: "Quoted Claude output", comment: "Why?" },
    ]);
    const normalized = normalizeClaudeMessage({
      id: "claude-annotated-prompt",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T14:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    });

    expect(normalized.content).toBe("Explain");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Explain" },
      {
        type: "transcript-reference",
        content: "Quoted Claude output",
        reference: 1,
        comment: "Why?",
      },
    ]);
  });

  test("keeps attachments and transcript references as distinct prompt objects", () => {
    const promptWithAttachment = [
      "Compare these",
      '<attached-files><attachment type="image" path="/workspace/shot.png" filename="shot.png" /></attached-files>',
    ].join("\n");
    const rawContent = buildPromptWithTranscriptAnnotations(promptWithAttachment, [
      { id: "reference-1", text: "Earlier answer", comment: "Compare against this" },
    ]);
    const normalized = normalizeNativeMessage({
      id: "native-attachment-and-reference",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T14:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    });

    expect(normalized.parts.map((part) => part.type)).toEqual([
      "text",
      "file",
      "transcript-reference",
    ]);
    expect(normalized.content).toBe("Compare these");
  });

  test("deduplicates a structured file part and preserves the XML filename", () => {
    const rawContent = [
      "Inspect this",
      '<attached-files><attachment type="image" path="/workspace/generated-a.png" filename="original-a.png" /></attached-files>',
    ].join("\n");
    const message: NativeMessage = {
      id: "native-structured-initial-prompt",
      role: "user",
      content: rawContent,
      createdAt: "2026-08-14T18:00:00.000Z",
      parts: [
        { type: "text", content: rawContent },
        {
          type: "file",
          content: "/workspace/generated-a.png",
          fileUrl: "/workspace/generated-a.png",
        },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.parts.filter((part) => part.type === "file")).toEqual([
      {
        type: "file",
        content: "/workspace/generated-a.png",
        fileUrl: "/workspace/generated-a.png",
        filename: "original-a.png",
      },
    ]);
  });

  test("hides initial-prompt path boilerplate while preserving the image part", () => {
    const rawContent =
      "Make the profile match\n\n" +
      "Attached files have been saved in the workspace. Use these paths as task context:\n" +
      "- screenshot.png: /workspace/.orkestrator/initial-prompt/screenshot.png";
    const message: NativeMessage = {
      id: "native-initial-prompt-path-reference",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T16:25:00.000Z",
      parts: [
        { type: "text", content: rawContent },
        {
          type: "file",
          content: "/workspace/.orkestrator/initial-prompt/screenshot.png",
          fileUrl: "/workspace/.orkestrator/initial-prompt/screenshot.png",
          filename: "screenshot.png",
        },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.content).toBe("Make the profile match");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Make the profile match" },
      {
        type: "file",
        content: "/workspace/.orkestrator/initial-prompt/screenshot.png",
        fileUrl: "/workspace/.orkestrator/initial-prompt/screenshot.png",
        filename: "screenshot.png",
      },
    ]);
  });

  test("always hides a marked path block, even when the file part spells the file differently", () => {
    const rawContent = buildInitialPromptWithAttachmentReferences("Why do I need separate apps?", [
      { name: "clipboard.png", path: "/workspace/.orkestrator/clipboard/clipboard.png" },
    ]);
    const message: NativeMessage = {
      id: "native-marked-path-reference",
      role: "user",
      content: rawContent,
      createdAt: "2026-10-21T11:49:31.000Z",
      parts: [
        { type: "text", content: rawContent },
        { type: "file", content: "clipboard.png", fileUrl: "data:image/png;base64,QUJD" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    expect(normalized.content).toBe("Why do I need separate apps?");
    expect(normalized.parts).toEqual([
      { type: "text", content: "Why do I need separate apps?" },
      { type: "file", content: "clipboard.png", fileUrl: "data:image/png;base64,QUJD" },
    ]);
  });

  test("shows the files of a marked path block when no structured part carries them", () => {
    const rawContent = buildInitialPromptWithAttachmentReferences("Use the requirements", [
      { name: "requirements.md", path: "/workspace/.orkestrator/initial-prompt/requirements.md" },
    ]);
    const message: NativeMessage = {
      id: "native-marked-path-only",
      role: "user",
      content: rawContent,
      createdAt: "2026-10-21T11:49:31.000Z",
      parts: [{ type: "text", content: rawContent }],
    };

    expect(normalizeNativeMessage(message).parts).toEqual([
      { type: "text", content: "Use the requirements" },
      {
        type: "file",
        content: "/workspace/.orkestrator/initial-prompt/requirements.md",
        filename: "requirements.md",
      },
    ]);
  });

  test.each(["native", "claude"] as const)(
    "%s retains marker-only documents beside structured or XML images after hydration",
    (provider) => {
      for (const structured of [false, true]) {
        for (const prompt of ["", "Implement this"]) {
          const image = { name: "shot.png", path: "/work/Client: Demo/shot.png" };
          const document = {
            name: "requirements: v2.md",
            path: "/work/Client: Demo/requirements: v2.md",
          };
          const content =
            buildInitialPromptWithAttachmentReferences(prompt, [image, document]) +
            (structured
              ? ""
              : `\n<attached-files><attachment type="image" path="${image.path}" filename="${image.name}" /></attached-files>`);
          const message: NativeMessage = {
            id: "mixed-startup",
            role: "user",
            content,
            createdAt: "2026-10-21T12:00:00Z",
            parts: [
              { type: "text", content },
              ...(structured
                ? [
                    {
                      type: "file" as const,
                      content: image.path,
                      fileUrl: "file:///work/Client:%20Demo/shot.png",
                      filename: image.name,
                    },
                  ]
                : []),
            ],
          };
          const normalize = provider === "native" ? normalizeNativeMessage : normalizeClaudeMessage;
          const normalized = normalize(message);
          expect(normalized.content).toBe(prompt);
          expect(normalized.parts.filter((part) => part.type === "file")).toHaveLength(2);
          expect(normalized.parts).toContainEqual({
            type: "file",
            content: document.path,
            filename: document.name,
          });
          expect(normalize(JSON.parse(JSON.stringify(message)))).toEqual(normalized);
          expect(normalizeNativeMessage(normalized)).toEqual(normalized);
        }
      }
    },
  );

  test("does not duplicate OpenCode attachment image parts", () => {
    const content = buildInitialPromptWithAttachmentReferences("Compare", [
      { name: "shot.png", path: "/workspace/shot.png" },
      { name: "notes.md", path: "/workspace/notes.md" },
    ]);
    for (const fileUrl of ["file:///workspace/shot.png", "data:image/png;base64,QUJD"]) {
      const image = {
        type: "image" as const,
        imageSource: "attachment" as const,
        content: "shot.png",
        fileUrl,
      };
      const normalized = normalizeNativeMessage({
        id: "opencode",
        role: "user",
        content,
        createdAt: "2026-10-21T12:00:00Z",
        parts: [{ type: "text", content }, image],
      });
      expect(normalized.parts).toHaveLength(3);
      expect(normalized.parts).toEqual(
        expect.arrayContaining([
          { type: "text", content: "Compare" },
          image,
          { type: "file", content: "/workspace/notes.md", filename: "notes.md" },
        ]),
      );
    }
  });

  test("does not conflate different absolute paths with the same filename", () => {
    const content = buildInitialPromptWithAttachmentReferences("Compare", [
      { name: "shot.png", path: "/work/one/shot.png" },
      { name: "shot.png", path: "/work/two/shot.png" },
    ]);
    const normalized = normalizeNativeMessage({
      id: "same-name",
      role: "user",
      content,
      createdAt: "2026-10-21T12:00:00Z",
      parts: [{ type: "file", content: "/work/one/shot.png" }],
    });
    expect(
      normalized.parts.filter((part) => part.type === "file").map((part) => part.content),
    ).toEqual(["/work/one/shot.png", "/work/two/shot.png"]);
  });

  test.each([true, false])(
    "literal marker text does not synthesize files (closed: %s)",
    (closed) => {
      const content =
        "<orkestrator-attachment-paths>\n- fake.png: /work/fake.png" +
        (closed ? "\n</orkestrator-attachment-paths>" : "");
      const message: NativeMessage = {
        id: "literal",
        role: "user",
        content,
        createdAt: "2026-10-21T12:00:00Z",
        parts: [{ type: "text", content }],
      };
      expect(normalizeNativeMessage(message)).toEqual(message);
      expect(normalizeClaudeMessage(message)).toMatchObject({ content, parts: message.parts });
    },
  );

  test("preserves initial-prompt path references without a structured file part", () => {
    const rawContent =
      "Use the requirements\n\n" +
      "Attached files have been saved in the workspace. Use these paths as task context:\n" +
      "- requirements.md: /workspace/.orkestrator/initial-prompt/requirements.md";
    const message: NativeMessage = {
      id: "native-initial-prompt-path-only",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T16:25:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    };

    const attachmentOnlyContent =
      "Attached files have been saved in the workspace. Use these paths as task context:\n" +
      "- requirements.md: /workspace/.orkestrator/initial-prompt/requirements.md";
    const attachmentOnlyMessage: NativeMessage = {
      id: "native-initial-prompt-file-only",
      role: "user",
      content: attachmentOnlyContent,
      createdAt: "2026-09-08T16:25:00.000Z",
      parts: [{ type: "text", content: attachmentOnlyContent }],
    };

    expect(normalizeNativeMessage(message)).toEqual(message);
    expect(normalizeNativeMessage(attachmentOnlyMessage)).toEqual(attachmentOnlyMessage);
    expect(
      normalizeClaudeMessage({
        ...attachmentOnlyMessage,
        id: "claude-initial-prompt-file-only",
      }),
    ).toMatchObject({
      content: attachmentOnlyContent,
      parts: [{ type: "text", content: attachmentOnlyContent }],
    });
  });

  test("preserves user-authored reference-shaped prose without a matching file part", () => {
    const rawContent =
      "Document this format:\n\n" +
      "Attached files have been saved in the workspace. Use these paths as task context:\n" +
      "- name: value";
    const message: NativeMessage = {
      id: "native-user-authored-path-reference",
      role: "user",
      content: rawContent,
      createdAt: "2026-09-08T16:25:00.000Z",
      parts: [
        { type: "text", content: rawContent },
        {
          type: "file",
          content: "/workspace/unrelated.txt",
          filename: "unrelated.txt",
        },
      ],
    };

    expect(normalizeNativeMessage(message)).toEqual(message);
  });

  test("preserves whitespace-only text parts when no reference block exists", () => {
    const message: NativeMessage = {
      id: "native-whitespace-only-part",
      role: "user",
      content: "Fallback copy content",
      createdAt: "2026-09-08T16:25:00.000Z",
      parts: [{ type: "text", content: "  \n\t " }],
    };

    expect(normalizeNativeMessage(message)).toEqual(message);
  });

  test("decodes numeric attribute entities and leaves undecodable ones verbatim", () => {
    const attachments = [
      // Decimal, uppercase hex, and lowercase hex all round-trip.
      '<attachment type="image" path="/w/o&#39;brien&#X2F;a.png" filename="o&#39;brien&#x2f;a.png" />',
      // Above the Unicode maximum, so there is no character to decode it to.
      '<attachment type="image" path="/w/b&#x110000;.png" filename="b&#x110000;.png" />',
      // A single-pass decode must not re-scan its own output into a new entity.
      '<attachment type="image" path="/w/c&amp;lt;.png" filename="c&amp;lt;.png" />',
    ].join("");
    const content = `Look\n<attached-files>${attachments}</attached-files>`;

    const { attachments: parsed } = parseNativeAttachmentsFromContent(content);

    expect(parsed.map((part) => part.content)).toEqual([
      "/w/o'brien/a.png",
      "/w/b&#x110000;.png",
      "/w/c&lt;.png",
    ]);
    expect(parsed.map((part) => part.filename)).toEqual([
      "o'brien/a.png",
      "b&#x110000;.png",
      "c&lt;.png",
    ]);
  });

  test("deduplicates an attachment a provider spelled as a file URL", () => {
    const rawContent = [
      "Inspect this",
      '<attached-files><attachment type="image" path="/workspace/staged a.png" filename="original-a.png" /></attached-files>',
    ].join("\n");
    const message: NativeMessage = {
      id: "native-file-url-initial-prompt",
      role: "user",
      content: rawContent,
      createdAt: "2026-08-14T18:00:00.000Z",
      parts: [
        { type: "text", content: rawContent },
        // OpenCode names the part by filename and carries the location in a
        // percent-encoded file URL, so neither field matches the XML copy.
        {
          type: "file",
          content: "staged a.png",
          fileUrl: "file:///workspace/staged%20a.png",
        },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    // One part, not two: comparing the raw fields would have missed that these
    // are the same file. The XML copy sits earlier in the message, so it is the
    // one kept.
    expect(normalized.parts.filter((part) => part.type === "file")).toEqual([
      {
        type: "file",
        content: "/workspace/staged a.png",
        fileUrl: "/workspace/staged a.png",
        filename: "original-a.png",
      },
    ]);
  });

  test("fills in a file URL the structured copy was missing", () => {
    const rawContent = [
      "Inspect this",
      '<attached-files><attachment type="image" path="/workspace/a.png" filename="a.png" /></attached-files>',
    ].join("\n");
    const message: NativeMessage = {
      id: "native-missing-file-url",
      role: "user",
      content: rawContent,
      createdAt: "2026-08-14T18:00:00.000Z",
      parts: [
        { type: "text", content: rawContent },
        { type: "file", content: "/workspace/a.png" },
      ],
    };

    const normalized = normalizeNativeMessage(message);

    // Without the merged URL the kept copy would never render as an image.
    expect(normalized.parts.filter((part) => part.type === "file")).toEqual([
      {
        type: "file",
        content: "/workspace/a.png",
        fileUrl: "/workspace/a.png",
        filename: "a.png",
      },
    ]);
  });

  test("keeps two attachments that only share a filename apart", () => {
    const rawContent = [
      "Compare",
      "<attached-files>" +
        '<attachment type="image" path="/workspace/one/shot.png" filename="shot.png" />' +
        '<attachment type="image" path="/workspace/two/shot.png" filename="shot.png" />' +
        "</attached-files>",
    ].join("\n");
    const message: NativeMessage = {
      id: "native-same-filename",
      role: "user",
      content: rawContent,
      createdAt: "2026-08-14T18:00:00.000Z",
      parts: [{ type: "text", content: rawContent }],
    };

    const normalized = normalizeNativeMessage(message);

    expect(
      normalized.parts.filter((part) => part.type === "file").map((part) => part.content),
    ).toEqual(["/workspace/one/shot.png", "/workspace/two/shot.png"]);
  });

  test("leaves malformed attachment blocks in message text", () => {
    const content = 'Keep this <attached-files><attachment type="image" path="/workspace/a.png" />';

    expect(parseNativeAttachmentsFromContent(content)).toEqual({
      cleanContent: content,
      attachments: [],
    });
  });

  test("normalizes every supported Claude part and rejects unknown variants", () => {
    const supported: ClaudeMessagePart[] = [
      { type: "text", content: "", sourcePartId: "text-id" },
      { type: "thinking", content: "Reason", sourcePartId: "thinking-id" },
      { type: "file", content: "/workspace/a.txt" },
      {
        type: "tool-invocation",
        content: "Read",
        toolName: "Read",
        toolUseId: "tool-1",
        toolState: "pending",
      },
      {
        type: "tool-result",
        content: "contents",
        toolName: "Read",
        toolState: "success",
        toolOutput: "contents",
      },
    ];

    expect(supported.map(normalizeClaudePart)).toEqual([
      { type: "text", content: "", sourcePartId: "text-id" },
      { type: "thinking", content: "Reason", sourcePartId: "thinking-id" },
      { type: "file", content: "/workspace/a.txt" },
      expect.objectContaining({
        type: "tool-invocation",
        content: "Read",
        toolName: "Read",
        toolUseId: "tool-1",
        toolState: "pending",
      }),
      expect.objectContaining({
        type: "tool-result",
        content: "contents",
        toolOutput: "contents",
      }),
    ]);
    expect(normalizeClaudePart({ type: "unknown" } as unknown as ClaudeMessagePart)).toBeNull();
  });

  test("deduplicates only adjacent non-empty streamed prefixes", () => {
    const deduped = dedupeStreamedNativeParts([
      { type: "text", content: "Complete response" },
      { type: "text", content: "Complete" },
      { type: "text", content: " " },
      { type: "text", content: " " },
      { type: "thinking", content: "Plan" },
      { type: "text", content: "Complete" },
    ]);

    expect(deduped).toEqual([
      { type: "text", content: "Complete response" },
      { type: "text", content: " " },
      { type: "text", content: " " },
      { type: "thinking", content: "Plan" },
      { type: "text", content: "Complete" },
    ]);
  });

  test("keeps a provider summary separate from a reply with the same prefix", () => {
    for (const [summary, reply] of [
      ["Ready", "Ready"],
      ["Ready", "Ready to review."],
      ["Ready to review.", "Ready"],
    ] as const) {
      const note = { type: "text" as const, content: summary, summarized: true };
      const answer = { type: "text" as const, content: reply };
      expect(dedupeStreamedNativeParts([note, answer])).toEqual([note, answer]);
      expect(dedupeStreamedNativeParts([answer, note])).toEqual([answer, note]);
    }
  });

  test("keeps distinct provider notes even when their summaries match", () => {
    const first = { type: "text" as const, content: "Ready", summarized: true, sourcePartId: "a" };
    const second = { ...first, sourcePartId: "b" };
    expect(dedupeStreamedNativeParts([first, second])).toEqual([first, second]);
    expect(dedupeStreamedNativeParts([first, { ...first }])).toEqual([first]);
  });

  test("compares deferred identity before collapsing streamed previews", () => {
    const first = { type: "thinking" as const, content: "Shared…", contentDetailRef: "first" };
    const second = { ...first, contentDetailRef: "second" };
    const inline = { type: "thinking" as const, content: "Shared…" };
    expect(dedupeStreamedNativeParts([first, second, inline])).toEqual([first, second, inline]);
    expect(dedupeStreamedNativeParts([first, { ...first }])).toEqual([first]);
    expect(dedupeStreamedNativeParts([inline, first])).toEqual([inline, first]);
  });

  test("groups tools around agent boundaries and discards standalone results", () => {
    const grouped = groupNativeToolActivity([
      { type: "thinking", content: "Plan" },
      { type: "tool-result", content: "hidden result" },
      {
        type: "subagent",
        content: "reviewer",
        subagentId: "agent-1",
      },
      { type: "tool-invocation", content: "Read", toolName: "Read" },
    ]);

    expect(grouped.map((part) => part.type)).toEqual(["tool-group", "subagent", "tool-group"]);
    expect(groupNativeToolActivity(grouped)).toEqual(grouped);
  });

  test("groups mixed and task-only agent runs idempotently", () => {
    const task = {
      type: "task-group" as const,
      content: "Task",
      task: {
        type: "tool-invocation" as const,
        content: "Task",
        toolUseId: "task-1",
      },
      childTools: [],
    };
    const mixed = groupNativeAgentActivity([
      task,
      { type: "subagent", content: "reviewer", subagentId: "agent-1" },
    ]);
    const taskOnly = groupNativeAgentActivity([
      task,
      {
        ...task,
        task: { ...task.task, toolUseId: "task-2" },
      },
    ]);

    expect(mixed[0]?.type).toBe("agent-group");
    expect(taskOnly[0]?.type).toBe("agent-group");
    expect(groupNativeAgentActivity(mixed)).toEqual(mixed);
    expect(groupNativeAgentActivity(taskOnly)).toEqual(taskOnly);
  });

  test("carries the backend task snapshot through normalization untouched", () => {
    // The whole task-list feature is invisible if this one field is dropped in
    // translation, and nothing else in the pipeline would fail.
    const part: ClaudeMessagePart = {
      type: "tool-invocation",
      content: "",
      toolName: "TaskUpdate",
      toolState: "success",
      toolArgs: { taskId: "2", status: "in_progress" },
      toolOutput: "Updated task #2 status",
      taskSnapshot: {
        items: [
          { id: "1", subject: "First", status: "completed" },
          { id: "2", subject: "Second", status: "in_progress" },
        ],
        complete: false,
        changedTaskId: "2",
        truncated: 4,
      },
    };

    const normalized = normalizeClaudePart(part);

    expect(normalized?.taskSnapshot).toEqual(part.taskSnapshot!);
  });

  test("leaves the task snapshot absent when the backend supplied none", () => {
    const normalized = normalizeClaudePart({
      type: "tool-invocation",
      content: "",
      toolName: "TaskCreate",
      toolState: "success",
      toolArgs: { subject: "No snapshot" },
    });

    expect(normalized?.taskSnapshot).toBeUndefined();
  });

  test("normalizes arrays of Claude messages without changing their order", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "user-1",
        role: "user",
        content: "Question",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [],
      },
      {
        id: "assistant-1",
        role: "assistant",
        content: "Answer",
        createdAt: "2026-06-18T12:00:01.000Z",
        parts: [{ type: "text", content: "Answer" }],
      },
    ];

    expect(normalizeClaudeMessages(messages).map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
    ]);
  });

  test("splits tool-bounded Claude text into timestamped copy rows", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-fast",
        role: "assistant",
        content: "FirstSecondThird",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
            createdAt: "2026-06-18T12:00:00.000Z",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            createdAt: "2026-06-18T12:00:20.000Z",
          },
          {
            type: "text",
            content: "Second",
            createdAt: "2026-06-18T12:01:00.000Z",
          },
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            createdAt: "2026-06-18T12:01:10.000Z",
          },
          {
            type: "text",
            content: "Third",
            createdAt: "2026-06-18T12:02:00.000Z",
          },
        ],
      },
    ];

    const displayMessages = normalizeClaudeMessagesForDisplay(messages);

    expect(
      displayMessages.map((message) => ({
        id: message.id,
        content: message.content,
        createdAt: message.createdAt,
        partTypes: message.parts.map((part) => part.type),
      })),
    ).toEqual([
      {
        id: "assistant-fast",
        content: "First",
        createdAt: "2026-06-18T12:00:00.000Z",
        partTypes: ["text"],
      },
      {
        id: "assistant-fast:text-block:1",
        content: "",
        createdAt: "2026-06-18T12:00:20.000Z",
        partTypes: ["tool-group"],
      },
      {
        id: "assistant-fast:text-block:2",
        content: "Second",
        createdAt: "2026-06-18T12:01:00.000Z",
        partTypes: ["text"],
      },
      {
        id: "assistant-fast:text-block:3",
        content: "",
        createdAt: "2026-06-18T12:01:10.000Z",
        partTypes: ["tool-group"],
      },
      {
        id: "assistant-fast:text-block:4",
        content: "Third",
        createdAt: "2026-06-18T12:02:00.000Z",
        partTypes: ["text"],
      },
    ]);
  });

  test("timestamps each split row from its backend parts, not the prompt", () => {
    const messageTimestamp = "2026-06-18T12:00:00.000Z";
    const firstTextTimestamp = "2026-06-18T12:03:00.000Z";
    const toolTimestamp = "2026-06-18T12:04:00.000Z";
    const delayedTextTimestamp = "2026-06-18T12:05:01.000Z";
    const baseMessage: ClaudeMessage = {
      id: "assistant-stable-timestamp",
      role: "assistant",
      content: "First",
      createdAt: messageTimestamp,
      parts: [
        {
          type: "text",
          content: "First",
          createdAt: firstTextTimestamp,
        },
      ],
    };

    const beforeSplit = normalizeClaudeMessagesForDisplay([baseMessage]);
    const afterSplit = normalizeClaudeMessagesForDisplay([
      {
        ...baseMessage,
        content: "FirstSecond",
        parts: [
          ...baseMessage.parts,
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            createdAt: toolTimestamp,
          },
          {
            type: "text",
            content: "Second",
            createdAt: delayedTextTimestamp,
          },
        ],
      },
    ]);

    expect(beforeSplit[0]?.createdAt).toBe(firstTextTimestamp);
    expect(afterSplit).toHaveLength(3);
    expect(afterSplit[0]?.id).toBe(baseMessage.id);
    expect(afterSplit[0]?.createdAt).toBe(firstTextTimestamp);
    expect(afterSplit[1]?.createdAt).toBe(toolTimestamp);
    expect(afterSplit[2]?.createdAt).toBe(delayedTextTimestamp);
  });

  test("splits Claude text across a reasoning boundary", () => {
    const displayMessages = normalizeClaudeMessagesForDisplay([
      {
        id: "assistant-reasoning-boundary",
        role: "assistant",
        content: "FirstSecond",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
            createdAt: "2026-06-18T12:00:00.000Z",
          },
          {
            type: "thinking",
            content: "I should inspect another path.",
            createdAt: "2026-06-18T12:01:00.000Z",
          },
          {
            type: "text",
            content: "Second",
            createdAt: "2026-06-18T12:02:01.000Z",
          },
        ],
      },
    ]);

    expect(displayMessages).toHaveLength(3);
    expect(
      displayMessages.map((message) => ({
        content: message.content,
        partTypes: message.parts.map((part) => part.type),
      })),
    ).toEqual([
      {
        content: "First",
        partTypes: ["text"],
      },
      {
        content: "",
        partTypes: ["tool-group"],
      },
      {
        content: "Second",
        partTypes: ["text"],
      },
    ]);
  });

  test("splits Claude text even when part timestamps are missing or unusable", () => {
    const displayMessages = normalizeClaudeMessagesForDisplay([
      {
        id: "assistant-unusable-timestamp",
        role: "assistant",
        content: "FirstSecond",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
          },
          {
            type: "text",
            content: "Second",
          },
        ],
      },
    ]);

    expect(
      displayMessages.map((message) => ({
        id: message.id,
        content: message.content,
        partTypes: message.parts.map((part) => part.type),
      })),
    ).toEqual([
      {
        id: "assistant-unusable-timestamp",
        content: "First",
        partTypes: ["text"],
      },
      {
        id: "assistant-unusable-timestamp:text-block:1",
        content: "",
        partTypes: ["tool-group"],
      },
      {
        id: "assistant-unusable-timestamp:text-block:2",
        content: "Second",
        partTypes: ["text"],
      },
    ]);
  });

  test("creates a new row for each text and tool section", () => {
    const displayMessages = normalizeClaudeMessagesForDisplay([
      {
        id: "assistant-three-rows",
        role: "assistant",
        content: "FirstSecondThird",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
            createdAt: "2026-06-18T12:00:00.000Z",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            createdAt: "2026-06-18T12:01:00.000Z",
          },
          {
            type: "text",
            content: "Second",
            createdAt: "2026-06-18T12:02:01.000Z",
          },
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            createdAt: "2026-06-18T12:03:00.000Z",
          },
          {
            type: "text",
            content: "Third",
            createdAt: "2026-06-18T12:04:02.000Z",
          },
        ],
      },
    ]);

    expect(
      displayMessages.map((message) => ({
        id: message.id,
        content: message.content,
        createdAt: message.createdAt,
      })),
    ).toEqual([
      {
        id: "assistant-three-rows",
        content: "First",
        createdAt: "2026-06-18T12:00:00.000Z",
      },
      {
        id: "assistant-three-rows:text-block:1",
        content: "",
        createdAt: "2026-06-18T12:01:00.000Z",
      },
      {
        id: "assistant-three-rows:text-block:2",
        content: "Second",
        createdAt: "2026-06-18T12:02:01.000Z",
      },
      {
        id: "assistant-three-rows:text-block:3",
        content: "",
        createdAt: "2026-06-18T12:03:00.000Z",
      },
      {
        id: "assistant-three-rows:text-block:4",
        content: "Third",
        createdAt: "2026-06-18T12:04:02.000Z",
      },
    ]);
  });

  test("passes non-assistant messages through without cloning or splitting", () => {
    const message: NativeMessage = {
      id: "system-message",
      role: "system",
      content: "FirstSecond",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        {
          type: "text",
          content: "First",
          createdAt: "2026-06-18T12:00:00.000Z",
        },
        { type: "tool-invocation", content: "Read", toolName: "Read" },
        {
          type: "text",
          content: "Second",
          createdAt: "2026-06-18T12:05:00.000Z",
        },
      ],
    };

    const displayMessages = splitAssistantTranscriptBlocks(message);

    expect(displayMessages).toEqual([message]);
    expect(displayMessages[0]).toBe(message);
  });

  test("does not split adjacent Claude text without a tool or reasoning boundary", () => {
    const messages: ClaudeMessage[] = [
      {
        id: "assistant-adjacent",
        role: "assistant",
        content: "FirstSecond",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
            createdAt: "2026-06-18T12:00:00.000Z",
          },
          {
            type: "text",
            content: "Second",
            createdAt: "2026-06-18T12:05:00.000Z",
          },
        ],
      },
    ];

    expect(normalizeClaudeMessagesForDisplay(messages)).toHaveLength(1);
  });

  test("splits Codex and OpenCode assistant turns at the same text/tool boundary", () => {
    const message: NativeMessage = {
      id: "codex-1",
      role: "assistant",
      content: "BeforeAfter",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        {
          type: "text",
          content: "Before",
          createdAt: "2026-06-18T12:00:05.000Z",
        },
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          createdAt: "2026-06-18T12:00:20.000Z",
        },
        {
          type: "text",
          content: "After",
          createdAt: "2026-06-18T12:00:40.000Z",
        },
      ],
    };

    const rows = normalizeNativeMessages([message]);
    expect(
      rows.map((row) => ({
        id: row.id,
        content: row.content,
        createdAt: row.createdAt,
        partTypes: row.parts.map((part) => part.type),
      })),
    ).toEqual([
      {
        id: "codex-1",
        content: "Before",
        createdAt: "2026-06-18T12:00:05.000Z",
        partTypes: ["text"],
      },
      {
        id: "codex-1:text-block:1",
        content: "",
        createdAt: "2026-06-18T12:00:20.000Z",
        partTypes: ["tool-group"],
      },
      {
        id: "codex-1:text-block:2",
        content: "After",
        createdAt: "2026-06-18T12:00:40.000Z",
        partTypes: ["text"],
      },
    ]);
  });

  test("stamps a section from the newest timestamp nested in a task group", () => {
    // A task group's own clock is the launch; its child tools carry the work.
    // Reading only the top-level part would date the section at the launch and
    // report a long agent run as instantaneous.
    const rows = normalizeNativeMessages([
      {
        id: "codex-2",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "task-group",
            content: "",
            task: {
              type: "tool-invocation",
              content: "Explore",
              toolName: "Task",
              createdAt: "2026-06-18T12:00:10.000Z",
            },
            childTools: [
              {
                type: "tool-invocation",
                content: "Read",
                toolName: "Read",
                createdAt: "2026-06-18T12:02:00.000Z",
              },
              {
                type: "tool-invocation",
                content: "Grep",
                toolName: "Grep",
                createdAt: "2026-06-18T12:05:30.000Z",
              },
            ],
          },
        ],
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.createdAt).toBe("2026-06-18T12:05:30.000Z");
  });

  test("stamps a section from the newest timestamp nested in a tool group", () => {
    const rows = normalizeNativeMessages([
      {
        id: "codex-3",
        role: "assistant",
        content: "",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          {
            type: "tool-group",
            content: "",
            parts: [
              {
                type: "tool-invocation",
                content: "Read",
                toolName: "Read",
                createdAt: "2026-06-18T12:01:00.000Z",
              },
              {
                type: "tool-invocation",
                content: "Grep",
                toolName: "Grep",
                createdAt: "2026-06-18T12:03:00.000Z",
              },
            ],
          },
        ],
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.createdAt).toBe("2026-06-18T12:03:00.000Z");
  });

  test("keeps the message clock when no part carries a usable timestamp", () => {
    const rows = normalizeNativeMessages([
      {
        id: "codex-4",
        role: "assistant",
        content: "no clocks",
        createdAt: "2026-06-18T12:00:00.000Z",
        parts: [
          { type: "text", content: "no clocks" },
          { type: "tool-invocation", content: "Read", toolName: "Read", createdAt: "not-a-date" },
        ],
      },
    ]);

    expect(rows.map((row) => row.createdAt)).toEqual([
      "2026-06-18T12:00:00.000Z",
      "2026-06-18T12:00:00.000Z",
    ]);
  });
});

describe("getNativeSourceMessageId", () => {
  test("passes an unsplit id through unchanged", () => {
    expect(getNativeSourceMessageId("msg-1")).toBe("msg-1");
    expect(getNativeSourceMessageId("")).toBe("");
  });

  test("resolves a split display row back to its persisted message", () => {
    expect(getNativeSourceMessageId("msg-1:text-block:7")).toBe("msg-1");
  });

  test("resolves every row a real split produces", () => {
    // The bridge only ever sees the persisted id, so each display row this
    // splitter emits has to map back onto exactly one message on disk.
    const rows = splitAssistantTranscriptBlocks({
      id: "assistant-1",
      role: "assistant",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [
        {
          type: "text",
          content: "First",
          createdAt: "2026-06-18T12:00:00.000Z",
        },
        {
          type: "tool-invocation",
          content: "Bash",
          createdAt: "2026-06-18T12:01:00.000Z",
        },
        {
          type: "text",
          content: "Second",
          createdAt: "2026-06-18T12:10:00.000Z",
        },
      ],
    });

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((row) => getNativeSourceMessageId(row.id))).toEqual(
      rows.map(() => "assistant-1"),
    );
  });

  test("truncates at the first marker so a nested split cannot leak through", () => {
    expect(getNativeSourceMessageId("msg-1:text-block:2:text-block:5")).toBe("msg-1");
  });
});

describe("normalization identity cache", () => {
  const makeMessage = (): NativeMessage => ({
    id: "native-1",
    role: "assistant",
    content: "Done",
    createdAt: "2026-06-18T12:00:00.000Z",
    parts: [
      { type: "text", content: "Before" },
      { type: "tool-invocation", content: "Read", toolName: "Read" },
      { type: "text", content: "After" },
    ],
  });

  test("returns the identical normalized object for an unchanged source message", () => {
    const message = makeMessage();

    const first = normalizeNativeMessage(message);
    const second = normalizeNativeMessage(message);
    const third = normalizeNativeMessage(message);

    expect(second).toBe(first);
    // Codex and OpenCode share the provider-neutral normalizer, so the cache
    // must be shared too.
    expect(third).toBe(first);
    // Normalized content is still correct.
    expect(first.parts.map((part) => part.type)).toEqual(["text", "tool-group", "text"]);
  });

  test("returns a new normalized object when the source message object changes", () => {
    const message = makeMessage();
    const first = normalizeNativeMessage(message);

    // Stores replace the message object on every update, so a changed message
    // is a new object and must miss the cache.
    const updated: NativeMessage = {
      ...message,
      parts: [...message.parts, { type: "text", content: "More" }],
    };
    const second = normalizeNativeMessage(updated);

    expect(second).not.toBe(first);
    expect(second.parts.map((part) => part.type)).toEqual(["text", "tool-group", "text", "text"]);
    expect(second.parts.at(-1)?.content).toBe("More");
  });

  test("caches Claude normalization and display splitting per source object", () => {
    const claudeMessage: ClaudeMessage = {
      id: "assistant-1",
      role: "assistant",
      content: "Hello",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [{ type: "text", content: "Hello", createdAt: "2026-06-18T12:00:00.000Z" }],
    };

    expect(normalizeClaudeMessage(claudeMessage)).toBe(normalizeClaudeMessage(claudeMessage));

    const [firstRows, secondRows] = [
      normalizeClaudeMessagesForDisplay([claudeMessage]),
      normalizeClaudeMessagesForDisplay([claudeMessage]),
    ];
    expect(firstRows[0]).toBe(secondRows[0]!);
  });
});

describe("messageHasVisibleContent", () => {
  const makeMessage = (parts: NativeMessage["parts"], content = ""): NativeMessage => ({
    id: "native-content-1",
    role: "assistant",
    content,
    createdAt: "2026-06-18T12:00:00.000Z",
    parts,
  });

  test("treats an info-only message with no parts as empty", () => {
    expect(messageHasVisibleContent(makeMessage([]))).toBe(false);
  });

  test("treats concatenated text content as visible", () => {
    expect(messageHasVisibleContent(makeMessage([], "Streamed answer"))).toBe(true);
  });

  test("treats whitespace-only message content as empty", () => {
    // The `content` short-circuit trims, so an assistant whose only payload is
    // layout whitespace is still an empty block.
    expect(messageHasVisibleContent(makeMessage([], "   \n\t "))).toBe(false);
  });

  test("treats non-empty text and thinking parts as visible", () => {
    expect(messageHasVisibleContent(makeMessage([{ type: "text", content: "Answer" }]))).toBe(true);
    expect(
      messageHasVisibleContent(
        makeMessage([
          {
            type: "async-question",
            content: "",
            asyncQuestion: {
              itemId: "question-1",
              questions: [{ id: "question-1:0", title: "Which target?", options: [] }],
            },
          },
        ]),
      ),
    ).toBe(true);
    expect(
      messageHasVisibleContent(makeMessage([{ type: "thinking", content: "Reasoning" }])),
    ).toBe(true);
  });

  test("treats an empty text part as empty until content streams in", () => {
    expect(messageHasVisibleContent(makeMessage([{ type: "text", content: "" }]))).toBe(false);
  });

  test("treats whitespace-only text and thinking parts as empty", () => {
    expect(messageHasVisibleContent(makeMessage([{ type: "text", content: "   " }]))).toBe(false);
    expect(messageHasVisibleContent(makeMessage([{ type: "thinking", content: "\n\t " }]))).toBe(
      false,
    );
  });

  test("treats an empty thinking part as empty", () => {
    expect(messageHasVisibleContent(makeMessage([{ type: "thinking", content: "" }]))).toBe(false);
  });

  test("treats a lone tool result as empty since it renders nothing", () => {
    expect(messageHasVisibleContent(makeMessage([{ type: "tool-result", content: "" }]))).toBe(
      false,
    );
  });

  test("treats a tool result as empty even when it carries output", () => {
    // The result renders inline with its invocation, so its content never
    // reaches the transcript on its own — having output changes nothing.
    expect(
      messageHasVisibleContent(
        makeMessage([{ type: "tool-result", content: "exit 0\n42 files changed" }]),
      ),
    ).toBe(false);
  });

  test("treats empty tool and agent groups as empty", () => {
    // Both group renderers return null at zero children, so classifying them
    // as visible would hang a model label above a row that paints nothing.
    expect(
      messageHasVisibleContent(makeMessage([{ type: "tool-group", content: "", parts: [] }])),
    ).toBe(false);
    expect(
      messageHasVisibleContent(makeMessage([{ type: "agent-group", content: "", parts: [] }])),
    ).toBe(false);
  });

  test("treats populated tool and agent groups as visible", () => {
    expect(
      messageHasVisibleContent(
        makeMessage([
          {
            type: "tool-group",
            content: "",
            parts: [
              { type: "tool-invocation", content: "", toolName: "Read", toolState: "success" },
            ],
          },
        ]),
      ),
    ).toBe(true);
    expect(
      messageHasVisibleContent(
        makeMessage([
          {
            type: "agent-group",
            content: "",
            parts: [
              {
                type: "subagent",
                content: "Reviewer",
                subagentName: "Reviewer",
                toolState: "pending",
                subagentActions: [],
              },
            ],
          },
        ]),
      ),
    ).toBe(true);
  });

  test("treats tool invocations, files, and agent activity as visible", () => {
    expect(
      messageHasVisibleContent(
        makeMessage([
          { type: "tool-invocation", content: "", toolName: "Read", toolState: "success" },
        ]),
      ),
    ).toBe(true);
    expect(messageHasVisibleContent(makeMessage([{ type: "file", content: "/tmp/a.txt" }]))).toBe(
      true,
    );
    expect(
      messageHasVisibleContent(
        makeMessage([
          {
            type: "subagent",
            content: "Reviewer",
            subagentName: "Reviewer",
            toolState: "pending",
            subagentActions: [],
          },
        ]),
      ),
    ).toBe(true);
  });

  test("agrees with itself before and after normalization", () => {
    // `findPreviousNativeMessage` classifies raw list messages while
    // `NativeMessage` classifies the normalized copy. If those two verdicts
    // diverge, a row's predecessor and its own footer disagree about whether
    // the same message counts as content.
    const shapes: NativeMessage["parts"][] = [
      [],
      [{ type: "text", content: "Answer" }],
      [{ type: "text", content: "   " }],
      [{ type: "thinking", content: "" }],
      [{ type: "tool-result", content: "output" }],
      [{ type: "tool-group", content: "", parts: [] }],
      [{ type: "agent-group", content: "", parts: [] }],
      [
        { type: "thinking", content: "Reasoning" },
        { type: "tool-result", content: "output" },
      ],
    ];

    for (const parts of shapes) {
      const raw = makeMessage(parts);
      expect({
        parts: JSON.stringify(parts),
        visible: messageHasVisibleContent(normalizeNativeMessage(raw)),
      }).toEqual({
        parts: JSON.stringify(parts),
        visible: messageHasVisibleContent(raw),
      });
    }
  });

  test("treats an unknown future part type as visible until the renderer says otherwise", () => {
    // The switch defaults to visible so a new part type the classifier has not
    // been taught about cannot silently strip attribution from a rendered row.
    // Casting keeps this honest about the fallback rather than pretending the
    // type is a real member of the union.
    const unknownPart = {
      type: "future-part",
      content: "Whatever it renders, it is not nothing",
    } as unknown as NativeMessage["parts"][number];
    expect(messageHasVisibleContent(makeMessage([unknownPart]))).toBe(true);
  });
});

describe("findPreviousNativeMessage", () => {
  const assistant = (id: string, parts: NativeMessage["parts"], content = ""): NativeMessage => ({
    id,
    role: "assistant",
    content,
    createdAt: "2026-06-18T12:00:00.000Z",
    parts,
  });
  const user = (id: string): NativeMessage => ({
    id,
    role: "user",
    content: "Question",
    createdAt: "2026-06-18T11:59:00.000Z",
    parts: [],
  });

  test("returns null for the first message", () => {
    expect(findPreviousNativeMessage([assistant("a", [])], 0)).toBeNull();
  });

  test("returns null for an empty list", () => {
    expect(findPreviousNativeMessage([], 0)).toBeNull();
  });

  test("returns null for a negative index", () => {
    // Virtuoso should never hand us one, but the loop must not read backwards
    // off the front of the array if it ever does.
    expect(findPreviousNativeMessage([assistant("a", [])], -1)).toBeNull();
  });

  test("scans back from the end when the index is past the last message", () => {
    const messages = [user("u"), assistant("content", [{ type: "text", content: "Answer" }])];
    expect(findPreviousNativeMessage(messages, 10)).toBe(messages[1]!);
  });

  test("skips holes in a sparse list", () => {
    const messages = [user("u"), assistant("content", [{ type: "text", content: "Answer" }])];
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [messages[0]!, , messages[1]!] as NativeMessage[];
    expect(findPreviousNativeMessage(sparse, 2)).toBe(messages[0]!);
  });

  test("returns the immediate predecessor when it carries content", () => {
    const messages = [
      assistant("a", [{ type: "text", content: "Answer" }]),
      assistant("b", [{ type: "text", content: "More" }]),
    ];
    expect(findPreviousNativeMessage(messages, 1)).toBe(messages[0]!);
  });

  test("skips empty assistant messages so content anchors on the user", () => {
    const messages = [
      user("u"),
      assistant("empty", []),
      assistant("content", [{ type: "text", content: "Answer" }]),
    ];
    expect(findPreviousNativeMessage(messages, 2)).toBe(messages[0]!);
  });

  test("skips a run of empty assistant messages", () => {
    const messages = [
      user("u"),
      assistant("empty-1", []),
      assistant("empty-2", []),
      assistant("content", [{ type: "text", content: "Answer" }]),
    ];
    expect(findPreviousNativeMessage(messages, 3)).toBe(messages[0]!);
  });

  test("skips an empty message interleaved between two content messages", () => {
    const messages = [
      assistant("content-1", [{ type: "text", content: "First" }]),
      assistant("empty", []),
      assistant("content-2", [{ type: "text", content: "Second" }]),
    ];
    expect(findPreviousNativeMessage(messages, 2)).toBe(messages[0]!);
  });

  test("returns null when only empty assistant messages precede", () => {
    const messages = [assistant("empty-1", []), assistant("empty-2", [])];
    expect(findPreviousNativeMessage(messages, 1)).toBeNull();
  });

  test("returns non-assistant predecessors even when they are empty", () => {
    const systemMessage: NativeMessage = {
      id: "sys",
      role: "system",
      content: "",
      createdAt: "2026-06-18T12:00:00.000Z",
      parts: [],
    };
    const messages = [systemMessage, assistant("content", [])];
    expect(findPreviousNativeMessage(messages, 1)).toBe(systemMessage);
  });
});

describe("coalesceAdjacentToolMessages", () => {
  const toolMessage = (
    id: string,
    createdAt: string,
    toolNames: string[] = ["Read"],
    extra: Partial<NativeMessage> = {},
  ): NativeMessage => ({
    id,
    role: "assistant",
    content: "",
    createdAt,
    parts: toolNames.map((toolName) => ({
      type: "tool-invocation" as const,
      content: toolName,
      toolName,
      createdAt,
    })),
    ...extra,
  });

  test("a coalesced run keeps its id as history merges in front and calls append behind", () => {
    const m2 = toolMessage("m2", "2026-09-03T10:43:20.000Z", ["Read"]);
    const m3 = toolMessage("m3", "2026-09-03T10:43:30.000Z", ["Grep"]);
    const [first] = coalesceAdjacentToolMessages([m2, m3]);
    expect(first?.id).toBe("m2");

    const m1 = toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Glob"], {
      earliestSourceMessageId: "source-start",
      settleAnchorCreatedAt: "2026-09-03T10:43:00.000Z",
    });
    const [paged] = coalesceAdjacentToolMessages([m1, m2, m3]);
    expect(paged).toMatchObject({
      id: "m2",
      earliestSourceMessageId: "source-start",
      latestSourceMessageId: "m3",
      settleAnchorCreatedAt: "2026-09-03T10:43:00.000Z",
    });

    const m4 = toolMessage("m4", "2026-09-03T10:43:25.000Z", ["Bash"], {
      latestSourceMessageId: "source-end",
    });
    const [live] = coalesceAdjacentToolMessages([m1, m2, m3, m4]);
    expect(live).toMatchObject({
      id: "m2",
      createdAt: m3.createdAt,
      earliestSourceMessageId: "source-start",
      latestSourceMessageId: "source-end",
      settleAnchorCreatedAt: "2026-09-03T10:43:00.000Z",
      parts: [
        {
          type: "tool-group",
          parts: ["Glob", "Read", "Grep", "Bash"].map((toolName) => ({ toolName })),
        },
      ],
    });
    expect(coalesceAdjacentToolMessages([m1, m2, m3, m4])[0]).toBe(live);

    // A streaming update can replace a member while both endpoints survive.
    const revised = toolMessage("m3", m3.createdAt, ["Edit"]);
    const [updated] = coalesceAdjacentToolMessages([m1, m2, revised, m4]);
    expect(updated).toMatchObject({
      id: "m2",
      parts: [
        {
          type: "tool-group",
          parts: ["Glob", "Read", "Edit", "Bash"].map((toolName) => ({ toolName })),
        },
      ],
    });
    expect(coalesceAdjacentToolMessages([m1, m2, m3, m4])[0]).toBe(live);
    expect(coalesceAdjacentToolMessages([m1, m2, m3])[0]).toBe(paged);
  });

  test("a cached tool group joins only the leading tool activity of an append", () => {
    const prefix = [
      toolMessage("read", "2026-09-03T10:43:01.000Z", ["Read"]),
      toolMessage("grep", "2026-09-03T10:43:02.000Z", ["Grep"]),
    ];
    const appended = toolMessage("append", "2026-09-03T10:43:03.000Z", [], {
      parts: [
        { type: "thinking", content: "Before the agent", createdAt: "2026-09-03T10:43:03.000Z" },
        { type: "subagent", content: "Agent step", agentState: "finished" },
        { type: "tool-invocation", content: "Edit", toolName: "Edit" },
      ],
    });
    coalesceAdjacentToolMessages(prefix);
    const rows = [...prefix, appended];
    const [warm] = coalesceAdjacentToolMessages(rows);
    const [cold] = coalesceAdjacentToolMessages(rows.map((row) => ({ ...row })));
    expect(warm).toEqual(cold!);
    expect(warm?.parts).toMatchObject([
      {
        type: "tool-group",
        createdAt: "2026-09-03T10:43:03.000Z",
        parts: [{ toolName: "Read" }, { toolName: "Grep" }, { type: "thinking" }],
      },
      { type: "subagent" },
      { type: "tool-group", parts: [{ toolName: "Edit" }] },
    ]);
  });

  test("a cached tool group stays separate when an append starts with a subagent", () => {
    const prefix = [
      toolMessage("read", "2026-09-03T10:43:01.000Z", ["Read"]),
      toolMessage("grep", "2026-09-03T10:43:02.000Z", ["Grep"]),
    ];
    const suffix = toolMessage("append", "2026-09-03T10:43:03.000Z", [], {
      parts: [
        { type: "subagent", content: "Agent step", agentState: "finished" },
        { type: "tool-invocation", content: "Edit", toolName: "Edit" },
      ],
    });
    const [cached] = coalesceAdjacentToolMessages(prefix);
    const rows = [...prefix, suffix];
    const [warm] = coalesceAdjacentToolMessages(rows);
    const [cold] = coalesceAdjacentToolMessages(rows.map((row) => ({ ...row })));

    expect(warm).toEqual(cold!);
    expect(warm!.parts[0]).toBe(cached!.parts[0]!);
    expect(warm!.parts).toMatchObject([
      { type: "tool-group", parts: [{ toolName: "Read" }, { toolName: "Grep" }] },
      { type: "subagent" },
      { type: "tool-group", parts: [{ toolName: "Edit" }] },
    ]);
  });

  test("a cached multi-part prefix regroups its trailing tool activity with an append", () => {
    const prefix = [
      toolMessage("read", "2026-09-03T10:43:01.000Z", ["Read"]),
      toolMessage("agent-and-grep", "2026-09-03T10:43:02.000Z", [], {
        parts: [
          { type: "subagent", content: "Agent step", agentState: "finished" },
          { type: "tool-invocation", content: "Grep", toolName: "Grep" },
        ],
      }),
    ];
    const suffix = toolMessage("edit", "2026-09-03T10:43:03.000Z", ["Edit"]);
    const [cached] = coalesceAdjacentToolMessages(prefix);
    expect(cached!.parts).toHaveLength(3);

    const rows = [...prefix, suffix];
    const [warm] = coalesceAdjacentToolMessages(rows);
    const [cold] = coalesceAdjacentToolMessages(rows.map((row) => ({ ...row })));

    expect(warm).toEqual(cold!);
    expect(warm!.parts).toMatchObject([
      { type: "tool-group", parts: [{ toolName: "Read" }] },
      { type: "subagent" },
      { type: "tool-group", parts: [{ toolName: "Grep" }, { toolName: "Edit" }] },
    ]);
  });

  test("visits a linear number of tool parts when coalescing a fresh run", () => {
    const size = 256;
    let partTypeReads = 0;
    const rows = Array.from({ length: size }, (_, index) =>
      toolMessage(`read-${index}`, "2026-09-03T10:43:01.000Z", [], {
        parts: [
          {
            get type() {
              partTypeReads++;
              return "tool-invocation" as const;
            },
            content: "Read",
            toolName: "Read",
          },
        ],
      }),
    );
    const result = coalesceAdjacentToolMessages(rows);

    // Count classification work without a timing budget. The previous
    // pairwise merge classified every accumulated prefix, so even one
    // read per part per prefix would exceed this per-row allowance.
    expect(partTypeReads).toBeLessThan(32 * size);
    expect(result).toHaveLength(1);
    const [group] = result[0]!.parts;
    expect(group?.type).toBe("tool-group");
    if (group?.type === "tool-group") expect(group.parts).toHaveLength(size);
  });

  test("a run that splits never gives two rows one id", () => {
    const a = toolMessage("a", "2026-09-03T10:43:01.000Z");
    const b = toolMessage("b", "2026-09-03T10:43:02.000Z");
    const c = toolMessage("c", "2026-09-03T10:43:03.000Z");
    expect(coalesceAdjacentToolMessages([a, b, c]).map((row) => row.id)).toEqual(["a"]);
    const prose: NativeMessage = {
      id: "prose",
      role: "assistant",
      content: "Between",
      createdAt: "2026-09-03T10:43:02.500Z",
      parts: [{ type: "text", content: "Between" }],
    };
    const ids = coalesceAdjacentToolMessages([a, b, prose, c]).map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("singleton aliases survive trimming but cannot take another row's source id", () => {
    const aliases = new Map<string, string>();
    const a = toolMessage("a", "2026-09-03T10:43:01.000Z");
    const b = toolMessage("b", "2026-09-03T10:43:02.000Z");
    const prose: NativeMessage = {
      ...a,
      id: "prose",
      content: "Between",
      parts: [{ type: "text", content: "Between" }],
    };
    coalesceAdjacentToolMessages([a, b], aliases);
    expect(coalesceAdjacentToolMessages([{ ...b }], aliases)[0]!.id).toBe("a");
    expect(
      coalesceAdjacentToolMessages([{ ...b }, prose, { ...a }], aliases).map((row) => row.id),
    ).toEqual(["b", "prose", "a"]);
  });

  test("merges consecutive tool-only messages into one tool group", () => {
    const rows = normalizeNativeMessages([
      toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Read", "Read"]),
      toolMessage("m2", "2026-09-03T10:43:20.000Z", ["Todo Write"]),
      toolMessage("m3", "2026-09-03T10:43:30.000Z", ["Read"]),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("m1");
    expect(rows[0]?.createdAt).toBe("2026-09-03T10:43:30.000Z");
    expect(rows[0]?.settleAnchorCreatedAt).toBe("2026-09-03T10:43:01.000Z");
    expect(rows[0]?.latestSourceMessageId).toBe("m3");
    expect(rows[0]?.parts.map((part) => part.type)).toEqual(["tool-group"]);
    const group = rows[0]?.parts[0];
    expect(group?.type).toBe("tool-group");
    if (group?.type === "tool-group") {
      expect(group.parts).toHaveLength(4);
    }
  });

  test("does not merge across a text message", () => {
    const rows = normalizeNativeMessages([
      toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Read"]),
      {
        id: "text",
        role: "assistant",
        content: "Plan is set",
        createdAt: "2026-09-03T10:43:40.000Z",
        parts: [{ type: "text", content: "Plan is set" }],
      },
      toolMessage("m2", "2026-09-03T10:43:50.000Z", ["Grep"]),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["m1", "text", "m2"]);
  });

  test("merges tool messages regardless of how far apart they are", () => {
    const rows = normalizeNativeMessages([
      toolMessage("m1", "2026-09-03T10:43:50.000Z", ["Grep"]),
      toolMessage("m2", "2026-09-03T10:44:05.000Z", ["Read"]),
      toolMessage("m3", "2026-09-03T10:52:00.000Z", ["Bash"]),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["m1"]);
    expect(rows[0]?.createdAt).toBe("2026-09-03T10:52:00.000Z");
    expect(rows[0]?.latestSourceMessageId).toBe("m3");
    const group = rows[0]?.parts[0];
    expect(group?.type).toBe("tool-group");
    if (group?.type === "tool-group") {
      expect(group.parts).toHaveLength(3);
    }
  });

  test("does not merge when models differ", () => {
    const rows = coalesceAdjacentToolMessages([
      toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Read"], { modelId: "a/1" }),
      toolMessage("m2", "2026-09-03T10:43:20.000Z", ["Read"], { modelId: "a/2" }),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["m1", "m2"]);
  });

  test("does not merge when turn ids differ", () => {
    const rows = coalesceAdjacentToolMessages([
      toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Read"], { turnId: "turn-1" }),
      toolMessage("m2", "2026-09-03T10:43:20.000Z", ["Read"], { turnId: "turn-2" }),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["m1", "m2"]);
  });

  test("does not merge plan-review rows", () => {
    const rows = coalesceAdjacentToolMessages([
      toolMessage("plan", "2026-09-03T10:43:01.000Z", ["Read"], { planReview: true }),
      toolMessage("tool", "2026-09-03T10:43:20.000Z", ["Read"]),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["plan", "tool"]);
    expect(rows[0]?.planReview).toBe(true);
  });

  test("merges the step rows of one plan-mode turn and keeps the flag", () => {
    const rows = coalesceAdjacentToolMessages([
      toolMessage("step-1", "2026-09-03T10:43:01.000Z", ["Read"], {
        planReview: true,
        turnId: "turn-1",
      }),
      toolMessage("step-2", "2026-09-03T10:43:20.000Z", ["Grep"], {
        planReview: true,
        turnId: "turn-1",
      }),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["step-1"]);
    expect(rows[0]?.planReview).toBe(true);
    expect(rows[0]?.latestSourceMessageId).toBe("step-2");
  });

  test("does not merge an unflagged tool row into a plan-review row", () => {
    const rows = coalesceAdjacentToolMessages([
      toolMessage("tool", "2026-09-03T10:43:01.000Z", ["Read"]),
      toolMessage("plan", "2026-09-03T10:43:20.000Z", ["Read"], { planReview: true }),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["tool", "plan"]);
    expect(rows[1]?.planReview).toBe(true);
  });

  test("flattens and regroups adjacent agent activity", () => {
    const rows = coalesceAdjacentToolMessages([
      {
        ...toolMessage("m1", "2026-09-03T10:43:01.000Z"),
        parts: [
          {
            type: "agent-group",
            content: "",
            parts: [
              {
                type: "subagent",
                content: "Research",
                subagentId: "agent-1",
                toolState: "success",
              },
            ],
          },
        ],
      },
      {
        ...toolMessage("m2", "2026-09-03T10:43:20.000Z"),
        parts: [
          {
            type: "task-group",
            content: "Agent",
            task: {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolUseId: "task-2",
              toolState: "success",
            },
            childTools: [],
          },
        ],
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.parts.map((part) => part.type)).toEqual(["agent-group"]);
    const group = rows[0]?.parts[0];
    expect(group?.type).toBe("agent-group");
    if (group?.type === "agent-group") {
      expect(group.parts.map((part) => part.type)).toEqual(["subagent", "task-group"]);
    }
  });

  test("coalesces adjacent Claude tool messages", () => {
    const rows = normalizeClaudeMessagesForDisplay([
      {
        id: "claude-1",
        role: "assistant",
        content: "",
        createdAt: "2026-09-03T10:43:01.000Z",
        parts: [{ type: "tool-invocation", content: "Read", toolName: "Read" }],
      },
      {
        id: "claude-2",
        role: "assistant",
        content: "",
        createdAt: "2026-09-03T10:43:20.000Z",
        parts: [{ type: "tool-invocation", content: "Grep", toolName: "Grep" }],
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "claude-1",
      latestSourceMessageId: "claude-2",
      settleAnchorCreatedAt: "2026-09-03T10:43:01.000Z",
      createdAt: "2026-09-03T10:43:20.000Z",
    });
    expect(rows[0]?.parts.map((part) => part.type)).toEqual(["tool-group"]);
  });

  test("preserves merged row identity for an unchanged source prefix", () => {
    const messages = [
      toolMessage("m1", "2026-09-03T10:43:01.000Z"),
      toolMessage("m2", "2026-09-03T10:43:20.000Z"),
      toolMessage("m3", "2026-09-03T10:43:30.000Z"),
    ];

    const first = normalizeNativeMessages(messages);
    const second = normalizeNativeMessages(messages);

    expect(first[0]).toBe(second[0]!);
  });

  test("drops invisible assistant messages without breaking a tool run", () => {
    const rows = normalizeNativeMessages([
      toolMessage("m1", "2026-09-03T10:43:01.000Z", ["Read"]),
      {
        id: "empty",
        role: "assistant",
        content: "",
        createdAt: "2026-09-03T10:43:10.000Z",
        parts: [],
      },
      toolMessage("m2", "2026-09-03T10:43:20.000Z", ["Read"]),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("m1");
  });
});

describe("tasks an agent launched", () => {
  const agentCard: NativeMessage = {
    id: "assistant-agent",
    role: "assistant",
    content: "",
    createdAt: "2026-08-16T10:00:00.000Z",
    parts: [
      {
        type: "task-group",
        content: "Agent",
        childTools: [],
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolUseId: "toolu-agent",
          backgroundTask: { id: "agent-1", status: "running" },
        },
      },
    ],
  };
  const agent = { id: "agent-1", status: "running", toolUseId: "toolu-agent" } as const;
  const shell = {
    id: "shell-1",
    status: "running",
    description: "Run the suite",
    parentTaskId: "agent-1",
    kind: "shell",
    command: "bun test",
    startedAt: "2026-08-16T10:01:00.000Z",
  } as const;

  test("leaves a child of an agent with a card to that card", () => {
    expect(rowlessBackgroundTaskMessages([agent, shell], [agentCard])).toHaveLength(0);
    const children = childBackgroundTasksByParent([agent, shell]);
    expect(children.get("agent-1")).toEqual([
      {
        id: "shell-1",
        status: "running",
        description: "Run the suite",
        startedAt: "2026-08-16T10:01:00.000Z",
        parentTaskId: "agent-1",
        kind: "shell",
        command: "bun test",
      },
    ]);
  });

  test("does not repeat a child that already has its own transcript card", () => {
    const childCard = rowlessBackgroundTaskMessages(
      [{ ...shell, parentTaskId: undefined }],
      [],
    )[0]!;
    const tasks = [agent, shell];
    const messages = [agentCard, childCard];
    expect(rowlessBackgroundTaskMessages(tasks, messages)).toHaveLength(0);
    expect(childBackgroundTasksByParent(tasks, messages).size).toBe(0);
  });

  test("a replacement that clears ambient and parent restores the child's row", () => {
    const parent = { ...agent, status: "completed", settledAt: agentCard.createdAt } as const;
    expect(
      rowlessBackgroundTaskMessages([parent, { ...shell, ambient: true }], [agentCard]),
    ).toHaveLength(0);
    const [row] = rowlessBackgroundTaskMessages(
      [parent, { ...shell, ambient: false, parentTaskId: undefined }],
      [agentCard],
    );
    expect(row?.id).toBe("background-task:shell-1");
    expect(childBackgroundTasksByParent([parent, { ...shell, parentTaskId: undefined }]).size).toBe(
      0,
    );
  });

  test("gives a child its own row when its parent has no card", () => {
    // The parent is not in the snapshot at all, so nothing else can show it.
    expect(rowlessBackgroundTaskMessages([shell], [agentCard])).toHaveLength(1);
    expect(childBackgroundTasksByParent([shell]).size).toBe(0);
  });

  test("nests through a parent that is itself a rowless card", () => {
    const orphanAgent = { id: "agent-2", status: "running", kind: "agent" } as const;
    const child = { ...shell, id: "shell-2", parentTaskId: "agent-2" };
    const grandchild = { ...shell, id: "shell-3", parentTaskId: "shell-2" };
    const rows = rowlessBackgroundTaskMessages([orphanAgent, child, grandchild], [agentCard]);
    expect(rows.map((row) => row.id)).toEqual(["background-task:agent-2"]);
    const children = childBackgroundTasksByParent([orphanAgent, child, grandchild]);
    expect(children.get("agent-2")?.map((task) => task.id)).toEqual(["shell-2"]);
    expect(children.get("shell-2")?.map((task) => task.id)).toEqual(["shell-3"]);
  });

  test("gives ambient housekeeping no row and no slot", () => {
    const ambient = { id: "watch", status: "running", ambient: true } as const;
    const ambientChild = { ...shell, id: "shell-4", ambient: true };
    expect(rowlessBackgroundTaskMessages([ambient, agent, ambientChild], [agentCard])).toHaveLength(
      0,
    );
    expect(childBackgroundTasksByParent([agent, ambientChild]).size).toBe(0);
  });

  test("treats a parent cycle as no parent rather than nesting cards in each other", () => {
    const first = { id: "a", status: "running", parentTaskId: "b" } as const;
    const second = { id: "b", status: "running", parentTaskId: "a" } as const;
    const selfParent = { id: "c", status: "running", parentTaskId: "c" } as const;
    expect(rowlessBackgroundTaskMessages([first, second, selfParent], [])).toHaveLength(3);
    expect(childBackgroundTasksByParent([first, second, selfParent]).size).toBe(0);
  });

  test("carries new snapshot details onto the launch row and re-decorates when they change", () => {
    const launch: NativeMessage = {
      ...agentCard,
      parts: [
        {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolUseId: "toolu-agent",
          toolState: "success",
        },
      ],
    };
    const [first] = applyClaudeBackgroundTaskStates([launch], {
      "agent-1": { ...agent, progressSummary: "Reading docs", lastToolName: "Read" },
    });
    expect(first?.parts[0]?.backgroundTask).toMatchObject({
      progressSummary: "Reading docs",
      lastToolName: "Read",
    });
    const [second] = applyClaudeBackgroundTaskStates([first!], {
      "agent-1": { ...agent, progressSummary: "Writing the report", lastToolName: "Write" },
    });
    expect(second).not.toBe(first);
    expect(second?.parts[0]?.backgroundTask?.progressSummary).toBe("Writing the report");
  });
});
