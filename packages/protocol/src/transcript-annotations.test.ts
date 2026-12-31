import { describe, expect, test } from "bun:test";
import {
  buildPromptWithTranscriptAnnotations,
  parsePromptTranscriptReferences,
  promptDraftWithAnnotations,
  stripTranscriptAnnotations,
  transcriptAnnotationsFromReferences,
} from "./transcript-annotations.js";

describe("stripTranscriptAnnotations", () => {
  test("leaves only the request text in front of an annotation block", () => {
    const prompt = buildPromptWithTranscriptAnnotations("  Review the hero frame  ", [
      { id: "design-1", text: "Frame Hero at revision 3", comment: "", source: "design" },
      { id: "excerpt-1", text: "Earlier answer", comment: "this one" },
    ]);

    expect(stripTranscriptAnnotations(prompt)).toBe("Review the hero frame");
  });

  test("returns an empty string for a prompt that is only annotations", () => {
    const prompt = buildPromptWithTranscriptAnnotations("", [
      { id: "browser-1", text: "Buy now", comment: "", source: "browser" },
    ]);

    expect(stripTranscriptAnnotations(prompt)).toBe("");
  });

  test("returns a prompt without annotations unchanged", () => {
    expect(stripTranscriptAnnotations("  Plain request\n")).toBe("  Plain request\n");
  });

  test("matches the text the transcript renders, including a malformed block", () => {
    const malformed =
      "Keep this\n\n<orkestrator_transcript_annotations>\nnot the envelope\n</orkestrator_transcript_annotations>";

    expect(stripTranscriptAnnotations(malformed)).toBe(
      parsePromptTranscriptReferences(malformed).cleanPrompt,
    );
    expect(stripTranscriptAnnotations(malformed)).toBe(malformed);
  });
});

describe("restoring annotations from a sent prompt", () => {
  const annotations = [
    { id: "a", text: "First <passage>", comment: "Too slow" },
    { id: "b", text: "Frame: Hero", comment: "", source: "design" as const },
  ];
  const prompt = buildPromptWithTranscriptAnnotations("Fix both", annotations);

  test("building the envelope again from its references is exact", () => {
    const { cleanPrompt, references } = parsePromptTranscriptReferences(prompt);
    expect(
      buildPromptWithTranscriptAnnotations(
        cleanPrompt,
        transcriptAnnotationsFromReferences(references, "quote"),
      ),
    ).toBe(prompt);
  });

  test("a draft holds the words and the quotes apart", () => {
    const draft = promptDraftWithAnnotations(prompt);
    expect(draft.text).toBe("Fix both");
    expect(draft.annotations.map(({ text, comment }) => [text, comment])).toEqual([
      ["First <passage>", "Too slow"],
      ["Frame: Hero", ""],
    ]);
    expect(buildPromptWithTranscriptAnnotations(draft.text, draft.annotations)).toBe(prompt);
  });

  test("a prompt a draft could not send again is kept whole", () => {
    const browser = buildPromptWithTranscriptAnnotations("Fix", [
      { id: "p", text: "Save", comment: "page note", source: "browser" },
    ]);
    expect(promptDraftWithAnnotations(browser)).toEqual({ text: browser, annotations: [] });
    expect(promptDraftWithAnnotations("  Plain ")).toEqual({ text: "  Plain ", annotations: [] });
  });
});
