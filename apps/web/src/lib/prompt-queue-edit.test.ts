import { describe, expect, test } from "bun:test";
import { designAgentInstructions } from "@orkestrator/protocol/design-operations";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { insertUserCommandContext } from "@orkestrator/protocol/user-commands";
import { buildNativeComposerPrompt } from "@/lib/chat/design-opening-context";
import {
  buildPromptWithTranscriptAnnotations,
  parsePromptTranscriptReferences,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";
import {
  queuedPromptEditCommit,
  queuedPromptEditEmpty,
  queuedPromptEditSource,
  queuedPromptEditStates,
} from "./prompt-queue-edit";

const file = { type: "file" as const, path: "/workspace/a.txt", filename: "a.txt" };
const image = { type: "image" as const, path: "/workspace/b.png", filename: "b.png" };

describe("queued prompt edit text", () => {
  test("hides a path-reference block that names exactly the attachments, and rebuilds it", () => {
    const stored = {
      id: "m",
      text: buildInitialPromptWithAttachmentReferences("Look at these", [
        { name: "a.txt", path: file.path },
        { name: "b.png", path: image.path },
      ]),
      attachments: [file, image],
    };
    const source = queuedPromptEditSource(stored);
    expect(source).toEqual({
      text: "Look at these",
      attachments: [file, image],
      referencesStripped: true,
      quotes: [],
      guidance: { before: "", after: "" },
    });

    const commit = queuedPromptEditCommit(source, "Look at this one", [image]);
    expect(commit).toEqual({
      text: buildInitialPromptWithAttachmentReferences("Look at this one", [
        { name: "b.png", path: image.path },
      ]),
      attachments: [image],
    });
    // Removing the last file removes the block with it.
    expect(queuedPromptEditCommit(source, "Just text", [])).toEqual({
      text: "Just text",
      attachments: [],
    });
  });

  test("leaves text alone when there is no block to hide", () => {
    const source = queuedPromptEditSource({ id: "m", text: "plain", attachments: [image] });
    expect(source.referencesStripped).toBe(false);
    expect(queuedPromptEditCommit(source, "plain, edited", [image])).toEqual({
      text: "plain, edited",
      attachments: [image],
    });
  });

  test("drops malformed stored attachments", () => {
    expect(
      queuedPromptEditSource({
        id: "m",
        text: "x",
        attachments: [file, { type: "file" }, { type: "video", path: "/v" }, null],
      }).attachments,
    ).toEqual([file]);
  });

  test("a prompt with no text and no files is empty", () => {
    expect(queuedPromptEditEmpty("  ", [])).toBe(true);
    expect(queuedPromptEditEmpty("", [file])).toBe(false);
    expect(queuedPromptEditEmpty("x", [])).toBe(false);
  });
});

describe("queued prompt edit with quotes and guidance", () => {
  const quotes: TranscriptAnnotation[] = [
    { id: "a", text: "First <passage>", comment: "Too slow" },
    { id: "b", text: "Second", comment: "" },
    { id: "c", text: "Page text", comment: "Page note", source: "browser" },
  ];
  const withQuotes = (prompt: string) => buildPromptWithTranscriptAnnotations(prompt, quotes);
  const files = [{ name: "a.txt", path: file.path }];
  const guidance = designAgentInstructions("cv_1");
  const commands = "<orkestrator-user-commands>\n{}\n</orkestrator-user-commands>\n\n";

  test.each([
    ["quotes only", withQuotes(""), "", []],
    ["text and quotes", withQuotes("Fix both\n\n\nplease"), "Fix both\n\n\nplease", []],
    [
      "text, a file and quotes",
      withQuotes(buildInitialPromptWithAttachmentReferences("Fix both", files)),
      "Fix both",
      [file],
    ],
    ["leading guidance", `${guidance}\n\n${withQuotes("Mock it up")}`, "Mock it up", []],
    ["guidance and quotes alone", `${guidance}\n\n${withQuotes("")}`, "", []],
    [
      "guidance on both sides",
      `${guidance}\n\nGo\n\n\nnow\n\n${wrapSystemInstructions("Edit files")}`,
      "Go\n\n\nnow",
      [],
    ],
    ["command context", insertUserCommandContext("Why?", commands), "Why?", []],
  ])("%s: the editor shows only the words, and an unedited commit is exact", (...row) => {
    const [, text, words, attachments] = row;
    const source = queuedPromptEditSource({ id: "m", text, attachments });
    expect(source.text).toBe(words);
    expect(
      queuedPromptEditCommit(source, source.text, source.attachments, source.quotes).text,
    ).toBe(text);
  });

  test("an edit changes the words and keeps every quote with its comment", () => {
    const source = queuedPromptEditSource({ id: "m", text: withQuotes("Old") });
    const sent = queuedPromptEditCommit(source, "New", [], source.quotes).text;
    expect(sent).toBe(withQuotes("New"));
    expect(parsePromptTranscriptReferences(sent).references).toHaveLength(3);
  });

  test("a word that also occurs in the guidance is still told apart from it", () => {
    const source = queuedPromptEditSource({ id: "m", text: `${guidance}\n\ncanvas` });
    expect(source.text).toBe("canvas");
    expect(queuedPromptEditCommit(source, "frame", []).text).toBe(`${guidance}\n\nframe`);
  });

  test("removing a quote leaves only the others", () => {
    const source = queuedPromptEditSource({ id: "m", text: withQuotes("Fix") });
    const kept = source.quotes.slice(1);
    expect(queuedPromptEditCommit(source, "Fix", [], kept).text).toBe(
      buildPromptWithTranscriptAnnotations("Fix", quotes.slice(1)),
    );
    expect(queuedPromptEditCommit(source, "Fix", [], []).text).toBe("Fix");
  });

  describe("a design reference and the canvas instructions it brought", () => {
    const starter: TranscriptAnnotation = {
      id: "tab-design-context",
      source: "design",
      text: 'Design workspace\nCanvas: "Checkout"\nCanvas ID: cv_1',
      comment: "",
    };
    const other: TranscriptAnnotation = { id: "o", text: "Passage", comment: "Keep this" };
    const prompt = buildNativeComposerPrompt("Mock it up", "tab", [starter, other]);

    test("removing the reference removes its instructions and nothing else", () => {
      const text = insertUserCommandContext(prompt, commands);
      const source = queuedPromptEditSource({ id: "m", text });
      expect(source.text).toBe("Mock it up");
      const sent = queuedPromptEditCommit(source, "Fix the tests", [], source.quotes.slice(1)).text;
      expect(sent).not.toContain("cv_1");
      expect(sent).toBe(
        insertUserCommandContext(
          buildPromptWithTranscriptAnnotations("Fix the tests", [other]),
          commands,
        ),
      );
    });

    test("removing another quote keeps them", () => {
      const source = queuedPromptEditSource({ id: "m", text: prompt });
      expect(queuedPromptEditCommit(source, "New", [], source.quotes.slice(0, 1)).text).toBe(
        buildNativeComposerPrompt("New", "tab", [starter]),
      );
    });

    test("instructions worded by an earlier version still go with their reference", () => {
      const text = prompt.replace("Use capture_frame to review", "Use capture to review");
      expect(text).not.toBe(prompt);
      const source = queuedPromptEditSource({ id: "m", text });
      expect(queuedPromptEditCommit(source, "New", [], []).text).toBe("New");
    });
  });

  test("a hand-written tag stays in the editor", () => {
    const typed = "<orkestrator_transcript_annotations>mine</orkestrator_transcript_annotations>";
    const source = queuedPromptEditSource({ id: "m", text: typed });
    expect(source).toMatchObject({ text: typed, quotes: [] });
  });

  test("a quote alone is something to send", () => {
    expect(queuedPromptEditEmpty("", [], quotes)).toBe(false);
  });
});

describe("queued prompt edit states", () => {
  const now = Date.parse("2026-11-19T12:00:00.000Z");
  const live = new Date(now + 30_000).toISOString();
  const expired = new Date(now - 1).toISOString();

  test("tells this client's edit from another's, and a live one from an unfinished one", () => {
    const states = queuedPromptEditStates(
      [
        { messageId: "mine", leaseId: "lease-mine", expiresAt: live },
        { messageId: "theirs", leaseId: "lease-theirs", expiresAt: live },
        { messageId: "left", leaseId: "lease-left", expiresAt: expired },
      ],
      "lease-mine",
      now,
    );
    expect(Object.fromEntries(states)).toEqual({
      mine: "local",
      theirs: "elsewhere",
      left: "review",
    });
  });

  test("no editing list means no states", () => {
    expect(queuedPromptEditStates(undefined, undefined, now).size).toBe(0);
  });
});
