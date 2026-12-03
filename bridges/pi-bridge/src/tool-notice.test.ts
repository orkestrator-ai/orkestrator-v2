import { describe, expect, test } from "bun:test";
import { renderToolCall } from "./tool-rendering.js";

describe("tool result notices (Pi 1.6 details)", () => {
  test("a truncated bash run whose full output could not be saved says so once, bounded", () => {
    const text =
      "line 1\nline 2\n\n[Showing lines 1-2 of 9000. Could not save the full output: ENOSPC: no space left on device]";
    const rendered = renderToolCall({
      toolName: "bash",
      input: { command: "make" },
      result: {
        content: [{ type: "text", text }],
        details: {
          truncation: { truncated: true },
          fullOutputError: "ENOSPC: no space left on device\nsecond line dropped",
        },
      },
    });
    expect(rendered.toolNotice).toBe(
      "The full output could not be saved: ENOSPC: no space left on device",
    );
    // Pi's own text already says it, so the card text is left as Pi wrote it.
    expect(rendered.toolOutput).toBe(text);

    const long = renderToolCall({
      toolName: "bash",
      input: { command: "make" },
      isError: true,
      result: {
        content: [{ type: "text", text: "boom\n\nCommand exited with code 2" }],
        details: { fullOutputError: "x".repeat(5_000) },
      },
    });
    expect(long.toolNotice!.length).toBeLessThanOrEqual(300);
    expect(long.toolError).toEndWith(long.toolNotice!);
  });

  test("a read image the model cannot see gets a status line on the card", () => {
    const rendered = renderToolCall({
      toolName: "read",
      input: { path: "shot.png" },
      result: {
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "aGk=", mimeType: "image/png" },
        ],
        details: { imageUnsupportedByModel: "text-only-1" },
      },
    });
    expect(rendered.toolNotice).toBe(
      "text-only-1 cannot see images; the model was sent a placeholder instead.",
    );
    expect(rendered.toolOutput).toBe(`Read image file [image/png]\n\n${rendered.toolNotice}`);
  });

  test("other tools and malformed details carry no notice", () => {
    expect(
      renderToolCall({
        toolName: "edit",
        input: {},
        result: { content: [], details: { imageUnsupportedByModel: "m" } },
      }).toolNotice,
    ).toBeUndefined();
    expect(
      renderToolCall({
        toolName: "bash",
        input: {},
        result: { content: [], details: { fullOutputError: 5 } },
      }).toolNotice,
    ).toBeUndefined();
  });
});
