import { describe, expect, test } from "bun:test";
import { summarizeChildTranscriptRecords, type TranscriptRecord } from "./subagent-transcript.js";
import { applyCodexCollabStateToSubagentParts } from "./codex-collaboration.js";

/**
 * A sub-agent card keeps a child's hidden or blocked reply out too: its
 * rollout records the reply as an `agent_message` event and a final
 * `response_item`, and the moderation on the `AgentMessage` turn item, in any
 * order.
 */
const SECRET = "the child's moderated reply";
const BLOCK = {
  moderated: true,
  display: { mode: "block", version: 1, reason: { kind: "cyber" } },
};
const NOTICE = "This reply was blocked by the provider. (cyber)";

const agentMessageEvent: TranscriptRecord = {
  type: "event_msg",
  payload: { type: "agent_message", message: SECRET, phase: "final_answer" },
};
const finalResponse: TranscriptRecord = {
  type: "response_item",
  payload: {
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: SECRET }],
  },
};
const moderatedItem: TranscriptRecord = {
  type: "event_msg",
  payload: {
    type: "item_completed",
    item: {
      type: "AgentMessage",
      id: "m1",
      content: [{ type: "Text", text: SECRET }],
      moderation: BLOCK,
    },
  },
};

describe("moderated replies in a sub-agent transcript", () => {
  for (const [name, records] of [
    ["the item after both copies", [agentMessageEvent, finalResponse, moderatedItem]],
    ["the item before both copies", [moderatedItem, agentMessageEvent, finalResponse]],
    ["the item between the copies", [agentMessageEvent, moderatedItem, finalResponse]],
  ] as const) {
    test(`${name}: one notice, no text`, () => {
      const summary = summarizeChildTranscriptRecords(records);
      expect(JSON.stringify(summary)).not.toContain(SECRET);
      expect(summary.actions).toEqual([
        { type: "text", content: NOTICE, moderation: { mode: "block", reason: "cyber" } },
      ]);
    });
  }

  test("an unmoderated reply is unchanged", () => {
    const summary = summarizeChildTranscriptRecords([agentMessageEvent, finalResponse]);
    expect(summary.actions).toEqual([{ type: "text", content: SECRET }]);
  });

  test("the collab state's final message does not bring a moderated reply back", () => {
    const actions = summarizeChildTranscriptRecords([moderatedItem, agentMessageEvent]).actions;
    const wait = {
      id: "wait-1",
      type: "collab_tool_call",
      tool: "wait",
      receiver_thread_ids: ["agent-1"],
      agents_states: { "agent-1": { status: "completed", message: SECRET } },
      status: "completed",
    };
    const part = (subagentActions: typeof actions) => ({
      type: "subagent" as const,
      content: "agent",
      subagentId: "agent-1",
      subagentActions,
      subagentActionCount: 0,
      toolState: "success" as const,
    });
    const [moderated] = applyCodexCollabStateToSubagentParts([part(actions)], [wait]);
    expect(JSON.stringify(moderated)).not.toContain(SECRET);
    // Without a moderated reply the collab message still fills in.
    const [plain] = applyCodexCollabStateToSubagentParts([part([])], [wait]);
    expect(plain?.subagentActions).toEqual([{ type: "text", content: SECRET }]);
  });
});
