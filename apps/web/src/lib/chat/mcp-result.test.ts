import { describe, expect, test } from "bun:test";
import { mcpResult } from "./mcp-result";

const value = { ticket: { id: "uuid-1" } };
const text = (payload: unknown) => [{ type: "text", text: JSON.stringify(payload) }];

describe("mcpResult", () => {
  test("unwraps each provider's wrapping of the tool's own object", () => {
    expect(mcpResult(JSON.stringify(value))).toEqual(value);
    expect(mcpResult(JSON.stringify(text(value)))).toEqual(value);
    expect(mcpResult(JSON.stringify({ content: text(value) }))).toEqual(value);
    expect(mcpResult(JSON.stringify({ structuredContent: value, content: text({}) }))).toEqual(
      value,
    );
  });

  test("rejects an error envelope however it is wrapped", () => {
    expect(mcpResult(JSON.stringify({ isError: true, structuredContent: value }))).toBe(null);
    expect(mcpResult(JSON.stringify({ isError: true, content: text(value) }))).toBe(null);
    expect(mcpResult(JSON.stringify(text({ isError: true, content: text(value) })))).toBe(null);
  });

  test("returns null for missing or unparseable output", () => {
    expect(mcpResult(undefined)).toBe(null);
    expect(mcpResult("")).toBe(null);
    expect(mcpResult('{"ticket":')).toBe(null);
  });
});
