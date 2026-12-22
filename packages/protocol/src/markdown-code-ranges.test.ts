import { describe, expect, test } from "bun:test";
import { markdownCodeRanges } from "./markdown-code-ranges";

/** Each `X` marks a place to classify: true where Markdown reads it as code. */
function inCode(text: string): boolean[] {
  const ranges = markdownCodeRanges(text);
  return Array.from(text.matchAll(/X/g), ({ index }) =>
    ranges.some(([start, end]) => index >= start && index < end),
  );
}

describe("markdownCodeRanges", () => {
  test("finds fences, including inside block quotes and list items", () => {
    expect(inCode("```\nX\n```\nX")).toEqual([true, false]);
    expect(inCode("~~~~\nX\n~~~\nX\n~~~~~\nX")).toEqual([true, true, false]);
    expect(inCode("> ~~~\n> X\n> ~~~\n\nX")).toEqual([true, false]);
    expect(inCode("- ```\n  X\n  ```\n\nX")).toEqual([true, false]);
    expect(inCode("1. > ```\n   > X\n   > ```\n   X")).toEqual([true, false]);
    expect(inCode("```\r\nX\r\n```\r\nX")).toEqual([true, false]);
    // Backticks in an info string make it an inline span, not a fence.
    expect(inCode("``` a`b\nX")).toEqual([false]);
  });

  test("a fence ends with the document, or with the container holding it", () => {
    expect(inCode("```\nX")).toEqual([true]);
    expect(inCode("> ```\n> X\n\nX")).toEqual([true, false]);
    expect(inCode("- ~~~\n  X\nX")).toEqual([true, false]);
  });

  test("finds indented code, but not indented paragraph or list text", () => {
    expect(inCode("a\n\n    X\n\n    X\n\nX")).toEqual([true, true, false]);
    expect(inCode("\tX")).toEqual([true]);
    expect(inCode("a\n    X")).toEqual([false]);
    expect(inCode("- a\n\n    X\n\n      X")).toEqual([false, true]);
    expect(inCode("- \n\n    X")).toEqual([true]);
  });

  test("pairs backtick runs of equal length within one paragraph only", () => {
    expect(inCode("a `X` X ``X ` X`` X")).toEqual([true, false, true, true, false]);
    expect(inCode("a `X\nX` X")).toEqual([true, true, false]);
    for (const text of [
      "a ` b\n\nX\n\nc ` d",
      "- a ` b\n- X\n- c ` d",
      "# a ` b\nX ` c",
      "a ` b\n---\nX ` c",
      "a ` b\n> X ` c",
      "> a ` b\n\nX ` c",
    ])
      expect(inCode(text)).toEqual([false]);
    // A quote's paragraph goes on without its marker.
    expect(inCode("> a `b\nX` c")).toEqual([true]);
  });

  test("a backslash escapes a backtick outside a span and closes one inside", () => {
    expect(inCode("\\`X`")).toEqual([false]);
    expect(inCode("\\\\`X`")).toEqual([true]);
    expect(inCode("`X\\` X")).toEqual([true, false]);
  });

  test("returns ordered ranges that do not overlap", () => {
    const ranges = markdownCodeRanges("`a` b `c`\n\n    d\n\n> ```\n> e\n> ```\n\n`f`");
    expect(ranges).toHaveLength(5);
    for (let index = 1; index < ranges.length; index += 1)
      expect(ranges[index]![0]).toBeGreaterThanOrEqual(ranges[index - 1]![1]);
  });
});
