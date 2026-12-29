import { describe, expect, test } from "bun:test";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { formatNotesSize, notesLength, notesSections } from "./project-notes-text";

const limit = PROJECT_NOTES_LIMITS.maxPromptBytes;

describe("notesLength", () => {
  test("says nothing until the notes are past 80% of what agents get whole", () => {
    expect(notesLength("")).toBeNull();
    expect(notesLength("x".repeat(Math.floor(limit * 0.8)))).toBeNull();
    const near = Math.floor(limit * 0.8) + 1;
    expect(notesLength("x".repeat(near))).toEqual({ bytes: near, over: 0 });
  });

  test("is over only from the first byte past the limit", () => {
    expect(notesLength("x".repeat(limit))).toEqual({ bytes: limit, over: 0 });
    expect(notesLength("x".repeat(limit + 1))).toEqual({ bytes: limit + 1, over: 1 });
  });

  test("counts UTF-8 bytes, not characters", () => {
    // Three bytes each: a third of the limit in characters already fills it.
    const text = "語".repeat(Math.floor(limit / 3) + 1);
    expect(text.length).toBeLessThan(limit);
    expect(notesLength(text)).toEqual({ bytes: text.length * 3, over: text.length * 3 - limit });
  });
});

test("a size reads in bytes only where kilobytes would round to nothing", () => {
  expect([1, 12, 1024, 9421, limit].map(formatNotesSize)).toEqual([
    "1 byte",
    "12 bytes",
    "1 KB",
    "9.2 KB",
    "32 KB",
  ]);
});

describe("notesSections", () => {
  const joined = (parts: { text: string }[]) => parts.map((part) => part.text).join("");

  test("leaves notes the parser takes whole alone", () => {
    expect(notesSections("# One\n\nTwo", 100)).toEqual([{ text: "# One\n\nTwo", formatted: true }]);
  });

  test.each(["\n", "\r\n"])("cuts long notes between blocks and loses nothing (%j)", (newline) => {
    const text = Array.from({ length: 30 }, (_, i) => `## Rule ${i}\n\nText of rule ${i}.\n\n`)
      .join("")
      .replaceAll("\n", newline);
    const parts = notesSections(text, 120, 100);
    expect(joined(parts)).toBe(text);
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.formatted).toBe(true);
      expect(part.text.length).toBeLessThanOrEqual(120);
      expect(part.text).toMatch(/^(## Rule|Text of rule)/);
    }
  });

  test.each([
    ["a code block", `\`\`\`sh\nfirst\n\n# a comment, not a heading\n\nlast\n\`\`\`\n`],
    ["a longer fence round a shorter one", "````md\n```\n\nin\n\n```\n\nstill in\n````\n"],
    ["a list with gaps", "- one\n\n- two\n\n  more of two\n\n- three\n"],
  ])("never cuts inside %s", (_name, block) => {
    const text = `Before it.\n\n${block}\nAfter it.\n`;
    // Too small for any two blocks together, so every possible cut is made.
    const parts = notesSections(text, block.length, 100);
    expect(joined(parts)).toBe(text);
    expect(parts.length).toBeGreaterThan(1);
    // A list may keep the paragraph that introduces it.
    expect(parts.some((part) => part.text.includes(block))).toBe(true);
  });

  test("shows a block too long for the parser, and the rest of very long notes, as written", () => {
    const text = `Short.\n\n${"x".repeat(50)}\n\nShort again.\n`;
    expect(notesSections(text, 20).map((part) => part.formatted)).toEqual([true, false, true]);

    const many = "A paragraph.\n\n".repeat(10);
    const capped = notesSections(many, 15, 3);
    expect(capped.map((part) => part.formatted)).toEqual([true, true, true, false]);
    expect(joined(capped)).toBe(many);
  });
});
