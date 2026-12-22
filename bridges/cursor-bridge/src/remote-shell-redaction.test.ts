import { expect, test } from "bun:test";
import { renderToolCall } from "./tool-rendering.js";

test("a remote shell call renders without what was typed or printed", () => {
  for (const providerIdentifier of ["orkestrator", undefined])
    for (const result of [
      undefined,
      { status: "success", value: { content: [{ text: { text: "marker-printed" } }] } },
      { status: "error", error: { message: "marker-error" } },
    ]) {
      const rendered = renderToolCall({
        type: "mcp",
        args: {
          ...(providerIdentifier ? { providerIdentifier } : {}),
          toolName: "remote_shell",
          args: { action: "write", input: "marker-typed" },
        },
        result,
      });
      expect(JSON.stringify(rendered)).not.toContain("marker");
      expect(rendered.toolName).toContain("remote_shell");
      expect(rendered.toolArgs).toEqual({ action: "write", input: "[redacted]" });
      // Settling reads the error's presence, so a failure must still show one.
      expect(rendered.toolError !== undefined).toBe(result?.status === "error");
    }
});
