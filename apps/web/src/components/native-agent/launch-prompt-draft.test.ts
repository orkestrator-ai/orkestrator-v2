import { describe, expect, test } from "bun:test";
import type { FileMention } from "@/types";
import { firstPromptFromDraft, launchPromptOwnsDraft } from "./launch-prompt-draft";

const tabId = "tab-1";
const serialize = (text: string, mentions: FileMention[]) =>
  mentions.reduce(
    (result, mention) =>
      result.replaceAll(`@${mention.filename}`, `[@${mention.filename}](${mention.relativePath})`),
    text,
  );
const empty = { text: "", mentions: [], attachments: [], annotations: [] };
const notes: FileMention = { id: "notes", filename: "notes.ts", relativePath: "src/notes.ts" };
const image = { id: "image", type: "image" as const, path: "/tmp/a.png", name: "a.png" };
const note = { id: "note", text: "Selected line", comment: "Explain this line" };

describe("launchPromptOwnsDraft", () => {
  const launch = (text: string) => ({ text, requestId: "launch-1" });

  test("a different message typed while the launch waited is not the launch's", () => {
    expect(
      launchPromptOwnsDraft(
        { ...empty, text: "Something else" },
        launch("Fix the crash"),
        tabId,
        serialize,
      ),
    ).toBe(false);
  });

  test("a draft holding nothing typed is the launch's, seeded images included", () => {
    expect(launchPromptOwnsDraft(empty, launch("Fix the crash"), tabId, serialize)).toBe(true);
    expect(
      launchPromptOwnsDraft(
        { ...empty, attachments: [image] },
        launch("Fix the crash"),
        tabId,
        serialize,
      ),
    ).toBe(true);
  });

  test("a note with no text is the user's, since a launch prompt never sends it", () => {
    expect(
      launchPromptOwnsDraft(
        { ...empty, annotations: [note] },
        launch("Fix the crash"),
        tabId,
        serialize,
      ),
    ).toBe(false);
  });

  test("a draft already carrying the launch's request id is the launch's", () => {
    expect(
      launchPromptOwnsDraft(
        { ...empty, text: "Restored after a failed send", requestId: "launch-1" },
        launch("Fix the crash"),
        tabId,
        serialize,
      ),
    ).toBe(true);
  });

  test("a different dispatch keeps ownership even when the draft text matches the launch", () => {
    expect(
      launchPromptOwnsDraft(
        { ...empty, text: "Fix the crash", requestId: "another-dispatch" },
        launch("Fix the crash"),
        tabId,
        serialize,
      ),
    ).toBe(false);
  });

  test("the whole draft the unassigned composer built the launch from is the launch's", () => {
    const draft = {
      text: "Read @notes.ts",
      mentions: [notes],
      attachments: [image],
      annotations: [note],
    };
    const built = firstPromptFromDraft(draft, tabId, serialize);
    expect(built).toContain("src/notes.ts");
    expect(built).toContain("Explain this line");
    expect(launchPromptOwnsDraft(draft, launch(built), tabId, serialize)).toBe(true);
    expect(
      launchPromptOwnsDraft(
        { ...draft, text: "Read @notes.ts again" },
        launch(built),
        tabId,
        serialize,
      ),
    ).toBe(false);
  });
});
