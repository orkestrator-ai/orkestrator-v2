import { describe, expect, test } from "bun:test";
import type { PublicTranscriptMessage } from "../public-api-resources.js";
import {
  TRANSCRIPT_AFTER_CURSOR_MAX_CHARS,
  TRANSCRIPT_AFTER_HELD_ROWS,
  decodeTranscriptAfterCursor,
  encodeTranscriptAfterCursor,
  transcriptAfterDelta,
} from "./public-transcript-after.js";

function message(id: string, text = `text ${id}`): PublicTranscriptMessage {
  return { id, role: "assistant", createdAt: null, text, textTruncated: false, parts: [] };
}

function rows(count: number, from = 0): PublicTranscriptMessage[] {
  return Array.from({ length: count }, (_, index) => message(`m${from + index}`));
}

function delta(
  held: PublicTranscriptMessage[],
  window: PublicTranscriptMessage[],
  { session = "s", epoch = "e" }: { session?: string; epoch?: string } = {},
) {
  const cursor = decodeTranscriptAfterCursor(encodeTranscriptAfterCursor("s", "e", held)!);
  expect(cursor).toBeDefined();
  return transcriptAfterDelta(cursor!, session, epoch, window);
}

const ids = (result: ReturnType<typeof transcriptAfterDelta>) =>
  result.kind === "after" ? result.messages.map((row) => row.id) : result.kind;

describe("transcript after cursor", () => {
  test("new rows after the anchor, nothing when nothing moved", () => {
    const held = rows(5);
    expect(ids(delta(held, held))).toEqual([]);
    expect(ids(delta(held, [...held, ...rows(2, 5)]))).toEqual(["m5", "m6"]);
  });

  test("a revised held row comes back in window order, before the new ones", () => {
    const held = rows(4);
    const window = [...held, ...rows(1, 4)];
    window[2] = message("m2", "finished");
    window[3] = { ...window[3]!, parts: [{ type: "tool-call", status: "completed" }] };
    expect(ids(delta(held, window))).toEqual(["m2", "m3", "m4"]);
  });

  test("the window may slide past held rows that are not the anchor", () => {
    const held = rows(10);
    const window = [...held.slice(6), ...rows(3, 10)];
    expect(ids(delta(held, window))).toEqual(["m10", "m11", "m12"]);
  });

  test("reports revisions only within the newest held rows", () => {
    const held = rows(TRANSCRIPT_AFTER_HELD_ROWS + 5);
    const window = [...held];
    window[0] = message("m0", "edited long ago");
    window[5] = message("m5", "edited within the held rows");
    expect(ids(delta(held, window))).toEqual(["m5"]);
  });

  test("another session or epoch, or an anchor outside the window, is a reset", () => {
    const held = rows(3);
    expect(ids(delta(held, held, { session: "other" }))).toBe("reset");
    expect(ids(delta(held, held, { epoch: "rewound" }))).toBe("reset");
    expect(ids(delta(held, rows(3, 50)))).toBe("reset");
    expect(ids(delta(held, held.slice(0, 2)))).toBe("reset");
  });

  test("the cursor is bounded, content-free and strict", () => {
    expect(encodeTranscriptAfterCursor("s", "e", [])).toBeUndefined();
    const longest = encodeTranscriptAfterCursor(
      "s",
      "e",
      rows(100).map((row) => ({ ...row, text: "secret ".repeat(1_000) })),
    )!;
    expect(longest.length).toBeLessThanOrEqual(TRANSCRIPT_AFTER_CURSOR_MAX_CHARS);
    expect(TRANSCRIPT_AFTER_CURSOR_MAX_CHARS).toBeLessThanOrEqual(512);
    expect(Buffer.from(longest.slice(4), "base64url").toString("latin1")).not.toContain("secret");
    expect(decodeTranscriptAfterCursor(longest)?.held).toHaveLength(TRANSCRIPT_AFTER_HELD_ROWS);
    for (const invalid of [
      "",
      "ta1.",
      "ta2.AAAAAAAAAAAAAAAAAAAAAAAA",
      "ta1.AAAA",
      "ta1.!!!!!!!!!!!!!!!!",
      `${longest}AAAAAAAA`,
    ]) {
      expect(decodeTranscriptAfterCursor(invalid)).toBeUndefined();
    }
  });
});
