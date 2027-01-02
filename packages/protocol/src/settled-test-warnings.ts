/**
 * Whether a build's Test step has answered an agent's note that something was
 * not tested, or failed.
 *
 * Agents write their notes before the Test step runs, and a build that tests
 * after its fixes tells them to leave the tests to it. Repeating "not run: left
 * to the Test step" once it has run warns about nothing. The test results
 * decide, and only plain cases: everything the note names has to be on the
 * list and passed. In doubt the note stays, because a warning too many costs a
 * glance and a missing one hides a gap.
 *
 * Browser-safe. See `docs/architecture/test-step.md`.
 */
import {
  isPassedPart,
  openChangeTests,
  suitePassedWhole,
  type ChangeTestItem,
  type ChangeTestState,
} from "./change-tests.js";
import { testGapCount } from "./test-gaps.js";

/** "left to the Test step", "the pipeline's Test step runs them", "tests run later". */
const LEFT_TO_TEST_STEP =
  /\btest (?:step|stage)\b|\b(?:left|leave|deferred|belongs?) (?:it |them |this |these )?(?:to|for) (?:the )?(?:build |pipeline|orkestrator|later)|\b(?:run|runs|ran) (?:once,? )?later\b/i;

/** A named test file, by any runner's usual naming. */
const TEST_FILE =
  /[\w@./+-]*[\w@+-](?:[._](?:test|spec)\.[cm]?[jt]sx?|_test\.(?:go|py|rb|exs))\b|(?:[\w@./+-]*\/)?test_[\w-]+\.py\b|[\w@./+-]*\/tests?\/[\w./-]+\.\w+\b/g;
const COMMAND =
  /^(?:\w+=\S+ )*(?:mise|bun|bunx|npm|npx|pnpm|yarn|cargo|go|make|just|python3?|pytest|uv|poetry|tox|gradle|\.\/gradlew|mvn|dotnet|swift|ruff|tsc|deno|node|rake|bundle|composer|phpunit)\b.+$/;

const BROWSER_ENTRY = /browser|e2e|playwright|cypress/i;
/** Kinds of check a note may name in words, and what a list entry of that kind says. */
const TOPICS: [note: RegExp, entry: RegExp][] = [
  [/\bformat(?:ter|ting)?\b/i, /\b(?:format|fmt|prettier|rustfmt|black)\b/i],
  [/\blint(?:er|ing)?\b/i, /\b(?:lint|eslint|oxlint|clippy|ruff|vet)\b/i],
  [/\btype[ -]?check(?:s|ing)?\b/i, /\b(?:type-?check|tsc|mypy|pyright|cargo check|bun check)\b/i],
  [/\bguards?\b/i, /\bguards?\b/i],
  [/\bbuild (?:verification|check)\b|\bproduction build\b/i, /\bbuild\b/i],
  [/\b(?:browser|e2e|end[- ]to[- ]end|playwright|cypress)\b/i, BROWSER_ENTRY],
];
/** What no list entry settles unless it is that very thing. */
const WHOLE_SUITE =
  /\b(?:full|whole|entire|complete) (?:\w+ )?(?:test )?suite\b|\ball (?:the )?tests\b/i;
const TEST_STEP = /\btest (?:step|stage)\b/gi;
const ABOUT_TESTS = /\btests?\b|\bspecs?\b|\bsuites?\b/i;
const BROWSER_TESTS =
  /\b(?:browser|e2e|end[- ]to[- ]end|playwright|cypress)(?: \w+)? (?:tests?|specs?|suites?)\b/gi;
/** It names something and asks for more than that. */
const ALSO = /\b(?:and|plus|also|other|rest|remaining|as well)\b|[,;&+]/i;
const BY_HAND =
  /\b(?:by hand|manual(?:ly)?|real (?:device|phone|machine|account|login|provider|backend|data)s?|live|in production|screen reader)\b/i;

const plain = (command: string): string =>
  command
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/\s+/g, " ");

const sameFile = (named: string, target: string): boolean => {
  const file = named.replace(/^(?:\.{1,2}\/)+/, "");
  return file === target || target.endsWith(`/${file}`);
};

/** Commands in backticks, and a note that is itself a command. */
function commandsIn(text: string): string[] {
  const quoted = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => plain(match[1]!));
  return [...quoted, plain(text)].filter((entry) => COMMAND.test(entry));
}

export interface TestWarning {
  /** What was not tested. */
  text: string;
  /** What the agent said about it. */
  detail?: string | undefined;
}

/** `text` without the files and commands it names, which are looked up as such. */
function withoutNames(text: string): string {
  if (COMMAND.test(plain(text))) return "";
  return text
    .replace(/`([^`\n]+)`/g, (quoted, inner: string) => (COMMAND.test(plain(inner)) ? " " : quoted))
    .replace(TEST_FILE, " ");
}

/**
 * Whether `state`'s results settle the warning, so that nobody has to look at
 * it: each file, command, kind of check and kind of test it names has to have
 * passed, in its text and in its detail.
 */
export function isSettledByTestStep(
  warning: TestWarning,
  state: ChangeTestState | undefined,
): boolean {
  if (!state || state.status !== "finished") return false;
  // A suite whose failed files are listed apart passed only once they have, also
  // when the cause of a failure is unclear or it is a gap.
  const passed = state.items.filter((item) => suitePassedWhole(state, item));
  if (passed.length === 0) return false;
  const detail = warning.detail ?? "";
  const said = `${warning.text}\n${detail}`;
  if (BY_HAND.test(said)) return false;

  const has = (test: (item: ChangeTestItem) => boolean) => passed.some(test);
  const files = said.match(TEST_FILE) ?? [];
  const commands = [...commandsIn(warning.text), ...commandsIn(detail)];
  const commandPassed = (command: string) =>
    has((item) => item.kind !== "file" && plain(item.target) === command);
  if (
    !files.every((file) =>
      has(
        (item) =>
          (item.kind === "file" && sameFile(file, item.target)) ||
          (item.kind === "command" && item.target.includes(file)),
      ),
    )
  )
    return false;
  // A command that only names files is settled by its files.
  if (!commands.every((command) => commandPassed(command) || command.match(TEST_FILE)))
    return false;
  if (WHOLE_SUITE.test(said)) {
    const suite = state.submission?.fullSuiteCommand;
    if (!suite || !commandPassed(plain(suite))) return false;
  }

  const text = withoutNames(warning.text);
  const topics = TOPICS.filter(([note]) => note.test(`${text}\n${withoutNames(detail)}`));
  if (!topics.every(([, entry]) => has((item) => item.kind !== "file" && entry.test(item.target))))
    return false;
  // Tests it asks for besides the suite and the browser tests settled above. No
  // check answers those, nor does a browser test when it names both.
  const others = text.replace(TEST_STEP, " ").replace(WHOLE_SUITE, " ").replace(BROWSER_TESTS, " ");
  const otherTests = ABOUT_TESTS.test(others);
  const browser = topics.some(([, entry]) => entry === BROWSER_ENTRY);
  if (
    otherTests &&
    !has((item) => item.kind !== "check" && !(browser && BROWSER_ENTRY.test(item.target)))
  )
    return false;
  const asksForKind = TOPICS.some(([note]) => note.test(text));
  const named = files.length > 0 || commands.length > 0;
  if (named && !(ALSO.test(others) && (otherTests || asksForKind))) return true;

  // What it does not name, it has to say that it left to the Test step, and the
  // step has to have passed as a whole.
  if (!LEFT_TO_TEST_STEP.test(said)) return false;
  if (openChangeTests(state).length > 0 || testGapCount(state) > 0) return false;
  // The rest of such a file did not run, which the note may be about.
  if (state.items.some(isPassedPart)) return false;
  if (asksForKind) return true;
  return ABOUT_TESTS.test(text) && has((item) => item.kind !== "check");
}

/**
 * Whether a "not done" line says nothing but that tests were left to the Test
 * step. A line that also names other work stays whole.
 */
export function isSettledNotDone(text: string, state: ChangeTestState | undefined): boolean {
  if (!LEFT_TO_TEST_STEP.test(text)) return false;
  const sentences = text.split(/(?<=[.;])\s+/).filter(Boolean);
  const aboutChecks =
    /\b(?:tests?|specs?|suites?|checks?|lint|format|type-?check|typecheck|guards?)\b/i;
  return (
    sentences.every((sentence) => aboutChecks.test(sentence)) &&
    isSettledByTestStep({ text }, state)
  );
}
