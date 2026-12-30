/**
 * The code block an agent ends a message with to hand over the tests a change
 * needs (`docs/architecture/test-step.md`): its info string, how its content
 * is read, and how a plain-text excerpt of such a message leaves the JSON out.
 *
 * The backend asks for the block and reads it, the transcript shows it. Both
 * take the name and the reading from here, so a list the transcript shows as
 * handed over is one the backend can read.
 *
 * Browser-safe.
 */
import { parseSubmittedTestList, type SubmittedTestList } from "./change-tests.js";

/** Info string of the code block. */
export const TEST_LIST_BLOCK = "orkestrator-test-list";

/** What an excerpt says in place of the block. Only a list that reads is called handed over. */
export const TEST_LIST_BLOCK_EXCERPT = {
  read: "[Test list handed over]",
  unreadable: "[Test list could not be read]",
  /** The text ends inside the block: still being written, cut off, or cut for the excerpt. */
  unfinished: "[Test list]",
} as const;

/** Reads the block's content, or throws with what is wrong with it. */
export function readTestListBlock(source: string): SubmittedTestList {
  const value: unknown = JSON.parse(source);
  return parseSubmittedTestList(
    typeof value === "object" && value !== null && "testList" in value ? value.testList : value,
  );
}

/** The block up to its closing fence, or to the end of a text cut off inside it. */
const BLOCK_PATTERN = `^[ \\t]*(\`{3,}|~{3,})[ \\t]*${TEST_LIST_BLOCK}(?![^\\s])[^\\n]*(?:\\n([\\s\\S]*?)^[ \\t]*\\1[ \\t]*\\r?$|[\\s\\S]*)`;
const BLOCK = new RegExp(BLOCK_PATTERN, "gm");
const LEADING_BLOCK = new RegExp(BLOCK_PATTERN, "my");

export interface TestListBlockText {
  /** The block's content, to its closing fence or to the end of the text. */
  source: string;
  /** Whether its closing fence is there. */
  closed: boolean;
}

/** The block that `text` starts with, or null when it starts with anything else. */
export function leadingTestListBlock(text: string): TestListBlockText | null {
  LEADING_BLOCK.lastIndex = 0;
  const match = LEADING_BLOCK.exec(text);
  if (!match) return null;
  if (match[2] !== undefined) return { source: match[2].replace(/\r?\n$/, ""), closed: true };
  const infoEnd = text.indexOf("\n");
  return { source: infoEnd < 0 ? "" : text.slice(infoEnd + 1), closed: false };
}

/** What an excerpt says of a block, from its content (undefined when the text ends inside it). */
export function testListBlockExcerpt(source: string | undefined): string {
  if (source === undefined) return TEST_LIST_BLOCK_EXCERPT.unfinished;
  try {
    readTestListBlock(source);
    return TEST_LIST_BLOCK_EXCERPT.read;
  } catch {
    return TEST_LIST_BLOCK_EXCERPT.unreadable;
  }
}

/**
 * `text` with each test list block replaced, for a place that shows a message
 * as plain text. `replacement` may build its text from the block's content,
 * which is undefined for a block the text ends inside.
 */
export function replaceTestListBlocks(
  text: string,
  replacement: (source: string | undefined) => string = testListBlockExcerpt,
): string {
  if (!text.includes(TEST_LIST_BLOCK)) return text;
  return text.replace(BLOCK, (_block, _fence, source: string | undefined) => replacement(source));
}
