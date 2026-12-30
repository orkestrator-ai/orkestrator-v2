import { describe, expect, test } from "bun:test";
import {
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
      `Fixed.\n\n${TEST_LIST_BLOCK_EXCERPT}\n\nBye.`,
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
    expect(replaceTestListBlocks(`\`\`\`${TEST_LIST_BLOCK}`)).toBe(TEST_LIST_BLOCK_EXCERPT);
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
    expect(replaceTestListBlocks(text)).toBe(TEST_LIST_BLOCK_EXCERPT);
  });
});
