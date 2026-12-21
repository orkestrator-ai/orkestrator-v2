import { expect, test } from "bun:test";
import { openCode2ToolPart } from "./transcript-tools.js";

test("a remote shell call becomes a part without what was typed or printed", () => {
  const input = { action: "write", id: "s", input: "marker-typed" };
  const content = [{ type: "text", text: "marker-printed" }];
  for (const state of [
    { status: "streaming", input: JSON.stringify(input) },
    { status: "running", input, content },
    { status: "completed", input, content },
    { status: "error", input, error: { message: "marker-error" } },
  ]) {
    const part = openCode2ToolPart({
      type: "tool",
      id: "c",
      name: "orkestrator_remote_shell",
      state,
    });
    expect(part).toMatchObject({ toolName: "orkestrator_remote_shell", toolUseId: "c" });
    expect(JSON.stringify(part)).not.toContain("marker");
  }
});
