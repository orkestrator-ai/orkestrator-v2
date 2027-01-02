/**
 * Runs a part of a test file with the two commands a project's own rule gives for it
 * (`testsCommand` and `listCommand` of a `runners` entry), whatever its language is.
 *
 * The listing command prints the full name of each test of the files on a line of its
 * own, or writes those lines to `$ORKESTRATOR_TEST_LIST_FILE`, and exits with 0. Empty
 * lines are left out. Anything else it prints is taken for a name, which then matches
 * nothing. See `docs/architecture/test-step.md`, "Project rules".
 */
import type { ReviewValidationTestCase } from "@orkestrator/protocol/review-workflow";
import type { ChangeTestNamedRunner } from "./config.js";
import { samePath } from "./failing-tests.js";
import type { TestListing } from "./list-tests.js";
import {
  certain,
  MAX_NAME,
  quoted,
  withWords,
  type ListedTest,
  type TestRunnerAdapter,
} from "./test-runners.js";

/** What may stand between a section and the names in it. */
const SEPARATORS = [" > ", "::", "#", "/", ":", "."] as const;

/**
 * One spelling for a name, because a report may join groups and a name in another way
 * than the list. Two listed names that only differ in that are not certain.
 */
const keyOf = (parts: readonly string[]): string =>
  parts
    .join(" ")
    .split(/[\s>:./#]+/)
    .filter(Boolean)
    .join(" ");

/** Whether a report named a file here, and not a class or a package. */
const isPath = (reported: string, target: string): boolean =>
  reported.endsWith(target.slice(target.lastIndexOf(".")));

/**
 * The test a result is for, among the ones that were asked for. A report may leave the
 * class or the outer suites to another field, or repeat the file's name in front.
 */
export function ruledIdOf(
  target: string,
  known: ReadonlySet<string>,
): (row: ReviewValidationTestCase) => string | null {
  return (row) => {
    if (row.count !== undefined) return null;
    const named = row.file !== null && isPath(row.file, target);
    if (named && !samePath(row.file!, target)) return null;
    const full = [...row.groups, row.name];
    const ids = [
      ...(row.file !== null && !named ? [keyOf([row.file, ...full])] : []),
      ...full.map((_, index) => keyOf(full.slice(index))),
    ];
    // Only one of them may be asked for: two would leave open which one ran. A name that
    // only the list has beside it was ruled out before the run (`mistakenFor`).
    const found = [...new Set(ids.filter((id) => known.has(id)))];
    return found.length > 1 ? null : (found[0] ?? (keyOf(full) || null));
  };
}

function readListing({ exitCode, stdout, file }: TestListing): ListedTest[] | null {
  if (exitCode !== 0) return null;
  const names = (file ?? stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return names.every((name) => name.length <= MAX_NAME)
    ? certain(names.map((name) => ({ id: keyOf([name]), name })))
    : null;
}

/** `known` are the ids of the tests a run was asked for, to read its results. */
export function ruledRunner(
  rule: ChangeTestNamedRunner,
  target: string,
  known: ReadonlySet<string> = new Set(),
): TestRunnerAdapter {
  return {
    naming: (template) => template,
    listing: (_template, files) => withWords(rule.list, quoted(files)),
    readListing,
    running: (_template, files, tests, listFile) => ({
      // No shell looks into the names, and macOS still has one without `mapfile`.
      command: `orkestrator_tests=(); while IFS= read -r name; do orkestrator_tests+=("$name"); done < ${listFile}; ${withWords(
        rule.command,
        quoted(files),
      ).replace("{tests}", () => '"${orkestrator_tests[@]}"')}`,
      contents: `${tests.map(({ name }) => name).join("\n")}\n`,
    }),
    idOf: ruledIdOf(target, known),
    // `ruledIdOf` leaves out what another file reported.
    idNamesFile: true,
    isOf: () => true,
    oneByOne: () => false,
    // It may report in the same way what a filter left out.
    skippedItself: () => false,
    spellings: ({ name }) => [name],
    separators: SEPARATORS,
    // A report may repeat the file or a class in front of a name, so `ruledIdOf` takes
    // `orders keeps` for a `keeps` that was asked for. Only the list shows both.
    mistakenFor(chosen, others) {
      const ids = new Set(chosen.map(({ id }) => id));
      return others.find(({ id }) => {
        const words = id.split(" ");
        return words.some((_, index) => index > 0 && ids.has(words.slice(index).join(" ")));
      });
    },
  };
}
