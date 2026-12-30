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

/** What an excerpt says in place of the block. */
export const TEST_LIST_BLOCK_EXCERPT = "[Test list handed over]";

/** Reads the block's content, or throws with what is wrong with it. */
export function readTestListBlock(source: string): SubmittedTestList {
  const value: unknown = JSON.parse(source);
  return parseSubmittedTestList(
    typeof value === "object" && value !== null && "testList" in value ? value.testList : value,
  );
}

/** The block up to its closing fence, or to the end of a text cut off inside it. */
const BLOCK = new RegExp(
  `^[ \\t]*(\`{3,}|~{3,})[ \\t]*${TEST_LIST_BLOCK}(?![^\\s])[^\\n]*(?:\\n([\\s\\S]*?)^[ \\t]*\\1[ \\t]*\\r?$|[\\s\\S]*)`,
  "gm",
);

/**
 * `text` with each test list block replaced, for a place that shows a message
 * as plain text. `replacement` may build its text from the block's content,
 * which is undefined for a block the text ends inside.
 */
export function replaceTestListBlocks(
  text: string,
  replacement: (source: string | undefined) => string = () => TEST_LIST_BLOCK_EXCERPT,
): string {
  if (!text.includes(TEST_LIST_BLOCK)) return text;
  return text.replace(BLOCK, (_block, _fence, source: string | undefined) => replacement(source));
}
