import { describe, expect, test } from "bun:test";
import type { TranscriptSubagentPart } from "./subagent-transcript.js";
import {
  applyCodexCollabStateToSubagentParts,
  codexSubagentCardSignature,
  getCodexSpawnedAgentIdsInOrder,
  isCodexCollabToolCallItem,
  normalizeCodexCollabToolCallItem,
  reconcileCodexSubagentTimeline,
} from "./codex-collaboration.js";

function makeAgent(
  id?: string,
  overrides: Partial<TranscriptSubagentPart> = {},
): TranscriptSubagentPart {
  return {
    type: "subagent",
    content: id ?? "subagent",
    subagentId: id,
    subagentActions: [],
    subagentActionCount: 0,
    toolState: "pending",
    ...overrides,
  };
}

describe("Codex collaboration payload normalization", () => {
  test("recognizes a complete valid collaboration item", () => {
    expect(
      isCodexCollabToolCallItem({
        id: "spawn-1",
        type: "collab_tool_call",
        tool: "spawn_agent",
        sender_thread_id: "parent-1",
        receiver_thread_ids: ["agent-1"],
        prompt: "Review the bridge",
        agents_states: {
          "agent-1": { status: "running", message: null },
        },
        status: "in_progress",
      }),
    ).toBe(true);
  });

  test("rejects invalid collaboration field types and statuses", () => {
    const valid = {
      id: "spawn-1",
      type: "collab_tool_call",
      tool: "spawn_agent",
    } as const;

    for (const invalidFields of [
      { sender_thread_id: 42 },
      { receiver_thread_ids: ["agent-1", 42] },
      { prompt: 42 },
      { agents_states: { "agent-1": { status: "unknown" } } },
      { status: "unknown" },
    ]) {
      expect(
        isCodexCollabToolCallItem({
          ...valid,
          ...invalidFields,
        }),
      ).toBe(false);
    }
  });

  test("rejects malformed required fields and leaves transcript parts unchanged", () => {
    const transcript = [makeAgent("existing")];
    for (const value of [
      null,
      [],
      { type: "collab_tool_call", id: "", tool: "spawn_agent" },
      { type: "collab_tool_call", id: "spawn", tool: 42 },
      { type: "agent_message", id: "message", tool: "spawn_agent" },
    ]) {
      expect(normalizeCodexCollabToolCallItem(value)).toBeNull();
      expect(applyCodexCollabStateToSubagentParts(transcript, [value])).toBe(transcript);
    }

    expect(isCodexCollabToolCallItem(null)).toBe(false);
    expect(
      isCodexCollabToolCallItem({
        id: "spawn",
        type: "collab_tool_call",
        tool: "spawn_agent",
        agents_states: [],
      }),
    ).toBe(false);
    expect(
      isCodexCollabToolCallItem({
        id: "spawn",
        type: "collab_tool_call",
        tool: "spawn_agent",
        agents_states: { child: null },
      }),
    ).toBe(false);
  });

  test("ignores malformed subagent activity items", () => {
    const transcript = [makeAgent("existing")];
    for (const value of [
      { id: "", type: "subagent_activity", activity: "started", agent_thread_id: "child" },
      { id: "activity", type: "subagent_activity", activity: "started" },
      { id: "activity", type: "subagent_activity", activity: "future", agent_thread_id: "child" },
    ]) {
      expect(applyCodexCollabStateToSubagentParts(transcript, [value])).toBe(transcript);
    }
  });

  test("normalizes identifiers and ignores malformed optional state", () => {
    const normalized = normalizeCodexCollabToolCallItem({
      id: " spawn-1 ",
      type: "collab_tool_call",
      tool: " spawn_agent ",
      sender_thread_id: 42,
      receiver_thread_ids: [" agent-1 ", "", 7, "agent-1"],
      prompt: 42,
      agents_states: {
        " agent-1 ": { status: "future-status", message: 42 },
        "agent-2": null,
      },
      status: "future-status",
    });

    expect(normalized).toEqual({
      id: "spawn-1",
      type: "collab_tool_call",
      tool: "spawn_agent",
      receiver_thread_ids: ["agent-1"],
      agents_states: { "agent-1": {} },
    });
    expect(
      isCodexCollabToolCallItem({
        id: "spawn-1",
        type: "collab_tool_call",
        tool: "spawn_agent",
        agents_states: { "agent-1": { message: 42 } },
      }),
    ).toBe(false);
    expect(() => applyCodexCollabStateToSubagentParts([], [normalized])).not.toThrow();
  });

  test("returns spawned receiver thread IDs in invocation order", () => {
    expect(
      getCodexSpawnedAgentIdsInOrder([
        {
          id: "spawn-1",
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["agent-1"],
        },
        {
          id: "wait-1",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
        },
        {
          id: "spawn-2",
          type: "collab_tool_call",
          tool: "spawn",
          agents_states: { "agent-2": { status: "running" } },
        },
      ]),
    ).toEqual(["agent-1", "agent-2"]);
  });

  test("returns no spawned IDs for empty or malformed input", () => {
    expect(getCodexSpawnedAgentIdsInOrder([])).toEqual([]);
    expect(
      getCodexSpawnedAgentIdsInOrder([
        null,
        [],
        { type: "collab_tool_call", id: "", tool: "spawn_agent" },
        { type: "agent_message", id: "spawn-1", tool: "spawn_agent" },
        { type: "collab_tool_call", id: "wait-1", tool: "wait" },
      ]),
    ).toEqual([]);
  });

  test("preserves spawn positions when receiver identity is absent or ambiguous", () => {
    expect(
      getCodexSpawnedAgentIdsInOrder([
        {
          id: "spawn-without-receiver",
          type: "collab_tool_call",
          tool: "spawn_agent",
          status: "failed",
        },
        {
          id: "spawn-with-overlapping-state",
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "running" },
          },
        },
        {
          id: "spawn-with-multiple-receivers",
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["agent-2", "agent-3"],
          agents_states: {
            "agent-2": { status: "running" },
            "agent-3": { status: "pending_init" },
          },
        },
      ]),
    ).toEqual([undefined, "agent-1", undefined]);
  });
});

describe("Codex collaboration state", () => {
  test("creates all identified running agents before transcripts are available", () => {
    const parts = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "spawn-1",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Review the bridge event handling",
          receiver_thread_ids: ["thread-agent-1", "thread-agent-2"],
          agents_states: {
            "thread-agent-1": { status: "running" },
            "thread-agent-2": { status: "pending_init" },
          },
          status: "completed",
        },
      ],
    );

    expect(
      parts.map((part) => ({
        id: part.subagentId,
        prompt: part.subagentPrompt,
        state: part.toolState,
      })),
    ).toEqual([
      {
        id: "thread-agent-1",
        prompt: "Review the bridge event handling",
        state: "pending",
      },
      {
        id: "thread-agent-2",
        prompt: "Review the bridge event handling",
        state: "pending",
      },
    ]);
  });

  test("maps every terminal and active agent status", () => {
    const cases = [
      ["pending_init", "pending"],
      ["running", "pending"],
      ["completed", "success"],
      ["shutdown", "success"],
      ["interrupted", "failure"],
      ["errored", "failure"],
      ["not_found", "failure"],
    ] as const;

    for (const [status, expected] of cases) {
      const [part] = applyCodexCollabStateToSubagentParts(
        [makeAgent("agent-1")],
        [
          {
            id: `wait-${status}`,
            type: "collab_tool_call",
            tool: "wait",
            receiver_thread_ids: ["agent-1"],
            agents_states: { "agent-1": { status } },
            status: "completed",
          },
        ],
      );
      expect(part?.toolState).toBe(expected);
    }
  });

  test("lets the transcript resolve an interaction after a stale terminal snapshot", () => {
    const items = [
      {
        id: "wait-complete",
        type: "collab_tool_call",
        tool: "wait",
        receiver_thread_ids: ["agent-1"],
        agents_states: {
          "agent-1": { status: "completed", message: "First task done" },
        },
        status: "completed",
      },
      {
        id: "activity-followup",
        type: "subagent_activity",
        activity: "interacted",
        agent_thread_id: "agent-1",
      },
    ];

    const [active] = applyCodexCollabStateToSubagentParts([makeAgent("agent-1")], items);
    expect(active?.toolState).toBe("pending");

    // `send_message` emits the same interacted item but does not wake a
    // completed child. Its terminal transcript therefore remains terminal.
    const [stillFinished] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "success" })],
      items,
    );
    expect(stillFinished?.toolState).toBe("success");

    const [finishedAgain] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "success" })],
      [
        ...items,
        {
          id: "wait-followup-complete",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "completed", message: "Follow-up done" },
          },
          status: "completed",
        },
      ],
    );
    expect(finishedAgain?.toolState).toBe("success");
  });

  test("carries the creation model and effort through later beats (codex 0.162)", () => {
    const started = {
      id: "started",
      type: "subagent_activity",
      activity: "started",
      agent_thread_id: "agent-1",
      agent_path: "/root/worker",
      model: "gpt-5.6-sol",
      reasoning_effort: "high",
    };
    const later = [
      {
        id: "wait",
        type: "collab_tool_call",
        tool: "wait",
        receiver_thread_ids: ["agent-1"],
        agents_states: { "agent-1": { status: "running" } },
      },
      { id: "done", type: "subagent_activity", activity: "completed", agent_thread_id: "agent-1" },
    ];

    // An orphan row built from the activity alone.
    const [orphan] = applyCodexCollabStateToSubagentParts([], [started, ...later]);
    expect(orphan).toMatchObject({
      subagentId: "agent-1",
      subagentModelId: "gpt-5.6-sol",
      subagentReasoningEffort: "high",
    });

    // A transcript row that does not know its model learns it.
    const [transcript] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1")],
      [started, ...later],
    );
    expect(transcript).toMatchObject({
      subagentModelId: "gpt-5.6-sol",
      subagentReasoningEffort: "high",
    });

    // The child's own rollout names what its latest turn actually ran on.
    const [ownTurn] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { subagentModelId: "gpt-5.6", subagentReasoningEffort: "low" })],
      [started],
    );
    expect(ownTurn).toMatchObject({ subagentModelId: "gpt-5.6", subagentReasoningEffort: "low" });

    // Pre-0.162 beats name no model, and nothing is invented.
    const [legacy] = applyCodexCollabStateToSubagentParts(
      [],
      [{ ...started, model: undefined, reasoning_effort: undefined }],
    );
    expect(legacy).not.toHaveProperty("subagentModelId");
    expect(legacy).not.toHaveProperty("subagentReasoningEffort");
  });

  test("uses activity as a hint without overriding terminal transcripts", () => {
    const [started] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "success" })],
      [
        {
          id: "started",
          type: "subagent_activity",
          activity: "started",
          agent_thread_id: "agent-1",
        },
      ],
    );
    expect(started?.toolState).toBe("success");

    const [failed] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "failure" })],
      [
        {
          id: "started",
          type: "subagent_activity",
          activity: "started",
          agent_thread_id: "agent-1",
        },
      ],
    );
    expect(failed?.toolState).toBe("failure");

    const [orphan] = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "started",
          type: "subagent_activity",
          activity: "started",
          agent_thread_id: "agent-1",
          agent_path: "/root/fixture_review",
        },
      ],
    );
    expect(orphan).toMatchObject({
      content: "fixture_review",
      subagentId: "agent-1",
      subagentRole: "fixture_review",
      toolState: "pending",
    });

    const [interrupted] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "success" })],
      [
        {
          id: "interrupted",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
        },
      ],
    );
    expect(interrupted?.toolState).toBe("success");

    const [interruptedFailure] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "failure" })],
      [
        {
          id: "interrupted",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
        },
      ],
    );
    expect(interruptedFailure?.toolState).toBe("failure");
  });

  test("resolves an interrupt that no later snapshot reports", () => {
    // Observed in production: two children were interrupted three seconds
    // apart, and only the later one was still named by the next `list_agents`
    // snapshot. Without the interrupt beat as terminal evidence, the earlier
    // child's card spun for the rest of the session.
    const [part] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1")],
      [
        {
          id: "spawn-1",
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["agent-1"],
          agents_states: { "agent-1": { status: "running" } },
        },
        {
          id: "interrupt-1",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
          agent_path: "/root/acp_review",
        },
        {
          id: "list-1",
          type: "collab_tool_call",
          tool: "list_agents",
          receiver_thread_ids: ["agent-2"],
          agents_states: { "agent-2": { status: "running" } },
        },
      ],
    );

    expect(part).toMatchObject({ subagentId: "agent-1", toolState: "failure" });
  });

  test("resolves completion without repainting authoritative terminal state", () => {
    const completion = {
      id: "complete-1",
      type: "subagent_activity",
      activity: "completed",
      agent_thread_id: "agent-1",
      agent_path: "/root/fixture_review",
    } as const;

    const [completed] = applyCodexCollabStateToSubagentParts([makeAgent("agent-1")], [completion]);
    expect(completed).toMatchObject({ subagentId: "agent-1", toolState: "success" });

    const [orphan] = applyCodexCollabStateToSubagentParts([], [completion]);
    expect(orphan).toMatchObject({
      content: "fixture_review",
      subagentId: "agent-1",
      subagentRole: "fixture_review",
      toolState: "success",
    });

    const [stillFailed] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "failure" })],
      [completion],
    );
    expect(stillFailed?.toolState).toBe("failure");
  });

  test("reports an interrupted child with no spawn row in this turn", () => {
    const [part] = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "interrupt-1",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
          agent_path: "/root/acp_review",
        },
      ],
    );

    expect(part).toMatchObject({
      content: "acp_review",
      subagentId: "agent-1",
      subagentRole: "acp_review",
      toolState: "failure",
    });
  });

  test("reopens an interrupted child that is put back to work", () => {
    const interrupt = {
      id: "interrupt-1",
      type: "subagent_activity",
      activity: "interrupted",
      agent_thread_id: "agent-1",
    } as const;

    // A follow-up beat means the child is running again, so the interrupt no
    // longer describes it.
    for (const activity of ["started", "interacted"] as const) {
      const [reopened] = applyCodexCollabStateToSubagentParts(
        [makeAgent("agent-1")],
        [
          interrupt,
          {
            id: "resume-1",
            type: "subagent_activity",
            activity,
            agent_thread_id: "agent-1",
          },
        ],
      );
      expect(reopened?.toolState).toBe("pending");
    }

    // So does a newer authoritative snapshot.
    const [running] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1")],
      [
        interrupt,
        {
          id: "followup-1",
          type: "collab_tool_call",
          tool: "followup_task",
          receiver_thread_ids: ["agent-1"],
          agents_states: { "agent-1": { status: "running" } },
        },
      ],
    );
    expect(running?.toolState).toBe("pending");
  });

  test("keeps an unconfirmed interrupt through collab items that report no status", () => {
    // `receiver_thread_ids` is populated for every collaboration call, but
    // `agents_states` carries an entry only when the call observed the child.
    // A later call that merely names the interrupted child — or reports only a
    // message for it — must not discard the one piece of terminal evidence the
    // row has, or the card spins for the rest of the session again.
    const interrupt = {
      id: "interrupt-1",
      type: "subagent_activity",
      activity: "interrupted",
      agent_thread_id: "agent-1",
    } as const;

    const silentItems = [
      {
        id: "send-1",
        type: "collab_tool_call",
        tool: "send_message",
        receiver_thread_ids: ["agent-1"],
      },
      {
        id: "list-1",
        type: "collab_tool_call",
        tool: "list_agents",
        receiver_thread_ids: ["agent-1"],
        agents_states: { "agent-1": { message: "Partial findings" } },
      },
    ] as const;

    for (const silentItem of silentItems) {
      const [part] = applyCodexCollabStateToSubagentParts(
        [makeAgent("agent-1")],
        [interrupt, silentItem],
      );
      expect(part?.toolState).toBe("failure");
    }

    // The message such an item does carry is still surfaced.
    const [withMessage] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1")],
      [interrupt, silentItems[1]],
    );
    expect(withMessage?.subagentActions).toEqual([{ type: "text", content: "Partial findings" }]);
  });

  test("keeps an interrupt from repainting a child that already finished", () => {
    // `interrupt_agent` against a completed child is a no-op, so the child's own
    // transcript outcome must survive the beat it still emits — and the beat
    // must not cost the child its final message either.
    const [part] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1", { toolState: "success" })],
      [
        {
          id: "wait-1",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "completed", message: "Review complete" },
          },
        },
        {
          id: "interrupt-1",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
        },
      ],
    );

    expect(part).toMatchObject({
      subagentId: "agent-1",
      toolState: "success",
      subagentActions: [{ type: "text", content: "Review complete" }],
    });
  });

  test("keeps a collab-only completed child successful after a no-op interrupt", () => {
    // Transcript discovery can lag or fail, so the preceding collaboration
    // snapshot must be sufficient to protect the completed outcome.
    const [part] = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "wait-1",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "completed", message: "Review complete" },
          },
        },
        {
          id: "interrupt-1",
          type: "subagent_activity",
          activity: "interrupted",
          agent_thread_id: "agent-1",
        },
      ],
    );

    expect(part).toMatchObject({
      subagentId: "agent-1",
      toolState: "success",
      subagentActions: [{ type: "text", content: "Review complete" }],
    });
  });

  test("preserves an earlier-turn final message when an interaction invalidates its status", () => {
    const [part] = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "wait-complete",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "completed", message: "First task done" },
          },
        },
        {
          id: "interaction",
          type: "subagent_activity",
          activity: "interacted",
          agent_thread_id: "agent-1",
        },
      ],
    );

    expect(part).toMatchObject({
      subagentId: "agent-1",
      toolState: "pending",
      subagentActions: [{ type: "text", content: "First task done" }],
    });
  });

  test("preserves the original spawn prompt over follow-up messages", () => {
    const [part] = applyCodexCollabStateToSubagentParts(
      [],
      [
        {
          id: "spawn-1",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Original task",
          receiver_thread_ids: ["agent-1"],
        },
        {
          id: "send-1",
          type: "collab_tool_call",
          tool: "send_message",
          prompt: "Follow-up detail",
          receiver_thread_ids: ["agent-1"],
        },
      ],
    );

    expect(part?.subagentPrompt).toBe("Original task");
  });

  test("marks a failed spawn without a receiver as failed", () => {
    const [part] = applyCodexCollabStateToSubagentParts(
      [makeAgent(undefined, { subagentPrompt: "Transcript task" })],
      [
        {
          id: "spawn-failed",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Runtime task",
          status: "failed",
        },
      ],
    );

    expect(part?.toolState).toBe("failure");
    expect(part?.subagentPrompt).toBe("Transcript task");
  });

  test("marks a failed spawn with a receiver as failed", () => {
    const [part] = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1")],
      [
        {
          id: "spawn-failed",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Runtime task",
          receiver_thread_ids: ["agent-1"],
          agents_states: { "agent-1": { status: "completed" } },
          status: "failed",
        },
      ],
    );

    expect(part).toMatchObject({
      subagentId: "agent-1",
      subagentPrompt: "Runtime task",
      toolState: "failure",
    });
  });

  test("updates only the first duplicate identified transcript row", () => {
    const duplicate = makeAgent("agent-1", {
      subagentPrompt: "Duplicate transcript row",
    });
    const parts = applyCodexCollabStateToSubagentParts(
      [makeAgent("agent-1"), duplicate],
      [
        {
          id: "wait-1",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-1"],
          agents_states: {
            "agent-1": { status: "completed", message: "Done" },
          },
        },
      ],
    );

    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({
      subagentId: "agent-1",
      toolState: "success",
      subagentActions: [{ type: "text", content: "Done" }],
    });
    expect(parts[1]).toMatchObject({
      subagentId: "agent-1",
      subagentPrompt: "Duplicate transcript row",
      toolState: "pending",
      subagentActions: [],
    });
  });

  test("does not apply a receiver-less spawn when no anonymous row exists", () => {
    const source = makeAgent("existing-agent", {
      subagentPrompt: "Existing task",
    });
    const [part] = applyCodexCollabStateToSubagentParts(
      [source],
      [
        {
          id: "spawn-failed",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Unmatched task",
          status: "failed",
        },
      ],
    );

    expect(part).toEqual(source);
  });

  test("pairs a receiver-less failure with the existing anonymous failure card", () => {
    const parts = applyCodexCollabStateToSubagentParts(
      [
        makeAgent(undefined, { subagentPrompt: "Running child" }),
        makeAgent(undefined, { subagentPrompt: "Rejected child", toolState: "failure" }),
      ],
      [
        {
          id: "spawn-failed",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Rejected child",
          status: "failed",
        },
      ],
    );

    expect(parts.map((part) => [part.subagentPrompt, part.toolState])).toEqual([
      ["Running child", "pending"],
      ["Rejected child", "failure"],
    ]);
  });

  test("falls back to an unclaimed anonymous row when the preferred index is occupied", () => {
    const parts = applyCodexCollabStateToSubagentParts(
      [makeAgent("existing"), makeAgent(undefined)],
      [
        {
          id: "spawn",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "New task",
          receiver_thread_ids: ["new-agent"],
        },
      ],
    );

    expect(parts[0]?.subagentId).toBe("existing");
    expect(parts[1]).toMatchObject({
      subagentId: "new-agent",
      subagentPrompt: "New task",
    });
  });

  test("matches known agents and appends an unmatched earlier-turn agent", () => {
    const parts = applyCodexCollabStateToSubagentParts(
      [makeAgent(undefined), makeAgent("agent-2")],
      [
        {
          id: "spawn-1",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "First task",
          receiver_thread_ids: ["agent-1"],
        },
        {
          id: "spawn-2",
          type: "collab_tool_call",
          tool: "spawn_agent",
          prompt: "Second task",
          receiver_thread_ids: ["agent-2"],
        },
        {
          id: "wait-old",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["agent-old"],
          agents_states: {
            "agent-old": { status: "completed", message: "Old work complete" },
          },
        },
      ],
    );

    expect(parts.map((part) => part.subagentId)).toEqual(["agent-1", "agent-2", "agent-old"]);
    expect(parts[0]?.subagentPrompt).toBe("First task");
    expect(parts[1]?.subagentPrompt).toBe("Second task");
    expect(parts[2]).toMatchObject({
      toolState: "success",
      subagentActions: [{ type: "text", content: "Old work complete" }],
    });
  });

  test("applies only the latest state and does not duplicate final messages", () => {
    const source = makeAgent("thread-agent-1", {
      subagentActions: [{ type: "text", content: "Review complete" }],
    });
    const parts = applyCodexCollabStateToSubagentParts(
      [source],
      [
        {
          id: "wait-1",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["thread-agent-1"],
          agents_states: {
            "thread-agent-1": { status: "running", message: "Still working" },
          },
        },
        {
          id: "wait-2",
          type: "collab_tool_call",
          tool: "wait",
          receiver_thread_ids: ["thread-agent-1"],
          agents_states: {
            "thread-agent-1": { status: "completed", message: "Review complete" },
          },
        },
      ],
    );

    expect(parts[0]?.toolState).toBe("success");
    expect(parts[0]?.subagentActions).toEqual([{ type: "text", content: "Review complete" }]);
    expect(parts[0]).not.toBe(source);
    expect(source.toolState).toBe("pending");
  });
});

describe("Codex subagent timeline reconciliation", () => {
  test("moves an agent only when its visible snapshot changes", () => {
    const timeline = ["item:spawn"];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const initial = makeAgent("thread-agent-1");
    const key = "subagent:id:thread-agent-1";

    reconcileCodexSubagentTimeline([initial], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:spawn", key]);

    timeline.push("item:parent-update");
    reconcileCodexSubagentTimeline([initial], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:spawn", key, "item:parent-update"]);

    const updated = makeAgent("thread-agent-1", {
      subagentActions: [{ type: "text", content: "Review complete" }],
      toolState: "success",
    });
    reconcileCodexSubagentTimeline([updated], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:spawn", "item:parent-update", key]);
  });

  test("an unchanged card keeps the part already stored; a changed one replaces it", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const key = "subagent:id:agent-1";
    const actions = (state: "running" | "success") => [
      { type: "tool-invocation" as const, content: "", toolName: "exec", toolState: state },
      { type: "text" as const, content: "still working" },
    ];
    const first = makeAgent("agent-1", { subagentActions: actions("running") });

    reconcileCodexSubagentTimeline([first], timeline, currentParts, fingerprints);
    // A probe builds a fresh but equal copy each time.
    reconcileCodexSubagentTimeline([structuredClone(first)], timeline, currentParts, fingerprints);
    expect(currentParts.get(key)).toBe(first);

    // A middle action settling changes the card though the tail did not move.
    const settled = makeAgent("agent-1", { subagentActions: actions("success") });
    reconcileCodexSubagentTimeline([settled], timeline, currentParts, fingerprints);
    expect(currentParts.get(key)).toBe(settled);
  });

  test("a changed tool argument replaces the card even when its signature matches", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const card = (cmd: string) =>
      makeAgent("agent-1", {
        subagentActions: [{ type: "tool-invocation", content: "", toolArgs: { cmd } }],
      });
    const first = card("old");
    const updated = card("new");

    expect(codexSubagentCardSignature(first)).toBe(codexSubagentCardSignature(updated));
    reconcileCodexSubagentTimeline([first], timeline, currentParts, fingerprints);
    reconcileCodexSubagentTimeline([updated], timeline, currentParts, fingerprints);
    expect(currentParts.get("subagent:id:agent-1")).toBe(updated);
  });

  test("the card signature ignores action text it does not need", () => {
    const longOutput = "x".repeat(64 * 1024);
    const card = makeAgent("agent-1", {
      subagentActions: [
        { type: "tool-invocation", content: "", toolName: "exec", toolOutput: longOutput },
      ],
    });
    const signature = codexSubagentCardSignature(card);
    expect(signature.length).toBeLessThan(200);
    expect(signature).not.toContain(longOutput.slice(0, 32));
    expect(
      codexSubagentCardSignature(makeAgent("agent-1", { ...card, subagentName: "Ada" })),
    ).not.toBe(signature);
  });

  test("keeps identities stable across reordering and removes missing agents", () => {
    const timeline = ["item:delegating"];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const agent1 = makeAgent("agent-1");
    const agent2 = makeAgent("agent-2");
    const key1 = "subagent:id:agent-1";
    const key2 = "subagent:id:agent-2";

    reconcileCodexSubagentTimeline([agent1, agent2], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:delegating", key1, key2]);

    timeline.push("item:parent-update");
    reconcileCodexSubagentTimeline([agent2, agent1], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:delegating", key1, key2, "item:parent-update"]);
    expect(currentParts.get(key1)?.subagentId).toBe("agent-1");
    expect(currentParts.get(key2)?.subagentId).toBe("agent-2");

    reconcileCodexSubagentTimeline([agent2], timeline, currentParts, fingerprints);
    expect(timeline).toEqual(["item:delegating", key2, "item:parent-update"]);
    expect(currentParts.has(key1)).toBe(false);
    expect(fingerprints.has(key1)).toBe(false);
  });

  test("keeps duplicate anonymous rows distinct", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    reconcileCodexSubagentTimeline(
      [makeAgent(undefined), makeAgent(undefined)],
      timeline,
      currentParts,
      fingerprints,
    );
    expect(timeline).toEqual(["subagent:anonymous:0", "subagent:anonymous:1"]);
  });

  test("reconciles shifted anonymous rows by their current positional identity", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const first = makeAgent(undefined, { subagentPrompt: "First" });
    const second = makeAgent(undefined, { subagentPrompt: "Second" });

    reconcileCodexSubagentTimeline([first, second], timeline, currentParts, fingerprints);
    reconcileCodexSubagentTimeline([second], timeline, currentParts, fingerprints);

    expect(timeline).toEqual(["subagent:anonymous:0"]);
    expect(currentParts.get("subagent:anonymous:0")?.subagentPrompt).toBe("Second");
    expect(currentParts.has("subagent:anonymous:1")).toBe(false);
  });

  test("keeps duplicate identified rows distinct", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    reconcileCodexSubagentTimeline(
      [makeAgent("agent-1"), makeAgent("agent-1")],
      timeline,
      currentParts,
      fingerprints,
    );

    expect(timeline).toEqual(["subagent:id:agent-1", "subagent:id:agent-1:1"]);
    expect(currentParts.get(timeline[0]!)?.subagentId).toBe("agent-1");
    expect(currentParts.get(timeline[1]!)?.subagentId).toBe("agent-1");
  });

  test("escapes percent signs and colons in identified timeline keys", () => {
    const timeline: string[] = [];
    reconcileCodexSubagentTimeline(
      [makeAgent("agent%:one")],
      timeline,
      new Map<string, TranscriptSubagentPart>(),
      new Map<string, string>(),
    );

    expect(timeline).toEqual(["subagent:id:agent%25%3Aone"]);
  });

  test("handles unicode and delimiter characters in agent identities", () => {
    const timeline: string[] = [];
    const currentParts = new Map<string, TranscriptSubagentPart>();
    const fingerprints = new Map<string, string>();
    const id = "agent:💡\uD800";

    expect(() =>
      reconcileCodexSubagentTimeline([makeAgent(id)], timeline, currentParts, fingerprints),
    ).not.toThrow();
    expect(timeline).toHaveLength(1);
    expect(currentParts.get(timeline[0]!)?.subagentId).toBe(id);
  });
});
