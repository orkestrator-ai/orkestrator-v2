import { describe, expect, test } from "bun:test";
import {
  leadingTestListBlock,
  readTestListBlock,
  replaceTestListBlocks,
  TEST_LIST_BLOCK,
  TEST_LIST_BLOCK_EXCERPT,
} from "./test-list-block.js";

const LIST = {
  tests: [{ kind: "file", target: "src/app.test.ts", reason: "Covers the app" }],
  checks: ["bun run lint"],
  testFilesCommand: null,
  fullSuiteCommand: null,
  fullSuiteRequest: null,
  notCovered: [],
  noTestsReason: null,
};
const block = (body: string, fence = "```") => `${fence}${TEST_LIST_BLOCK}\n${body}\n${fence}`;

describe("readTestListBlock", () => {
  test("reads a list, bare or under testList", () => {
    expect(readTestListBlock(JSON.stringify(LIST)).tests).toHaveLength(1);
    expect(readTestListBlock(JSON.stringify({ testList: LIST })).checks).toEqual(["bun run lint"]);
  });

  test("throws for anything else", () => {
    for (const source of ["", "{", "null", "[]", "{}", '{"tests":{}}'])
      expect(() => readTestListBlock(source)).toThrow();
  });
});

describe("replaceTestListBlocks", () => {
  test("replaces a finished block and keeps the text around it", () => {
    expect(replaceTestListBlocks(`Fixed.\n\n${block(JSON.stringify(LIST))}\n\nBye.`)).toBe(
      `Fixed.\n\n${TEST_LIST_BLOCK_EXCERPT.read}\n\nBye.`,
    );
    expect(
      replaceTestListBlocks(`${block("{}", "~~~~").replace(/\n/g, "\r\n")}\r\n`),
    ).not.toContain("{}");
  });

  test("replaces a block the text is cut off inside", () => {
    const seen: (string | undefined)[] = [];
    const text = `Fixed.\n\n${block(JSON.stringify(LIST))}`.slice(0, 60);
    expect(
      replaceTestListBlocks(text, (source) => {
        seen.push(source);
        return "-";
      }),
    ).toBe("Fixed.\n\n-");
    expect(seen).toEqual([undefined]);
    expect(replaceTestListBlocks(`\`\`\`${TEST_LIST_BLOCK}`)).toBe(
      TEST_LIST_BLOCK_EXCERPT.unfinished,
    );
  });

  test("calls only a list that reads handed over", () => {
    const valid = block(JSON.stringify(LIST));
    expect(replaceTestListBlocks(valid)).toBe("[Test list handed over]");
    for (const body of ["", "{", '{"tests":[]}'])
      expect(replaceTestListBlocks(block(body))).toBe("[Test list could not be read]");
    // Complete JSON, but the closing fence has not come.
    expect(replaceTestListBlocks(valid.slice(0, -4))).toBe("[Test list]");
  });

  test("hands the content of each block to the replacement", () => {
    expect(
      replaceTestListBlocks(`${block("one")}\n${block("two")}`, (source) => source!.trim()),
    ).toBe("one\ntwo");
  });

  test("leaves other blocks and the bare name alone", () => {
    for (const text of [
      '```json\n{"tests":[]}\n```',
      `The \`${TEST_LIST_BLOCK}\` block`,
      `\`\`\`${TEST_LIST_BLOCK}-v2\n{}\n\`\`\``,
    ])
      expect(replaceTestListBlocks(text)).toBe(text);
  });

  test("takes a long run of unclosed openers as one block", () => {
    const text = `\`\`\`${TEST_LIST_BLOCK}\n`.repeat(20_000);
    expect(replaceTestListBlocks(text)).toBe(TEST_LIST_BLOCK_EXCERPT.unfinished);
  });
});

describe("leadingTestListBlock", () => {
  test("reads the block a text starts with, to its closing fence", () => {
    expect(leadingTestListBlock(`${block("one")}\n\n${block("two")}`)).toEqual({
      source: "one",
      closed: true,
    });
    expect(leadingTestListBlock(block("one", "~~~~").replace(/\n/g, "\r\n"))).toEqual({
      source: "one",
      closed: true,
    });
    expect(leadingTestListBlock(block(""))).toEqual({ source: "", closed: true });
  });

  test("says when the closing fence is missing", () => {
    expect(leadingTestListBlock(`\`\`\`${TEST_LIST_BLOCK}\none\ntwo`)).toEqual({
      source: "one\ntwo",
      closed: false,
    });
    expect(leadingTestListBlock(`\`\`\`${TEST_LIST_BLOCK}`)).toEqual({ source: "", closed: false });
  });

  test("is null for a text that starts with anything else", () => {
    for (const text of ["", `Fixed.\n${block("one")}`, block("one").replace("test", "TEST")])
      expect(leadingTestListBlock(text)).toBeNull();
  });
});
