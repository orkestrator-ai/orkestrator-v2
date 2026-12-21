import { describe, expect, test } from "bun:test";
import type { FileMention } from "@/types";
import { fileMentionToken, mentionOccurrences } from "./mention-occurrences";

/** A project chip from a draft saved before occurrences carried an offset. */
function legacyProject(id: string, filename: string, key: string): FileMention {
  return {
    id,
    filename,
    relativePath: "",
    project: { key, name: filename, machines: [{ nodeId: "bk_a", name: "Alpha" }] },
  };
}

const spans = (text: string, mentions: FileMention[]) =>
  mentionOccurrences(text, mentions, fileMentionToken).map(({ start, mention }) => [
    start,
    mention.id,
  ]);

describe("legacy offset-less project mentions", () => {
  test("recover one standalone token", () => {
    expect(spans("Ask @Tools today", [legacyProject("p", "Tools", "k1")])).toEqual([[4, "p"]]);
  });

  test("skip a token embedded in a longer word", () => {
    expect(spans("Ask @Toolsmith", [legacyProject("p", "Tools", "k1")])).toEqual([]);
  });

  test("skip a token that appears twice", () => {
    expect(spans("@Tools and @Tools", [legacyProject("p", "Tools", "k1")])).toEqual([]);
  });

  test("skip a token two saved mentions share", () => {
    expect(
      spans("Ask @Tools", [legacyProject("p", "Tools", "k1"), legacyProject("q", "Tools", "k2")]),
    ).toEqual([]);
  });

  test("keep an anchored mention and recover a different legacy token beside it", () => {
    const anchored = { ...legacyProject("a", "Game", "k3"), start: 0 };
    expect(spans("@Game @Tools", [anchored, legacyProject("p", "Tools", "k1")])).toEqual([
      [0, "a"],
      [6, "p"],
    ]);
  });
});
