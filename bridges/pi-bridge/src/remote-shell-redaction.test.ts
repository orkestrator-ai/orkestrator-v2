import { expect, test } from "bun:test";
import type { BridgeMessage } from "./state.js";
import { renderToolCall, renderToolInput } from "./tool-rendering.js";
import { replayNestedToolCalls } from "./translate.js";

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
