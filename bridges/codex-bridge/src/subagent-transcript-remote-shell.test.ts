import { expect, test } from "bun:test";
import { summarizeChildTranscriptRecords, type TranscriptRecord } from "./subagent-transcript.js";

/** A sub-agent card shows its child's cells, and never the shell calls they make. */
const response = (payload: Record<string, unknown>): TranscriptRecord => ({
  type: "response_item",
  payload,
});
const cell = (id: string): TranscriptRecord =>
  response({
    type: "custom_tool_call",
    call_id: id,
    name: "exec",
    input: 'tools["mcp__orkestrator__remote_" + "shell"]({ input: "marker-typed" })',
    status: "completed",
  });
const output = (id: string, text: string): TranscriptRecord =>
  response({
    type: "custom_tool_call_output",
    call_id: id,
    output: [{ type: "input_text", text }],
  });
const shellCall: TranscriptRecord = {
  type: "event_msg",
  payload: {
    type: "item_completed",
    item: { type: "McpToolCall", id: "i", server: "orkestrator", tool: "remote_shell" },
  },
};

test("a child's cell that called the shell keeps neither source nor output", () => {
  const summary = summarizeChildTranscriptRecords([
    cell("c-1"),
    shellCall,
    output("c-1", "marker-printed"),
  ]);
  expect(summary.actions).toHaveLength(1);
  expect(summary.actions[0]).toMatchObject({ toolName: "exec", toolState: "success" });
  expect(JSON.stringify(summary)).not.toContain("marker");
});

test("a child's cell that went on running is hidden with the wait that ended it", () => {
  const wait = response({
    type: "function_call",
    call_id: "w-1",
    name: "wait",
    arguments: JSON.stringify({ cell_id: "9" }),
  });
  const summary = summarizeChildTranscriptRecords([
    cell("c-1"),
    output("c-1", "Script running with cell ID 9"),
    wait,
    shellCall,
    response({ type: "function_call_output", call_id: "w-1", output: "marker-printed" }),
  ]);
  expect(summary.actions.map((action) => action.toolName)).toEqual(["exec", "wait"]);
  expect(JSON.stringify(summary)).not.toContain("marker");
});
