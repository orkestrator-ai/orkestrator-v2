/** What a checked test list and its results say, in words an agent or a person reads. */
import {
  blockingChangeTestFailures,
  changeTestSizeText,
  countChangeTests,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";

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

/** Failures tied to the change by its own code; Verify cannot pass over them. */
export function relatedFailureReason(state: ChangeTestState): string | undefined {
  const failed = blockingChangeTestFailures(state).filter((item) => item.verdict === "related");
  return failed.length > 0
    ? `${failed.length} listed ${failed.length === 1 ? "entry fails" : "entries fail"} in code this change touches: ${nameItems(failed)}.`
    : undefined;
}

export interface TestResultSummary {
  outcome: "passed" | "failed" | "unfinished" | "no-tests";
  size: string;
  counts: ReturnType<typeof countChangeTests>;
  commit?: string;
  failed: string[];
  /** Fails without the change too, on the target branch. */
  alreadyBroken: string[];
  /** The evidence says the change did not cause it: it passed on a retry, or reaches no changed code. */
  notCausedByChange: string[];
  didNotFinish: string[];
  /** Files whose every test skipped itself: nothing ran, so they block like the rest. */
  skippedThemselves: string[];
  ranMoreThanOnce: string[];
  passed: string[];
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
    .filter((item) => item.status === "passed")
    .sort((left, right) => Number(left.kind === "file") - Number(right.kind === "file"));
  const summary: TestResultSummary = {
    outcome:
      counts.unsettled > 0
        ? "unfinished"
        : failed.length > 0
          ? "failed"
          : tests.length === 0
            ? "no-tests"
            : "passed",
    size: changeTestSizeText(state),
    counts,
    ...(state.headRef ? { commit: state.headRef } : {}),
    failed: list(
      failed,
      (item) => `${where(item)} [${item.verdict ?? "undetermined"}] ${item.detail ?? ""}`,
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
    skippedThemselves: list(state.items.filter(isSkippedTestFile), where),
    ranMoreThanOnce: list(
      state.items.filter((item) => (item.attempts ?? 0) > 1 && item.rerunReason),
      (item) => `${where(item)}: ${item.rerunReason}`,
    ),
    passed: list(passed, (item) => `${where(item)}${seconds(item.durationMs)}`),
    whyThisSize: state.notes,
    notCovered: state.notCovered,
  };
  if (omitted > 0) summary.omitted = omitted;
  return summary;
}
