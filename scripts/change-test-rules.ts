/**
 * Keeps the slow-tier part of `.orkestrator-change-tests.json` in step with
 * `scripts/test-tiers.ts`. The rules file tells the build pipeline's Test step
 * which test files `mise run test` already ran; the slow tier is not among
 * them, so each of its files on a change's list runs on its own.
 *
 * Usage: bun scripts/change-test-rules.ts   (rewrites the list)
 * `tests/unit/change-test-rules.test.ts` fails when it is out of date.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SLOW_TESTS } from "./test-tiers";

export const CHANGE_TEST_RULES_PATH = path.join(
  import.meta.dir,
  "..",
  ".orkestrator-change-tests.json",
);

/** Test files `mise run test` leaves out for another reason than the tier. */
const OTHER_EXCEPTIONS = ["e2e/**/*.spec.ts", "e2e/**/*.integration.test.ts", "test-fixtures/**"];

/** Repository-relative globs of the files `mise run test` does not run. */
export function defaultSuiteExceptions(): string[] {
  const globs = Object.entries(SLOW_TESTS).flatMap(([directory, patterns]) =>
    patterns.map((pattern) => (directory === "." ? pattern : `${directory}/${pattern}`)),
  );
  return [...new Set([...OTHER_EXCEPTIONS, ...globs])].sort();
}

if (import.meta.main) {
  const rules = JSON.parse(readFileSync(CHANGE_TEST_RULES_PATH, "utf8")) as {
    fullSuite: { except: string[] };
  };
  rules.fullSuite.except = defaultSuiteExceptions();
  writeFileSync(CHANGE_TEST_RULES_PATH, `${JSON.stringify(rules, null, 2)}\n`);
}
