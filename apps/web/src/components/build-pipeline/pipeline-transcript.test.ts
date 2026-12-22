import { describe, expect, test } from "bun:test";
import type { NativeMessage, NativeMessagePart } from "@/lib/chat/native-message-types";
import type { PipelineInteractionTranscriptEntry } from "@orkestrator/protocol/build-pipeline";
import type { CoalescedRowAliases } from "@/lib/chat/native-message-adapters";
import { toPipelineTranscript, toPipelineTranscriptRows } from "./pipeline-transcript";

const FALLBACK = "2026-07-29T00:00:00.000Z";

function flattenedParts(messages: NativeMessage[]): NativeMessagePart[] {
  return messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      part.type === "tool-group" || part.type === "agent-group" ? part.parts : [part],
    ),
  );
}

describe("toPipelineTranscript", () => {
  test("keeps a summarized progress note out of the tool group, marked as summarized", () => {
    const [note, tools] = toPipelineTranscript(
      [
        {
          id: "claude-assistant",
          role: "assistant",
          content: "The limit is 2,000 records.",
          parts: [
            { type: "text", content: "The limit is 2,000 records.", summarized: true },
            {
              type: "tool-invocation",
              content: "Bash",
              toolName: "Bash",
              toolUseId: "call-1",
              toolState: "success",
            },
          ],
        },
      ],
      "claude",
      FALLBACK,
    ).flatMap((message) => message.parts);
    expect(note).toMatchObject({ type: "text", summarized: true });
    expect(tools).toMatchObject({ type: "tool-group" });
  });

  test("hides the initial pipeline handoff and starts with the agent output", () => {
    const handoff = `<orkestrator-handoff format="json-v2">
review context that remains available to the agent
</orkestrator-handoff>

Address every review issue.`;

    for (const [agent, firstMessage] of [
      [
        "codex",
        {
          id: "codex-user",
          role: "user",
          content: handoff,
          parts: [{ type: "text", content: handoff }],
        },
      ],
      [
        "claude",
        {
          id: "claude-user",
          role: "user",
          content: handoff,
          parts: [{ type: "text", content: handoff }],
        },
      ],
      [
        // OpenCode entries arrive already normalized to the flat shape.
        "opencode",
        {
          id: "opencode-user",
          role: "user",
          content: handoff,
          parts: [{ type: "text", content: handoff, sourcePartId: "part-1" }],
          createdAt: "2027-01-15T08:00:00.000Z",
        },
      ],
    ] as const) {
      const transcript = toPipelineTranscript(
        [
          null,
          firstMessage,
          {
            id: `${agent}-assistant`,
            role: "assistant",
            content: "Starting with the useful output",
            parts: [{ type: "text", content: "Starting with the useful output" }],
          },
        ],
        agent,
        FALLBACK,
      );

      expect(transcript.map((message) => message.content)).toEqual([
        "Starting with the useful output",
      ]);
    }
  });

  test("does not hide later or non-user handoff-shaped messages", () => {
    const handoff = `<orkestrator-handoff format="json-v2">
quoted context
</orkestrator-handoff>`;
    const transcript = toPipelineTranscript(
      [
        { id: "first", role: "user", content: "ordinary prompt" },
        { id: "later", role: "user", content: handoff },
        { id: "assistant", role: "assistant", content: handoff },
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual(["first", "later", "assistant"]);
  });

  test("renders bridge messages as native messages with their parts intact", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "Ran the tests",
          createdAt: "2026-07-29T00:01:00.000Z",
          modelId: "gpt-5-codex",
          parts: [
            { type: "text", content: "Ran the tests" },
            {
              type: "tool-invocation",
              content: "shell",
              toolName: "shell",
              toolArgs: { command: "bun test" },
              toolState: "success",
              toolOutput: "33 pass",
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(
      transcript.map((message) => ({
        id: message.id,
        partTypes: message.parts.map((part) => part.type),
      })),
    ).toEqual([
      { id: "message-1", partTypes: ["text"] },
      { id: "message-1:text-block:1", partTypes: ["tool-group"] },
    ]);
    expect(transcript[0]).toMatchObject({
      role: "assistant",
      createdAt: "2026-07-29T00:01:00.000Z",
      modelId: "gpt-5-codex",
    });
    expect(flattenedParts(transcript)[1]).toMatchObject({
      toolName: "shell",
      toolArgs: { command: "bun test" },
      toolOutput: "33 pass",
    });
  });

  test("keeps Claude Agent model attribution on the normalized task", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "claude-agent",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolUseId: "toolu_agent",
              toolArgs: { prompt: "Survey", model: "sonnet" },
              toolState: "success",
              subagentModelId: "claude-sonnet-4-6",
              subagentReasoningEffort: "high",
            },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );
    const task = flattenedParts(transcript).find((part) => part.type === "task-group");
    expect(task).toMatchObject({
      task: {
        type: "tool-invocation",
        toolUseId: "toolu_agent",
        subagentModelId: "claude-sonnet-4-6",
        subagentReasoningEffort: "high",
      },
    });
  });

  test("keeps a backend-placed artifact part beside its publish call for every harness", () => {
    const artifact = {
      schemaVersion: 1,
      artifactId: "art_stage0001",
      revision: 1,
      publicationId: "pub_stage0001",
      kind: "chart",
      title: "Coverage",
      summary: "Coverage by package",
      provenance: { backendId: "backend-1", origin: "agent" },
    };
    for (const agent of ["claude", "codex", "cursor", "pi"] as const) {
      const rows = toPipelineTranscript(
        [
          {
            id: `${agent}-1`,
            role: "assistant",
            content: "",
            parts: [
              {
                type: "tool-invocation",
                content: "publish_artifact",
                toolName: "mcp__orkestrator-artifacts__publish_artifact",
                toolUseId: "toolu_1",
                toolState: "success",
                toolArgs: { artifactId: "art_stage0001", expectedRevision: 1 },
              },
              {
                type: "artifact",
                content: "[Artifact: Coverage]",
                artifact,
                publishedAt: FALLBACK,
                conversationSequence: 1,
                sourcePartId: "artifact:pub_stage0001",
              },
            ],
          },
        ],
        agent,
        FALLBACK,
      );
      // The display adapters close the tool group before a text-section part,
      // so the card is the row right after its call, as in a native tab.
      expect(flattenedParts(rows).map((part) => part.type)).toEqual([
        "tool-invocation",
        "artifact",
      ]);
    }
  });

  test("groups Claude child tools under the Task that spawned them", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          timestamp: "2026-07-29T00:01:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              toolName: "Task",
              toolUseId: "task-1",
              toolArgs: { description: "Audit the diff" },
            },
            {
              type: "tool-invocation",
              toolName: "Bash",
              parentTaskUseId: "task-1",
              toolArgs: { command: "git diff" },
            },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );

    expect(transcript).toHaveLength(1);
    const [part] = transcript[0]!.parts;
    expect(part?.type).toBe("task-group");
    expect(part?.type === "task-group" && part.childTools).toHaveLength(1);
    // Claude records the message time as `timestamp`; the native model reads
    // `createdAt`, and a missing one would render as an invalid date.
    expect(transcript[0]!.createdAt).toBe("2026-07-29T00:01:00.000Z");
  });

  test("drops an empty Claude thinking block without crashing the transcript", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            { type: "thinking", content: "" },
            { type: "tool-invocation", content: "", toolName: "Read" },
            { type: "text", content: "Reviewing the implementation" },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );

    expect(flattenedParts(transcript).map((part) => part.type)).toEqual([
      "tool-invocation",
      "text",
    ]);
    expect(flattenedParts(transcript).some((part) => part.type === "thinking")).toBe(false);
  });

  test("preserves empty Claude text content while normalizing adjacent text", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            { type: "text", content: "" },
            { type: "text", content: "Review complete" },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );

    expect(
      flattenedParts(transcript).map((part) => ({
        type: part.type,
        content: part.content,
      })),
    ).toEqual([
      { type: "text", content: "" },
      { type: "text", content: "Review complete" },
    ]);
  });

  test("drops entries and parts it cannot understand instead of rendering them", () => {
    const transcript = toPipelineTranscript(
      [
        null,
        42,
        "text",
        {},
        { role: "assistant", content: "   ", parts: [] },
        {
          id: "message-1",
          role: "assistant",
          content: "kept",
          parts: [
            { type: "mystery-part", content: "ignored" },
            null,
            { content: "typeless" },
            { type: "text", content: "kept" },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    // The empty record is a whole entry with no field of a display row, so a
    // notice stands in for it; everything else leaves no trace.
    expect(transcript).toHaveLength(2);
    expect(transcript[0]).toMatchObject({ id: "transcript-skew:unrecognized:3", role: "system" });
    expect(transcript[1]!.parts).toHaveLength(1);
    expect(transcript[1]!.parts[0]).toMatchObject({ type: "text", content: "kept" });
  });

  test("replaces collection fields the renderer iterates when they are malformed", () => {
    // A persisted snapshot from an older build can carry any shape at all, and
    // the renderer maps over these without checking.
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "subagent",
              content: "reviewer",
              subagentActions: "not-an-array",
            },
            {
              type: "tool-invocation",
              toolName: "TaskCreate",
              taskSnapshot: { items: "not-an-array" },
            },
            {
              type: "tool-invocation",
              toolName: "Read",
              toolArgs: "not-a-record",
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const parts = flattenedParts(transcript);
    expect(parts[0]).toMatchObject({ type: "subagent", subagentActions: [] });
    expect(parts[1]!.taskSnapshot).toBeUndefined();
    expect(parts[2]!.toolArgs).toBeUndefined();
  });

  test("drops empty groups and unanchored task groups", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "kept",
          parts: [
            { type: "tool-group", content: "", parts: [] },
            { type: "agent-group", content: "", parts: [{ type: "text", content: "x" }] },
            { type: "task-group", content: "", task: { type: "text", content: "x" } },
            { type: "text", content: "kept" },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript[0]!.parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("falls back to the stage start time when a message carries none", () => {
    const transcript = toPipelineTranscript(
      [{ id: "message-1", role: "assistant", content: "no timestamp" }],
      "codex",
      FALLBACK,
    );

    expect(transcript[0]!.createdAt).toBe(FALLBACK);
  });

  test("keeps the grouped part types it is handed", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-group",
              content: "",
              parts: [
                { type: "tool-invocation", toolName: "Read", content: "Read" },
                { type: "tool-invocation", toolName: "Grep", content: "Grep" },
              ],
            },
            {
              type: "agent-group",
              content: "",
              parts: [
                { type: "subagent", content: "reviewer", subagentName: "reviewer" },
                {
                  type: "task-group",
                  content: "",
                  task: { type: "tool-invocation", toolName: "Task", content: "Task" },
                  childTools: [{ type: "tool-invocation", toolName: "Bash", content: "Bash" }],
                },
              ],
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const [group, agents] = transcript[0]!.parts;
    expect(group?.type === "tool-group" && group.parts.map((p) => p.toolName)).toEqual([
      "Read",
      "Grep",
    ]);
    expect(agents?.type === "agent-group" && agents.parts.map((p) => p.type)).toEqual([
      "subagent",
      "task-group",
    ]);
  });

  test("preserves the neutral ended state from a stored transcript", () => {
    const rows = toPipelineTranscriptRows(
      [
        {
          id: "ended-agent",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "subagent",
              content: "reviewer",
              subagentId: "orphan",
              agentState: "ended",
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );
    expect(rows[0]?.parts[0]?.agentState).toBe("ended");
  });

  test("rebuilds a subagent's own actions rather than trusting them", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "subagent",
              content: "reviewer",
              subagentId: "agent-1",
              subagentName: "reviewer",
              subagentRole: "reviewer",
              subagentPrompt: "Audit the diff",
              subagentActionCount: 2,
              subagentModelId: "gpt-5.6-sol",
              subagentReasoningEffort: "high",
              agentState: "finished",
              subagentActions: [
                { type: "tool-invocation", toolName: "Read", content: "Read", toolDurationMs: 42 },
                { type: "mystery", content: "dropped" },
              ],
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const [part] = transcript[0]!.parts;
    expect(part).toMatchObject({
      type: "subagent",
      subagentId: "agent-1",
      subagentName: "reviewer",
      subagentRole: "reviewer",
      subagentPrompt: "Audit the diff",
      subagentActionCount: 2,
      subagentModelId: "gpt-5.6-sol",
      subagentReasoningEffort: "high",
      agentState: "finished",
    });
    // The unreadable action is dropped; the readable one survives.
    expect(part?.type === "subagent" && part.subagentActions?.map((a) => a.type)).toEqual([
      "tool-invocation",
    ]);
    expect(part?.type === "subagent" && part.subagentActions?.[0]?.toolDurationMs).toBe(42);
  });

  test("keeps the roles the renderer styles differently", () => {
    const transcript = toPipelineTranscript(
      [
        { id: "a", role: "user", content: "build it" },
        { id: "b", role: "system", content: "context compacted" },
        { id: "c", role: "narrator", content: "who?" },
      ],
      "codex",
      FALLBACK,
    );

    // An unknown role becomes an assistant row rather than being dropped: the
    // text is real even when the label is not.
    expect(transcript.map((message) => message.role)).toEqual(["user", "system", "assistant"]);
  });

  test("gives a message with no id a stable, position-derived one", () => {
    const entries = [
      { role: "assistant", content: "first" },
      { role: "assistant", content: "second" },
    ];

    // `computeItemKey` keys Virtuoso on this, and the adapter re-runs on every
    // backend push, so a value that changed per call would remount the row.
    const first = toPipelineTranscript(entries, "codex", FALLBACK);
    const second = toPipelineTranscript(entries, "codex", FALLBACK);
    expect(first.map((message) => message.id)).toEqual([
      "pipeline-message-0",
      "pipeline-message-1",
    ]);
    expect(second.map((message) => message.id)).toEqual(first.map((message) => message.id));
  });

  test("carries the scalar tool metadata the renderer reads", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          turnId: "turn-7",
          parts: [
            {
              type: "tool-invocation",
              content: "Edit",
              toolName: "Edit",
              toolState: "success",
              toolUseId: "use-1",
              toolUseCount: 3,
              tokenCount: 1024,
              tokenCountText: "1.0k tokens",
              agentUsageDisplay: "token-only",
              isMcpTool: true,
              mcpServerName: "orkestrator",
              _messageUuid: "uuid-1",
              backgroundTask: { id: "bg-1", description: "dev server", status: "running" },
              toolDiff: { filePath: "src/a.ts", diff: "@@", additions: 2, deletions: 1 },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript[0]).toMatchObject({ turnId: "turn-7" });
    expect(flattenedParts(transcript)[0]).toMatchObject({
      toolUseId: "use-1",
      toolUseCount: 3,
      tokenCount: 1024,
      tokenCountText: "1.0k tokens",
      agentUsageDisplay: "token-only",
      isMcpTool: true,
      mcpServerName: "orkestrator",
      // Claude records a part's identity as `_messageUuid`.
      sourcePartId: "uuid-1",
      backgroundTask: { id: "bg-1", description: "dev server", status: "running" },
      toolDiff: { filePath: "src/a.ts", diff: "@@", additions: 2, deletions: 1 },
    });
  });

  test("drops enum and numeric fields it does not recognise", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              content: "Edit",
              toolName: "Edit",
              toolState: "exploded",
              agentState: "confused",
              toolUseCount: Number.NaN,
              tokenCount: Number.POSITIVE_INFINITY,
              isMcpTool: "yes",
              backgroundTask: { description: "no id" },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const [part] = flattenedParts(transcript);
    expect(part!.toolState).toBeUndefined();
    expect(part!.agentState).toBeUndefined();
    expect(part!.toolUseCount).toBeUndefined();
    expect(part!.tokenCount).toBeUndefined();
    expect(part!.isMcpTool).toBeUndefined();
    // A background task with no id cannot be joined to anything.
    expect(part!.backgroundTask).toBeUndefined();
  });

  test("rebuilds a diff field by field and drops one with nothing usable", () => {
    // `EditToolPart` calls `.split()` on filePath, diff, before and after.
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "Edit",
              content: "Edit",
              toolDiff: { filePath: 42, diff: 7, before: 1, additions: "many" },
            },
            {
              type: "tool-invocation",
              toolName: "Edit",
              content: "Edit",
              toolDiff: { filePath: "src/a.ts", before: 1 },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const parts = flattenedParts(transcript);
    expect(parts[0]!.toolDiff).toBeUndefined();
    expect(parts[1]!.toolDiff).toMatchObject({ filePath: "src/a.ts" });
    expect(parts[1]!.toolDiff?.before).toBeUndefined();
  });

  test("rebuilds a task snapshot and drops one with an unreadable item", () => {
    // `TodoToolPart` dereferences id, subject and status on every element.
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "TaskList",
              content: "TaskList",
              taskSnapshot: {
                items: [
                  { id: "t1", subject: "Write the adapter", status: "completed" },
                  { id: "t2", subject: "", status: "pending" },
                ],
                changedTaskId: "t2",
                complete: true,
                truncated: 3,
              },
            },
            {
              type: "tool-invocation",
              toolName: "TaskUpdate",
              content: "TaskUpdate",
              taskSnapshot: { items: [null], complete: true },
            },
            {
              type: "tool-invocation",
              toolName: "TaskGet",
              content: "TaskGet",
              taskSnapshot: {
                items: [{ id: 1, subject: {}, status: "nope" }],
                complete: true,
              },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const parts = flattenedParts(transcript);
    expect(parts[0]!.taskSnapshot).toEqual({
      items: [
        { id: "t1", subject: "Write the adapter", status: "completed" },
        { id: "t2", subject: "", status: "pending" },
      ],
      changedTaskId: "t2",
      complete: true,
      truncated: 3,
    });
    // One unreadable item drops the whole list rather than shortening it.
    expect(parts[1]!.taskSnapshot).toBeUndefined();
    expect(parts[2]!.taskSnapshot).toBeUndefined();
  });

  test("refuses to call a snapshot complete unless it said so", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "TaskList",
              content: "TaskList",
              taskSnapshot: { items: [{ id: "t1", subject: "x", status: "pending" }] },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(flattenedParts(transcript)[0]!.taskSnapshot?.complete).toBe(false);
  });

  test("splits a Claude turn at every text and tool boundary", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "",
          timestamp: "2026-07-29T00:00:00.000Z",
          parts: [
            {
              type: "text",
              content: "starting",
              timestamp: "2026-07-29T00:00:00.000Z",
              _messageUuid: "uuid-a",
            },
            {
              type: "tool-invocation",
              toolName: "Bash",
              content: "Bash",
              toolArgs: { command: "bun test" },
              timestamp: "2026-07-29T00:01:00.000Z",
            },
            {
              type: "text",
              content: "done",
              timestamp: "2026-07-29T00:30:00.000Z",
            },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );

    // The Claude adapter reads `timestamp`/`_messageUuid`, not the native
    // `createdAt`/`sourcePartId` this module validates into. Without the names
    // being put back, every section would inherit the prompt time.
    expect(
      transcript.map((message) => ({
        id: message.id,
        createdAt: message.createdAt,
      })),
    ).toEqual([
      { id: "m1", createdAt: "2026-07-29T00:00:00.000Z" },
      { id: "m1:text-block:1", createdAt: "2026-07-29T00:01:00.000Z" },
      { id: "m1:text-block:2", createdAt: "2026-07-29T00:30:00.000Z" },
    ]);
    expect(transcript[0]!.parts[0]).toMatchObject({ sourcePartId: "uuid-a" });
  });

  test("drops a Claude message left with nothing to render", () => {
    const transcript = toPipelineTranscript(
      [
        { id: "m1", role: "assistant", content: "", parts: [{ type: "tool-group", parts: [] }] },
        { id: "m2", role: "assistant", content: "kept" },
      ],
      "claude",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual(["m2"]);
  });

  test("splits a bridge turn into timestamped sections and groups its tool activity", () => {
    // The generic branch shares the chat adapter, so one provider turn becomes
    // one row per text/activity section, each stamped from its own backend
    // parts rather than from the prompt that started the turn.
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "PlanningDone",
          createdAt: "2026-07-29T00:00:00.000Z",
          parts: [
            { type: "text", content: "Planning", createdAt: "2026-07-29T00:00:05.000Z" },
            {
              type: "tool-invocation",
              content: "Read",
              toolName: "Read",
              createdAt: "2026-07-29T00:00:20.000Z",
            },
            {
              type: "tool-invocation",
              content: "Grep",
              toolName: "Grep",
              createdAt: "2026-07-29T00:00:30.000Z",
            },
            { type: "text", content: "Done", createdAt: "2026-07-29T00:00:45.000Z" },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(
      transcript.map((message) => ({
        id: message.id,
        content: message.content,
        createdAt: message.createdAt,
        partTypes: message.parts.map((part) => part.type),
      })),
    ).toEqual([
      {
        id: "m1",
        content: "Planning",
        createdAt: "2026-07-29T00:00:05.000Z",
        partTypes: ["text"],
      },
      {
        id: "m1:text-block:1",
        content: "",
        createdAt: "2026-07-29T00:00:30.000Z",
        partTypes: ["tool-group"],
      },
      {
        id: "m1:text-block:2",
        content: "Done",
        createdAt: "2026-07-29T00:00:45.000Z",
        partTypes: ["text"],
      },
    ]);
    expect(flattenedParts(transcript).map((part) => part.content)).toEqual([
      "Planning",
      "Read",
      "Grep",
      "Done",
    ]);
  });

  test("keeps a section that splitting leaves without renderable content out of the transcript", () => {
    // Splitting can isolate a part the renderer draws nothing for. The filter
    // runs after the split so an empty section never reaches the list.
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "",
          parts: [
            { type: "text", content: "narration" },
            { type: "tool-result", content: "" },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual(["m1"]);
    expect(transcript[0]!.parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("keeps image, compaction and retry rows with their own validated fields", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "image",
              content: "screenshot.png",
              fileUrl: "data:image/png;base64,AAAA",
              imageSource: "attachment",
              filename: "screenshot.png",
            },
            { type: "image", content: "unknown source", imageSource: "telepathy" },
            { type: "compaction", content: "", compactedTokensBefore: 12_000 },
            { type: "retry", content: "rate limited", toolState: "success", retryAttempt: "2" },
          ],
        },
      ],
      "opencode",
      FALLBACK,
    );

    expect(flattenedParts(transcript)).toEqual([
      expect.objectContaining({
        type: "image",
        content: "screenshot.png",
        fileUrl: "data:image/png;base64,AAAA",
        imageSource: "attachment",
        filename: "screenshot.png",
      }),
      expect.not.objectContaining({ imageSource: expect.anything() }),
      expect.objectContaining({ type: "compaction", compactedTokensBefore: 12_000 }),
      expect.not.objectContaining({ retryAttempt: expect.anything() }),
    ]);
  });

  test("treats a non-record info as a flat message", () => {
    const transcript = toPipelineTranscript(
      [{ id: "m1", info: "not-a-record", role: "assistant", content: "kept" }],
      "codex",
      FALLBACK,
    );

    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({ id: "m1", content: "kept" });
  });

  test("returns nothing for a stage with no messages at all", () => {
    expect(toPipelineTranscript(undefined, "codex", FALLBACK)).toEqual([]);
    expect(toPipelineTranscript([], "claude", FALLBACK)).toEqual([]);
  });

  test("keeps a background task's status only when the renderer knows it", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "Bash",
              content: "Bash",
              backgroundTask: { id: "bg-1", description: "dev server", status: "killed" },
            },
            {
              type: "tool-invocation",
              toolName: "Bash",
              content: "Bash",
              // `NativeBackgroundTaskStatus` has no such member. Casting it
              // through would put a value in the part that its own type says
              // cannot exist, for the next exhaustive consumer to trip over.
              backgroundTask: { id: "bg-2", status: "cancelled" },
            },
            {
              type: "tool-invocation",
              toolName: "Bash",
              content: "Bash",
              backgroundTask: { id: "bg-3", status: 7 },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    // A shell row carrying a resolved task is a background-task card, so the
    // sanitized task rides on the group's launch row rather than on a flat one.
    const tasks = flattenedParts(transcript).map((part) =>
      part.type === "task-group" ? part.task.backgroundTask : part.backgroundTask,
    );
    expect(tasks[0]).toEqual({ id: "bg-1", description: "dev server", status: "killed" });
    // The task itself survives; only the unreadable status is dropped.
    expect(tasks[1]).toEqual({ id: "bg-2", description: undefined });
    expect(tasks[2]).toEqual({ id: "bg-3", description: undefined });
  });

  test("accepts every task status spelling the protocol's own registry accepts", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "TaskList",
              content: "TaskList",
              taskSnapshot: {
                items: [
                  { id: "t1", subject: "a", status: "in progress" },
                  { id: "t2", subject: "b", status: "In-Progress" },
                  { id: "t3", subject: "c", status: "completed" },
                ],
                complete: true,
              },
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    // The vocabulary is the protocol's, not a copy kept here: a snapshot the
    // registry would have accepted must not be dropped on its way to the tab.
    expect(flattenedParts(transcript)[0]!.taskSnapshot?.items.map((item) => item.status)).toEqual([
      "in_progress",
      "in_progress",
      "completed",
    ]);
  });

  test("carries the part fields the renderer needs to place a row", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolName: "Bash",
              content: "Bash",
              toolTitle: "Run the suite",
              parentTaskUseId: "task-1",
              sourceMessageId: "source-1",
            },
            {
              type: "file",
              content: "/workspace/shot.png",
              fileUrl: "/workspace/shot.png",
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const parts = flattenedParts(transcript);
    // `parentTaskUseId` is what groups a tool under the Task that spawned it,
    // and `fileUrl` is what makes an image an image rather than a path.
    expect(parts[0]).toMatchObject({
      toolTitle: "Run the suite",
      parentTaskUseId: "task-1",
      sourceMessageId: "source-1",
    });
    expect(parts[1]).toMatchObject({
      type: "file",
      fileUrl: "/workspace/shot.png",
    });
  });

  test("keeps the model badge on a Claude message", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "done",
          modelId: "claude-opus-5",
        },
      ],
      "claude",
      FALLBACK,
    );

    expect(transcript[0]).toMatchObject({ id: "m1", modelId: "claude-opus-5" });
  });

  test("keeps a task group whose child tools are unreadable", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "message-1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "task-group",
              content: "",
              task: { type: "tool-invocation", toolName: "Task", content: "Task" },
              childTools: "not-an-array",
            },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );

    const [part] = transcript[0]!.parts;
    // The Task itself is still worth showing; only its children are lost, and
    // the renderer maps over `childTools`, so it must be an array either way.
    expect(part?.type).toBe("task-group");
    expect(part?.type === "task-group" && part.childTools).toEqual([]);
  });

  test("drops the Claude part types its adapter has no renderer for", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-group",
              content: "",
              parts: [{ type: "tool-invocation", toolName: "Read", content: "Read" }],
            },
            { type: "subagent", content: "reviewer", subagentName: "reviewer" },
            { type: "text", content: "kept" },
          ],
        },
      ],
      "claude",
      FALLBACK,
    );

    // Claude parts are grouped by its own adapter from flat tool calls, so a
    // pre-grouped part is a shape it cannot read. Dropping it here matches what
    // `normalizeClaudePart` does with it, rather than relying on that.
    expect(transcript[0]!.parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("renders a muted, bounded auto-decline history entry without an answer", () => {
    const transcript = toPipelineTranscript(
      [{ id: "provider-message", role: "assistant", content: "Continuing safely" }],
      "codex",
      FALLBACK,
      [
        {
          id: "interaction-1",
          provider: "codex",
          kind: "question",
          phase: "build",
          requestedAt: 1,
          resolvedAt: 2,
          outcome: "auto-declined-headless",
          title: "Choose an implementation",
          body: "A decision was requested.",
          questions: [
            {
              prompt: "Which approach?",
              options: ["Conservative", "Expansive"],
            },
          ],
        },
      ],
    );

    const history = transcript.find(
      (message) => message.id === "pipeline-interaction:interaction-1",
    )!;
    expect(history.id).toBe("pipeline-interaction:interaction-1");
    expect(history.role).toBe("system");
    expect(history.content).toContain("codex question during build");
    expect(history.content).toContain("Outcome: auto-declined-headless");
    expect(history.content).toContain("No answer was fabricated");
    expect(history.content).toContain("Conservative, Expansive");
  });

  test("appends multiple interaction entries in their persisted order", () => {
    const transcript = toPipelineTranscript([], "claude", FALLBACK, [
      {
        id: "interaction-1",
        provider: "claude",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "First choice",
        questions: [],
      },
      {
        id: "interaction-2",
        provider: "claude",
        kind: "mcp-form",
        phase: "build",
        requestedAt: 3,
        resolvedAt: 4,
        outcome: "auto-declined-headless",
        title: "Second choice",
        questions: [],
      },
    ]);

    expect(transcript.map((message) => message.id)).toEqual([
      "pipeline-interaction:interaction-1",
      "pipeline-interaction:interaction-2",
    ]);
    expect(transcript[0]!.content).toContain("First choice");
    expect(transcript[1]!.content).toContain("Second choice");
  });

  test("leaves an empty provider transcript empty when there is no interaction history", () => {
    expect(toPipelineTranscript([], "codex", FALLBACK, [])).toEqual([]);
    expect(toPipelineTranscript(undefined, "codex", FALLBACK)).toEqual([]);
  });

  test("timestamps an interaction from its own resolution time", () => {
    const resolvedAt = Date.parse("2026-07-29T00:04:00.000Z");
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "in-range",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: resolvedAt - 1_000,
        resolvedAt,
        outcome: "auto-declined-headless",
        title: "Choose safely",
        questions: [],
      },
    ]);

    // The in-range branch of the numeric guard: the entry is placed at the
    // moment it was resolved, which is what the time merge below sorts on.
    expect(history!.createdAt).toBe(new Date(resolvedAt).toISOString());
  });

  test("omits the options line for a question that offered none", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "free-text",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "Describe the approach",
        questions: [{ prompt: "How should the agent proceed?", options: [] }],
      },
    ]);

    expect(history!.content).toContain("How should the agent proceed?");
    expect(history!.content).not.toContain("Offered options:");
  });

  test("places an interaction's body above the questions it introduces", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "with-body",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "Choose an implementation",
        body: "A decision was requested.",
        questions: [{ prompt: "Which approach?", options: ["Conservative"] }],
      },
    ]);

    // The body is the provider's framing of the questions, so it reads as
    // nonsense underneath them.
    expect(history!.content).toContain(
      "A decision was requested.\n\nWhich approach?\nOffered options: Conservative",
    );
  });

  test("joins every question of one interaction into the same entry", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "multi-question",
        provider: "codex",
        kind: "mcp-form",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "Fill in the form",
        questions: [
          { prompt: "Which branch?", options: [] },
          { prompt: "Which reviewer?", options: [] },
          { prompt: "Which milestone?", options: [] },
        ],
      },
    ]);

    expect(history!.content).toContain("Which branch?\n\nWhich reviewer?\n\nWhich milestone?");
  });

  test("renders an interaction as one text part carrying the whole entry", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "single-part",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "Choose safely",
        body: "A decision was requested.",
        questions: [{ prompt: "Which approach?", options: ["Conservative"] }],
      },
    ]);

    // `hasRenderableContent` and the row renderer both read `parts`; a part that
    // disagreed with `content` would show a different entry from the one the
    // search index and the copy affordance work from.
    expect(history!.parts).toEqual([{ type: "text", content: history!.content }]);
  });

  test("places an interaction beside the work it interrupted", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "before",
          role: "assistant",
          content: "Started the build",
          createdAt: "2026-07-29T00:01:00.000Z",
        },
        {
          id: "after",
          role: "assistant",
          content: "Continued safely",
          createdAt: "2026-07-29T00:03:00.000Z",
        },
      ],
      "codex",
      FALLBACK,
      [
        {
          id: "mid-stage",
          provider: "codex",
          kind: "question",
          phase: "build",
          requestedAt: Date.parse("2026-07-29T00:01:30.000Z"),
          resolvedAt: Date.parse("2026-07-29T00:02:00.000Z"),
          outcome: "auto-declined-headless",
          title: "Choose an implementation",
          questions: [],
        },
      ],
    );

    // Appended instead, the decline would sit below a message stamped a minute
    // after it, reading as though the stage had finished before it happened.
    expect(transcript.map((message) => message.id)).toEqual([
      "before",
      "pipeline-interaction:mid-stage",
      "after",
    ]);
  });

  test("keeps a message with an unreadable timestamp where it was written", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "first",
          role: "assistant",
          content: "first",
          createdAt: "2026-07-29T00:05:00.000Z",
        },
        { id: "second", role: "assistant", content: "second", createdAt: "not-a-time" },
        {
          id: "third",
          role: "assistant",
          content: "third",
          createdAt: "2026-07-29T00:06:00.000Z",
        },
      ],
      "codex",
      FALLBACK,
      [
        {
          id: "last",
          provider: "codex",
          kind: "question",
          phase: "build",
          requestedAt: 1,
          resolvedAt: Date.parse("2026-07-29T00:07:00.000Z"),
          outcome: "auto-declined-headless",
          title: "Choose safely",
          questions: [],
        },
      ],
    );

    // Sorting the unreadable one on a parsed NaN would send it to one end of
    // the stage; it inherits the position of the message before it instead.
    expect(transcript.map((message) => message.id)).toEqual([
      "first",
      "second",
      "third",
      "pipeline-interaction:last",
    ]);
  });

  test("clips each interaction field to its own budget", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "oversized",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "T".repeat(600),
        body: "B".repeat(2_000),
        questions: [{ prompt: "P".repeat(600), options: ["O".repeat(200)] }],
      },
    ]);

    // The protocol permits 16 KB a field, and this renders as one centred
    // italic block with no expand affordance, so the caps are the only guard.
    expect(history!.content).toContain(`${"T".repeat(511)}…`);
    expect(history!.content).not.toContain("T".repeat(512));
    expect(history!.content).toContain(`${"B".repeat(1_023)}…`);
    expect(history!.content).not.toContain("B".repeat(1_024));
    expect(history!.content).toContain(`${"P".repeat(511)}…`);
    expect(history!.content).toContain(`Offered options: ${"O".repeat(127)}…`);
  });

  test("drops the questions and options past the counts it will render", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "too-many",
        provider: "codex",
        kind: "mcp-form",
        phase: "build",
        requestedAt: 1,
        resolvedAt: 2,
        outcome: "auto-declined-headless",
        title: "Fill in the form",
        questions: [
          {
            prompt: "Question 1",
            options: [
              "Option A",
              "Option B",
              "Option C",
              "Option D",
              "Option E",
              "Option F",
              "Option G",
              "Option H",
              "Option I",
              "Option J",
            ],
          },
          { prompt: "Question 2", options: [] },
          { prompt: "Question 3", options: [] },
          { prompt: "Question 4", options: [] },
          { prompt: "Question 5", options: [] },
          { prompt: "Question 6", options: [] },
        ],
      },
    ]);

    expect(history!.content).toContain("Question 4");
    expect(history!.content).not.toContain("Question 5");
    expect(history!.content).not.toContain("Question 6");
    expect(history!.content).toContain(
      "Offered options: Option A, Option B, Option C, Option D, Option E, Option F, Option G, Option H",
    );
    expect(history!.content).not.toContain("Option I");
    expect(history!.content).not.toContain("Option J");
  });

  test("uses the stable fallback for an interaction timestamp outside the time clip", () => {
    const [history] = toPipelineTranscript([], "codex", FALLBACK, [
      {
        id: "invalid-time",
        provider: "codex",
        kind: "question",
        phase: "build",
        requestedAt: 1,
        resolvedAt: Number.MAX_SAFE_INTEGER,
        outcome: "auto-declined-headless",
        title: "Choose safely",
        questions: [],
      },
    ]);

    expect(history).toMatchObject({
      id: "pipeline-interaction:invalid-time",
      createdAt: FALLBACK,
    });
  });
});

/** An entry in a shape this renderer does not read, keeping its own id. */
function unreadableEntry(id: string, text: string) {
  return { id, kind: "display-row-v3", row: { text } };
}

function toolEntry(
  id: string,
  createdAt: string,
  toolName = "Read",
  toolArgs: Record<string, unknown> = { file_path: `${id}.ts` },
) {
  return {
    id,
    role: "assistant",
    content: "",
    createdAt,
    parts: [
      {
        type: "tool-invocation",
        content: "",
        toolName,
        toolUseId: `${id}-call`,
        toolArgs,
        toolState: "success",
      },
    ],
  };
}

function toolCallIds(message: NativeMessage): (string | undefined)[] {
  return flattenedParts([message]).map((part) =>
    part.type === "tool-invocation" ? part.toolUseId : undefined,
  );
}

describe("toPipelineTranscript tool runs", () => {
  const at = (second: number) => `2026-07-29T00:00:0${second}.000Z`;

  for (const agent of ["claude", "codex", "opencode"] as const) {
    test(`merges adjacent tool-only entries into one row for ${agent}`, () => {
      const transcript = toPipelineTranscript(
        [toolEntry("a", at(1)), toolEntry("b", at(2)), toolEntry("c", at(3))],
        agent,
        FALLBACK,
      );

      expect(transcript).toHaveLength(1);
      expect(transcript[0]!.id).toBe("a");
      expect(transcript[0]!.createdAt).toBe(at(3));
      expect(transcript[0]!.parts.map((part) => part.type)).toEqual(["tool-group"]);
      expect(toolCallIds(transcript[0]!)).toEqual(["a-call", "b-call", "c-call"]);
    });
  }

  test("keeps text between two tool runs as a boundary", () => {
    const transcript = toPipelineTranscript(
      [
        toolEntry("a", at(1)),
        {
          id: "prose",
          role: "assistant",
          content: "Looking closer.",
          createdAt: at(2),
          parts: [{ type: "text", content: "Looking closer." }],
        },
        toolEntry("b", at(3)),
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual(["a", "prose", "b"]);
  });

  test("an interaction notice inside a tool run splits it and stays in place", () => {
    const interaction = {
      id: "declined",
      provider: "codex",
      kind: "question",
      phase: "build",
      requestedAt: Date.parse(at(1)),
      resolvedAt: Date.parse(at(2)),
      outcome: "auto-declined-headless",
      title: "Pick one",
      questions: [],
    } satisfies PipelineInteractionTranscriptEntry;

    const transcript = toPipelineTranscript(
      [toolEntry("a", at(1)), toolEntry("b", at(3)), toolEntry("c", at(4))],
      "codex",
      FALLBACK,
      [interaction],
    );

    expect(transcript.map((message) => message.id)).toEqual([
      "a",
      "pipeline-interaction:declined",
      "b",
    ]);
    expect(toolCallIds(transcript[0]!)).toEqual(["a-call"]);
    expect(toolCallIds(transcript[2]!)).toEqual(["b-call", "c-call"]);
  });

  test("a merged row keeps its id when its first member leaves the stored window", () => {
    const aliases: CoalescedRowAliases = new Map();
    const entries = [toolEntry("a", at(1)), toolEntry("b", at(2)), toolEntry("c", at(3))];

    const first = toPipelineTranscript(entries, "codex", FALLBACK, [], aliases);
    const trimmed = toPipelineTranscript(entries.slice(1), "codex", FALLBACK, [], aliases);

    expect(first.map((message) => message.id)).toEqual(["a"]);
    expect(trimmed.map((message) => message.id)).toEqual(["a"]);
    const singleton = toPipelineTranscript(entries.slice(2), "codex", FALLBACK, [], aliases);
    expect(singleton.map((message) => message.id)).toEqual(["a"]);
    expect(singleton[0]!.earliestSourceMessageId).toBe("c");
    expect(singleton[0]!.latestSourceMessageId).toBe("c");
    const grown = toPipelineTranscript(
      [...entries.slice(2), toolEntry("d", at(4))],
      "codex",
      FALLBACK,
      [],
      aliases,
    );
    expect(grown.map((message) => message.id)).toEqual(["a"]);
    expect(toolCallIds(grown[0]!)).toEqual(["c-call", "d-call"]);
  });

  test("keeps a mail call out of the collapsed tool group and mail rows out of the run", () => {
    const transcript = toPipelineTranscript(
      [
        toolEntry("a", at(1)),
        toolEntry("mail", at(2), "mcp__orkestrator__send_message", {
          toEnvironmentId: "coordinator",
          body: "Finished.",
        }),
        toolEntry("b", at(3)),
        {
          id: "inbound",
          role: "user",
          content: "A message arrived.",
          createdAt: at(4),
          parts: [{ type: "text", content: "A message arrived." }],
        },
        toolEntry("c", at(5)),
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual(["a", "inbound", "c"]);
    expect(transcript[0]!.parts.map((part) => part.type)).toEqual([
      "tool-group",
      "tool-invocation",
      "tool-group",
    ]);
    expect(toolCallIds({ ...transcript[0]!, parts: [transcript[0]!.parts[1]!] })).toEqual([
      "mail-call",
    ]);
  });

  test("the unmerged rows leave each entry its own row for a view that hides some first", () => {
    const rows = toPipelineTranscriptRows(
      [toolEntry("a", at(1)), toolEntry("b", at(2))],
      "codex",
      FALLBACK,
    );

    expect(rows.map((message) => message.id)).toEqual(["a", "b"]);
  });
});

describe("toPipelineTranscript across backend versions", () => {
  test("renders display rows from a current backend without a notice", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "m1",
          role: "assistant",
          content: "",
          parts: [{ type: "text", content: "First answer" }],
          createdAt: "2026-07-29T00:01:00.000Z",
        },
        // A display row may carry an `info` field of its own; its top-level
        // role says it is not an envelope.
        { id: "m2", role: "assistant", content: "Second answer", info: { id: "m2" } },
      ],
      "opencode",
      FALLBACK,
    );

    expect(transcript.map((message) => message.role)).toEqual(["assistant", "assistant"]);
    expect(transcript.some((message) => message.id.startsWith("transcript-skew:"))).toBe(false);
  });

  test("names an unknown future entry shape instead of dropping it silently", () => {
    const transcript = toPipelineTranscript(
      [
        { id: "kept", role: "assistant", content: "Readable" },
        { kind: "display-row-v3", row: { text: "Something newer" } },
        { kind: "display-row-v3", row: { text: "Something newer still" } },
      ],
      "codex",
      FALLBACK,
    );

    expect(transcript.map((message) => message.id)).toEqual([
      "kept",
      "transcript-skew:unrecognized:1",
    ]);
    expect(transcript[1]!.content).toBe(
      "2 transcript entries not shown: they are in a format this app does not recognize. If this app and its backend run different Orkestrator versions, update the older one.",
    );
  });

  test("puts one notice where each run of unreadable entries was", () => {
    const transcript = toPipelineTranscript(
      [
        { id: "a", role: "assistant", content: "Before" },
        unreadableEntry("raw-1", "lost"),
        unreadableEntry("raw-2", "lost"),
        { id: "b", role: "assistant", content: "Between" },
        { future: true },
        unreadableEntry("raw-3", "lost"),
      ],
      "opencode",
      FALLBACK,
    );

    expect(
      transcript.map((message) => [message.id, message.content.split(" not shown")[0]]),
    ).toEqual([
      ["a", "Before"],
      ["transcript-skew:unrecognized:raw-1", "2 transcript entries"],
      ["b", "Between"],
      ["transcript-skew:unrecognized:4", "2 transcript entries"],
    ]);
    expect(JSON.stringify(transcript)).not.toContain("lost");
  });

  test("keeps the notice's identity while its run grows", () => {
    const first = toPipelineTranscript([unreadableEntry("m1", "a")], "opencode", FALLBACK);
    const grown = toPipelineTranscript(
      [unreadableEntry("m1", "a"), unreadableEntry("m2", "b")],
      "opencode",
      FALLBACK,
    );

    expect(first.map((message) => message.id)).toEqual(grown.map((message) => message.id));
    expect(first[0]!.content).toStartWith("1 transcript entry not shown: ");
    expect(grown[0]!.content).toStartWith("2 transcript entries not shown: ");
  });

  test("anchors a skew notice after the last rendered block of a Claude message", () => {
    const late = "2026-07-29T00:03:00.000Z";
    const rows = toPipelineTranscript(
      [
        {
          id: "claude-row",
          role: "assistant",
          content: "",
          createdAt: "2026-07-29T00:01:00.000Z",
          parts: [
            { type: "text", content: "Started" },
            { type: "tool-invocation", toolName: "Bash", content: "Bash" },
            { type: "text", content: "Finished", createdAt: late },
          ],
        },
        unreadableEntry("raw", "lost"),
      ],
      "claude",
      FALLBACK,
      [
        {
          id: "mid-stage",
          provider: "claude",
          kind: "question",
          phase: "build",
          requestedAt: Date.parse("2026-07-29T00:01:30.000Z"),
          resolvedAt: Date.parse("2026-07-29T00:02:00.000Z"),
          outcome: "auto-declined-headless",
          title: "Choose an implementation",
          questions: [],
        },
      ],
    );
    expect(rows.at(-2)?.content).toBe("Finished");
    expect(rows.at(-1)).toMatchObject({
      id: "transcript-skew:unrecognized:raw",
      createdAt: late,
    });
  });

  test("keeps the notice in place when interactions are merged by time", () => {
    const transcript = toPipelineTranscript(
      [
        {
          id: "before",
          role: "assistant",
          content: "Started",
          createdAt: "2026-07-29T00:01:00.000Z",
        },
        unreadableEntry("raw", "lost"),
        {
          id: "after",
          role: "assistant",
          content: "Continued",
          createdAt: "2026-07-29T00:03:00.000Z",
        },
      ],
      "opencode",
      FALLBACK,
      [
        {
          id: "mid-stage",
          provider: "opencode",
          kind: "question",
          phase: "build",
          requestedAt: Date.parse("2026-07-29T00:01:30.000Z"),
          resolvedAt: Date.parse("2026-07-29T00:02:00.000Z"),
          outcome: "auto-declined-headless",
          title: "Choose an implementation",
          questions: [],
        },
      ],
    );

    expect(transcript.map((message) => message.id)).toEqual([
      "before",
      "transcript-skew:unrecognized:raw",
      "pipeline-interaction:mid-stage",
      "after",
    ]);
  });
});

describe("pipeline image read addresses", () => {
  const viewed = (filename: string) => ({
    type: "image",
    imageSource: "viewed",
    filename,
    fileUrl: `file://${filename}`,
    content: "shot",
  });
  const rowsOf = (rows: NativeMessage[]) =>
    rows.flatMap((row) =>
      row.parts.flatMap((part) => (part.pipelineImageRow ? [part.pipelineImageRow] : [])),
    );

  test("names the stored row and raw part, whatever display hides or drops", () => {
    const rows = toPipelineTranscriptRows(
      [
        { id: "prompt", role: "user", content: "fixture" },
        // Unrecognized entries become one notice but keep their stored indices.
        {},
        {},
        {
          // No id: the row is addressed by its stored index instead.
          role: "assistant",
          parts: [
            { type: "mystery-part", content: "dropped" },
            null,
            { type: "text", content: "first" },
            viewed("/tmp/shot.png"),
            { type: "text", content: "again" },
            viewed("/tmp/shot.png"),
          ],
        },
      ],
      "codex",
      FALLBACK,
    );
    expect(rows.some((row) => row.id.startsWith("transcript-skew:"))).toBe(true);
    expect(rowsOf(rows)).toEqual([
      { messageId: "pipeline-message-3", messageIndex: 3, partIndex: 3, path: "/tmp/shot.png" },
      { messageId: "pipeline-message-3", messageIndex: 3, partIndex: 5, path: "/tmp/shot.png" },
    ]);
  });

  test("addresses only viewed /tmp images whose URL is the raw file name", () => {
    const rows = toPipelineTranscriptRows(
      [
        {
          id: "row",
          role: "assistant",
          parts: [
            viewed("/tmp/chart#2.png"),
            { ...viewed("/tmp/attached.png"), imageSource: "attachment" },
            viewed("/worktrees/app/shot.png"),
            { ...viewed("/tmp/encoded b.png"), fileUrl: "file:///tmp/encoded%20b.png" },
          ],
        },
      ],
      "codex",
      FALLBACK,
    );
    expect(rowsOf(rows)).toEqual([
      { messageId: "row", messageIndex: 0, partIndex: 0, path: "/tmp/chart#2.png" },
    ]);
  });
});
