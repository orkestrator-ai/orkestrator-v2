/** What a checked test list and its results say, in words an agent or a person reads. */
import {
  blockingChangeTestFailures,
  changeTestPartText,
  changeTestSizeText,
  countChangeTests,
  isPassedPart,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  isUnrepairedCheck,
  requiresChangeTests,
  suitePassedWhole,
  unrepairedChecks,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { testGapCount, testGapGroups } from "@orkestrator/protocol/test-gaps";
import { noTestsReason } from "@orkestrator/protocol/test-results";
import { UNKNOWN_COUNT } from "./settle.js";

/** Entries of one kind a prompt spells out before it counts the rest. */
const SHOWN = 40;

const seconds = (ms: number | undefined): string =>
  ms === undefined ? "" : ms < 1_000 ? " in under 1 s" : ` in ${Math.round(ms / 1_000)} s`;

/** "test `a.test.ts`: detail" for messages that have to name an entry. */
export function nameItem(item: ChangeTestItem): string {
  const noun = item.kind === "file" ? "test" : item.kind === "check" ? "check" : "command";
  return `${noun} \`${item.target}\`${item.detail ? ` (${item.detail})` : ""}`;
}

export function nameItems(items: readonly ChangeTestItem[], shown = 10): string {
  const rest = items.length - shown;
  return `${items.slice(0, shown).map(nameItem).join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
}

/** Why a build may not pass on these results alone, or undefined. */
export function unsettledReason(state: ChangeTestState | undefined): string | undefined {
  if (!state)
    return "The Test step has no recorded results, so nothing shows that the tests passed.";
  const open = unsettledChangeTests(state);
  if (open.length === 0) return undefined;
  return `${open.length} listed ${open.length === 1 ? "entry" : "entries"} did not run or did not finish: ${nameItems(open)}.`;
}

/**
 * Failures Verify cannot pass over: every one that is neither on the target
 * branch already nor recorded as a gap, or, in a build from before checks were
 * required, those tied to the change by its own code. A check no Fix is left for
 * holds the merge and not the build.
 */
export function blockingFailureReason(state: ChangeTestState): string | undefined {
  const blocking = blockingChangeTestFailures(state).filter((item) => !isUnrepairedCheck(item));
  if (requiresChangeTests(state)) {
    return blocking.length > 0
      ? `${blocking.length} listed ${blocking.length === 1 ? "entry" : "entries"} failed, and nothing shows that the change is not the cause: ${nameItems(blocking)}.`
      : undefined;
  }
  const failed = blocking.filter((item) => item.verdict === "related");
  return failed.length > 0
    ? `${failed.length} listed ${failed.length === 1 ? "entry fails" : "entries fail"} in code this change touches: ${nameItems(failed)}.`
    : undefined;
}

export interface TestResultSummary {
  outcome: "passed" | "passed-with-gaps" | "failed" | "unfinished" | "no-tests";
  size: string;
  counts: ReturnType<typeof countChangeTests>;
  commit?: string;
  failed: string[];
  /** Checks the change still makes fail, with no Fix left: the pull request is not ready. */
  stillFailing?: string[];
  /** Fails without the change too, on the target branch. */
  alreadyBroken: string[];
  /** The evidence says the change did not cause it: it passed on a retry, or reaches no changed code. */
  notCausedByChange: string[];
  didNotFinish: string[];
  /** Files whose every test skipped itself, so nothing in them was tested. */
  skippedThemselves: string[];
  /** Entries without a pass that hold nothing, each with its reason; none of them passed. */
  gaps?: string[];
  /** Why the change goes on without any test. */
  noTestsReason?: string;
  ranMoreThanOnce: string[];
  /** Commands that run the same suite as an entry, whose one result counts for them too. */
  alsoCounted?: string[];
  passed: string[];
  /** Files of which only the named part ran, and passed. That is no pass of the file. */
  passedInPart?: string[];
  /** Suites that did not pass: files failed in them, and one of those is still without a pass. */
  suitesWithFailedFiles?: string[];
  omitted?: number;
  whyThisSize: string[];
  notCovered: string[];
}

/** The bounded record Fix, Verify and PR read. */
export function summarizeTestResults(state: ChangeTestState): TestResultSummary {
  const counts = countChangeTests(state);
  let omitted = 0;
  const list = (items: ChangeTestItem[], text: (item: ChangeTestItem) => string): string[] => {
    omitted += Math.max(0, items.length - SHOWN);
    return items.slice(0, SHOWN).map(text);
  };
  const where = (item: ChangeTestItem): string =>
    `${item.target}${item.headRef && item.headRef !== state.headRef ? ` at ${item.headRef.slice(0, 9)}` : ""}`;
  const failed = blockingChangeTestFailures(state);
  const tests = state.items.filter((item) => item.kind !== "check");
  // Suites and checks first: the named files are often many and alike.
  const passed = state.items
    .filter((item) => suitePassedWhole(state, item))
    .sort((left, right) => Number(left.kind === "file") - Number(right.kind === "file"));
  const summary: TestResultSummary = {
    outcome:
      counts.unsettled > 0
        ? "unfinished"
        : failed.length > 0
          ? "failed"
          : testGapCount(state) > 0
            ? "passed-with-gaps"
            : tests.length === 0
              ? "no-tests"
              : "passed",
    size: changeTestSizeText(state),
    counts,
    ...(state.headRef ? { commit: state.headRef } : {}),
    failed: list(
      failed.filter((item) => !isUnrepairedCheck(item)),
      (item) =>
        `${where(item)} [${item.verdict ?? "undetermined"}] ${item.detail ?? ""}${item.causeTried ? ` Tried to find the cause: ${item.causeTried}` : ""}`,
    ),
    alreadyBroken: list(
      state.items.filter((item) => isPreExistingChangeTestFailure(item) && item.alreadyBroken),
      (item) => `${where(item)} ${item.detail ?? ""}`,
    ),
    notCausedByChange: list(
      state.items.filter((item) => isPreExistingChangeTestFailure(item) && !item.alreadyBroken),
      (item) => `${where(item)} ${item.detail ?? ""}`,
    ),
    didNotFinish: list(
      unsettledChangeTests(state).filter((item) => !isSkippedTestFile(item)),
      (item) => `${where(item)} ${item.detail ?? ""}`,
    ),
    // Those that are gaps are named with the gaps.
    skippedThemselves: list(unsettledChangeTests(state).filter(isSkippedTestFile), where),
    ranMoreThanOnce: list(
      state.items.filter((item) => (item.attempts ?? 0) > 1 && item.rerunReason),
      (item) => `${where(item)}: ${item.rerunReason}`,
    ),
    passed: list(
      passed,
      (item) =>
        `${where(item)}${seconds(item.durationMs)}${item.detail === UNKNOWN_COUNT ? " (how many tests ran is unknown)" : ""}${item.continued && item.detail ? ` (${item.detail})` : ""}`,
    ),
    whyThisSize: state.notes,
    notCovered: state.notCovered,
  };
  const parts = state.items.filter(isPassedPart);
  if (parts.length > 0) {
    summary.passedInPart = list(
      parts,
      (item) => `${where(item)}${seconds(item.durationMs)}: only ${changeTestPartText(item)}`,
    );
  }
  const unrepaired = unrepairedChecks(state);
  if (unrepaired.length > 0) {
    summary.stillFailing = list(unrepaired, (item) => `${where(item)} ${item.detail ?? ""}`);
  }
  const split = state.items.filter(
    (item) => item.status === "passed" && !suitePassedWhole(state, item),
  );
  if (split.length > 0) {
    summary.suitesWithFailedFiles = list(split, (item) => `${where(item)}: ${item.detail}`);
  }
  const forms = state.items.filter((item) => item.otherForms?.length);
  if (forms.length > 0) {
    summary.alsoCounted = list(
      forms,
      (item) => `${item.otherForms!.join(" and ")}: same suite as ${where(item)}`,
    );
  }
  const gaps = testGapGroups(state).flatMap(({ reason, targets }) =>
    targets.length > 0 ? targets.map((target) => `${target}: ${reason}`) : [reason],
  );
  if (gaps.length > 0) summary.gaps = gaps.slice(0, SHOWN);
  omitted += Math.max(0, gaps.length - SHOWN);
  const reason =
    state.noTestsReason ?? (summary.outcome === "no-tests" ? noTestsReason(state) : undefined);
  if (reason) summary.noTestsReason = reason;
  if (omitted > 0) summary.omitted = omitted;
  return summary;
}
