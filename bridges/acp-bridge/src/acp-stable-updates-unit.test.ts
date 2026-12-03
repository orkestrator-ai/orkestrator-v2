/** Stable ACP pieces that need no agent: permission card diffs and restored compaction rows. */
import "./testing/unit-test-env.js";
import { describe, expect, test } from "bun:test";
import { normalizeBridgePart } from "./acp-persistence.js";
import { permissionDetail } from "./acp-session.js";
import { turnInterruption } from "./acp-turn-notices.js";
import { MAX_APPROVAL_DIFFS } from "./acp-transcript.js";

test("interruption identifies the closing tab, bridge cancellation, or user Stop", () => {
  expect(turnInterruption({ closing: "fenced", retryCancelledPromptSequence: 1 }, {}, 1)).toEqual({
    source: "session",
  });
  expect(turnInterruption({ systemCancelledPromptSequence: 1 }, {}, 1)).toEqual({
    source: "system",
  });
  expect(turnInterruption({ expiredRequestPromptSequence: 1 }, {}, 1)).toEqual({
    source: "system",
  });
  expect(turnInterruption({ retryCancelledPromptSequence: 1 }, {}, 1)).toEqual({ source: "user" });
  expect(turnInterruption({ systemCancelledPromptSequence: 1 }, {}, 2)).toEqual({
    source: "provider",
  });
});

describe("permission card diffs", () => {
  const diff = (oldText: string, newText: string) => ({
    type: "diff",
    path: "/work/a.ts",
    oldText,
    newText,
  });

  test("each diff item of toolCall.content is its own bounded diff", () => {
    const detail = permissionDetail({
      sessionId: "s",
      toolCall: {
        toolCallId: "t",
        title: "Edit a.ts",
        content: [
          diff("one\n", "uno\n"),
          diff("two\n", "dos\n"),
          { type: "content", content: { type: "text", text: "x" } },
        ],
      },
      options: [],
    });
    expect(detail).toMatchObject({
      kind: "file-change",
      paths: ["/work/a.ts"],
      ruleEligible: true,
    });
    const diffs = (detail as { diffs: Array<{ diff: string; filePath: string }> }).diffs;
    expect(diffs).toHaveLength(2);
    expect(diffs[0]!.diff).toContain("+uno");
    expect(diffs[1]!.diff).toContain("+dos");
    expect(diffs[0]).not.toHaveProperty("before");
  });

  test("diffs past the bound are counted, and their files still listed", () => {
    const content = Array.from({ length: MAX_APPROVAL_DIFFS + 3 }, (_, index) => ({
      ...diff("a\n", `b${index}\n`),
      path: `/work/file-${index}.ts`,
    }));
    const detail = permissionDetail({
      sessionId: "s",
      toolCall: { toolCallId: "t", kind: "edit", content },
      options: [],
    }) as { diffs: unknown[]; diffsOmitted: number; paths: string[]; pathsOmitted?: number };
    expect(detail.diffs).toHaveLength(MAX_APPROVAL_DIFFS);
    expect(detail.diffsOmitted).toBe(3);
    // Every file is named, so the card cannot approve one it never listed.
    expect(detail.pathsOmitted).toBe(3);
  });
});

describe("restored compaction rows", () => {
  test("a compaction still running when the process stopped is restored as ended", () => {
    expect(
      normalizeBridgePart(
        { type: "compaction", compactionId: "c1", content: "half", toolState: "pending" },
        0,
        "m1",
      ),
    ).toMatchObject({ type: "compaction", toolState: "failure", content: "half" });
    expect(
      normalizeBridgePart(
        { type: "compaction", compactionId: "c2", content: "done", toolState: "success" },
        0,
        "m1",
      ),
    ).toMatchObject({ toolState: "success" });
    expect(normalizeBridgePart({ type: "compaction", content: "no id" }, 0, "m1")).toBeNull();
  });
});
