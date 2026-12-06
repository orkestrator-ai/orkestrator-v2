/**
 * The root test group's two sets (plan item 3004, V-7).
 *
 * The root group used to load Happy DOM and the renderer mocks for every file,
 * though most of its files never touch a DOM. It now runs as two invocations:
 *
 * - the **node set**, the checked-in list in `root-node-test-files.ts`, with
 *   {@link NODE_ONLY_TEST_ENV} set, so `tests/root-preload.ts` loads only
 *   `tests/setup-node.ts` and a guard that names the fix when a file touches
 *   `document` or another DOM global;
 * - the **DOM set**, every other root test file, with the DOM preload exactly
 *   as before.
 *
 * A file is in the node set only because it ran green without the DOM preload
 * (`bun scripts/classify-root-test-files.ts`), never by a text heuristic. A new
 * file runs in the DOM set until the classifier moves it, so it can never land
 * in the wrong set by default.
 */
import { NODE_ONLY_TEST_ENV } from "../tests/node-only";
import { ROOT_NODE_TEST_FILES } from "./root-node-test-files";

export { NODE_ONLY_TEST_ENV, ROOT_NODE_TEST_FILES };

const NODE_SET: ReadonlySet<string> = new Set(ROOT_NODE_TEST_FILES);

/** Repository-relative, without a leading `./`. */
function normalize(file: string): string {
  return file.replace(/^(\.\/)+/, "");
}

/** Whether a repository-relative root test file runs in the node set. */
export function isRootNodeTestFile(file: string): boolean {
  return NODE_SET.has(normalize(file));
}

/** The environment the node set's invocation adds. */
export const ROOT_NODE_TEST_ENV: Readonly<Record<string, string>> = { [NODE_ONLY_TEST_ENV]: "1" };

/**
 * Bun test files the guard stage runs whole (the documentation registers).
 * The root group leaves them out once the stage has passed in the same run.
 */
export const GUARD_STAGE_TEST_FILES = [
  "tests/unit/flaky-tests-index.test.ts",
  "tests/unit/todo-index.test.ts",
  "tests/unit/number-claims.test.ts",
] as const;

/** Register invocations share the same preload classification as aggregate and focused root tests. */
export function registerTestInvocations(files: readonly string[] = GUARD_STAGE_TEST_FILES) {
  const node = files.filter(isRootNodeTestFile);
  const dom = files.filter((file) => !isRootNodeTestFile(file));
  return [dom, node]
    .filter((set) => set.length > 0)
    .map((set) => ({
      args: [
        "test",
        ...set.map((file) => `./${file}`),
        `--parallel=${set.length}`,
        "--only-failures",
      ],
      env: { [NODE_ONLY_TEST_ENV]: set === node ? "1" : "0" },
    }));
}
