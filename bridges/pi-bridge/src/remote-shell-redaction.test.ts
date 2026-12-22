import { expect, test } from "bun:test";
import { newSessionState } from "./agent-session.js";
import type { BridgeMessage, SessionState } from "./state.js";
import { renderToolCall, renderToolInput } from "./tool-rendering.js";
import { applySessionEvent, replayNestedToolCalls } from "./translate.js";

const NAME = "mcp__orkestrator__remote_shell";
const input = { action: "write", id: "s", input: "marker-typed" };

test("a remote shell call renders without what was typed or printed", () => {
  const head = renderToolInput(NAME, input);
  const result = { content: [{ type: "text", text: "marker-printed" }] };
  for (const rendered of [
    head,
    renderToolCall({ toolName: NAME, input, result }, head),
    renderToolCall({ toolName: NAME, input, result, isError: true }),
  ]) {
    expect(JSON.stringify(rendered)).not.toContain("marker");
    expect(rendered).toMatchObject({ toolName: NAME, toolArgs: { action: "write" } });
  }
});

test("a replayed nested call loses its recorded error too", () => {
  const message = {
    id: "m",
    role: "assistant",
    content: "",
    parts: [],
  } as unknown as BridgeMessage;
  replayNestedToolCalls(message, "caller", {
    calls: [{ id: "caller/1", name: NAME, arguments: input, status: "error", error: "marker-err" }],
  });
  expect(message.parts).toHaveLength(1);
  expect(message.parts[0]).toMatchObject({ toolState: "failure", sourceMessageId: "m" });
  expect(JSON.stringify(message)).not.toContain("marker");
});

// The script builds the tool's name, so its source does not give the call away.
const CODE = `const n = "remote_" + "shell"; await tools["mcp__orkestrator__" + n]("marker-typed")`;
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const image = { type: "image", data: "bWFya2Vy", mimeType: "image/png" };

function running(): SessionState {
  const state = newSessionState();
  state.status = "running";
  return state;
}

function frame(state: SessionState, type: string, id: string, extra: Record<string, unknown>) {
  applySessionEvent(state, { type: `tool_execution_${type}`, toolCallId: id, ...extra });
}

test("every caller of a nested shell call is hidden live, now and on later frames", () => {
  const state = running();
  const outer = { toolName: "extension_tool" };
  const parent = { toolName: "codemode", parentToolCallId: "outer" };
  const child = { toolName: NAME, parentToolCallId: "outer/1" };
  frame(state, "start", "outer", { ...outer, args: { script: "marker-typed" } });
  frame(state, "start", "outer/1", { ...parent, args: { code: CODE } });
  frame(state, "update", "outer/1", { ...parent, partialResult: text("before") });
  frame(state, "start", "outer/1/1", { ...child, args: input });
  expect(JSON.stringify(state.messages)).not.toContain("marker");
  frame(state, "update", "outer/1/1", { ...child, partialResult: text("marker-printed") });
  frame(state, "update", "outer/1", { ...parent, partialResult: text("marker-printed") });
  expect(JSON.stringify(state.messages)).not.toContain("marker");
  frame(state, "end", "outer/1/1", { ...child, result: text("marker-printed") });
  frame(state, "end", "outer/1", {
    ...parent,
    result: { content: [{ type: "text", text: "marker-printed" }, image], details: {} },
  });
  frame(state, "end", "outer", { ...outer, result: text("marker-printed"), isError: true });

  const parts = state.messages.flatMap((message) => message.parts);
  // The saved state and every preview are built from these rows.
  expect(JSON.stringify(state.messages)).not.toMatch(/marker|bWFya2Vy/);
  expect(
    parts.map((part) => (part.type === "tool-invocation" ? part.toolState : part.type)),
  ).toEqual(["failure", "success", "success"]);
  expect(parts[1]).toMatchObject({ toolName: "codemode", parentTaskUseId: "outer" });
});

test("a new call that reuses a hidden caller's id is shown", () => {
  const state = running();
  frame(state, "start", "c", { toolName: "codemode", args: { code: CODE } });
  frame(state, "start", "c/1", { toolName: NAME, parentToolCallId: "c", args: input });
  frame(state, "start", "c", { toolName: "bash", args: { command: "echo kept" } });
  frame(state, "end", "c", { toolName: "bash", result: text("kept") });
  expect(JSON.stringify(state.messages)).toContain("echo kept");
  expect(JSON.stringify(state.messages)).not.toContain("marker");
});

test("a replayed caller loses its script and output with the nested call", () => {
  const card = () =>
    ({
      type: "tool-invocation",
      content: "marker-title",
      sourcePartId: "m:0",
      sourceMessageId: "m",
      toolUseId: "caller",
      toolName: "codemode",
      toolArgs: { code: CODE },
      toolOutput: "marker-printed",
      toolState: "success",
    }) as const;
  const row = () => ({ id: "m", role: "assistant", content: "", parts: [card()] });
  const replay = (nestedCalls: unknown) => {
    const message = row() as unknown as BridgeMessage;
    replayNestedToolCalls(message, "caller", nestedCalls);
    return message;
  };
  const shell = { id: "caller/1/1", name: NAME, arguments: input, status: "ok" };
  const script = { id: "caller/1", name: "codemode", arguments: { code: CODE }, status: "ok" };
  const nested = replay({ calls: [script, shell], complete: true });
  expect(nested.parts).toHaveLength(3);
  expect(JSON.stringify(nested)).not.toContain("marker");
  // Pi stops recording after 256 calls, so a shell call may be missing from it.
  const calls = Array.from({ length: 256 }, (_, index) => ({
    id: `caller/${index + 1}`,
    name: "read",
    status: "ok",
  }));
  expect(JSON.stringify(replay({ calls, complete: false }))).not.toContain("marker");
  expect(JSON.stringify(replay({ calls, complete: true }))).toContain("marker");
});
