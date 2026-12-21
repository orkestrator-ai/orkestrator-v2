import { describe, expect, test } from "bun:test";
import { inlineCodeSpans, parseQuestionText, questionPlainText } from "./question-text";

describe("parseQuestionText", () => {
  test("keeps Markdown other than code literal", () => {
    const text = "# Heading\n- *not* a list ![alt](https://example.com/a.png) [link](x)";
    expect(parseQuestionText(text)).toEqual([{ kind: "text", spans: [{ kind: "text", text }] }]);
  });

  test("splits text and fences, keeping the body exactly", () => {
    const body = 'for host in one two; do\n  echo "$host"\ndone';
    expect(parseQuestionText(`Run this?\n\n\`\`\`sh title="Loop"\n${body}\n\`\`\`\nThen?`)).toEqual(
      [
        { kind: "text", spans: [{ kind: "text", text: "Run this?" }] },
        {
          kind: "fence",
          source: body,
          info: { language: "sh", title: "Loop", fileHint: null },
          closed: true,
        },
        { kind: "text", spans: [{ kind: "text", text: "Then?" }] },
      ],
    );
  });

  test("tilde fences close only on a long enough tilde run", () => {
    const [, fence] = parseQuestionText("Q\n~~~~\na\n~~~\n```\nb\n~~~~");
    expect(fence).toMatchObject({ kind: "fence", source: "a\n~~~\n```\nb", closed: true });
  });

  test("an unclosed fence runs to the end and is marked open", () => {
    expect(parseQuestionText("Q\n```\nls")[1]).toMatchObject({ source: "ls", closed: false });
  });

  test("a backtick run with a backtick in its info string is not a fence", () => {
    expect(parseQuestionText("```a`b```")).toEqual([
      { kind: "text", spans: [{ kind: "code", text: "a`b" }] },
    ]);
  });

  test("an indented fence strips at most its own indentation from the body", () => {
    expect(parseQuestionText("  ```\n    x\n y\n  ```")[0]).toMatchObject({ source: "  x\ny" });
  });
});

describe("inlineCodeSpans", () => {
  test("pairs runs of the same length and leaves a stray backtick literal", () => {
    expect(inlineCodeSpans("It's `a` or ``b`c`` and a stray ` here")).toEqual([
      { kind: "text", text: "It's " },
      { kind: "code", text: "a" },
      { kind: "text", text: " or " },
      { kind: "code", text: "b`c" },
      { kind: "text", text: " and a stray ` here" },
    ]);
  });

  test("strips one padding space from each side and joins lines", () => {
    expect(inlineCodeSpans("`` `x` ``")).toEqual([{ kind: "code", text: "`x`" }]);
    expect(inlineCodeSpans("`a\nb`")).toEqual([{ kind: "code", text: "a b" }]);
  });
});

describe("questionPlainText", () => {
  test("keeps words and inline code, drops fences and their markers", () => {
    expect(questionPlainText("Run in `Terminal 1`?\n```sh\nrm -rf build\n```\nOk?", "Q")).toBe(
      "Run in Terminal 1? Ok?",
    );
  });

  test("falls back when only code is left, and bounds long text", () => {
    expect(questionPlainText("```sh\npwd\n```", "Question 2")).toBe("Question 2");
    expect(questionPlainText("word ".repeat(100), "Q", 20)).toBe("word word word word…");
  });
});
