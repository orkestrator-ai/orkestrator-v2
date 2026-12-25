/** What a checked test list and its results say, in words an agent or a person reads. */
import {
  blockingChangeTestFailures,
  changeTestSizeText,
  countChangeTests,
  isPreExistingChangeTestFailure,
  isRefusedTicketCheck,
  isSkippedTestFile,
  requiresChangeTests,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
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
 * Failures Verify cannot pass over: every one that is not already on the target
 * branch, or, in a build from before checks were required, those tied to the
 * change by its own code.
 */
export function blockingFailureReason(state: ChangeTestState): string | undefined {
  const blocking = blockingChangeTestFailures(state);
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

/** One accepted entry: what is missing, who let it pass, when, for which commit and why. */
export function acceptedText(item: ChangeTestItem): string {
  const { reason, acceptedAt, headRef } = item.accepted!;
  const state = item.status === "failed" ? "did not pass" : "gave no result";
  return `${item.target} ${state}${item.detail ? ` (${item.detail})` : ""}. Accepted by the user on ${acceptedAt} at ${headRef.slice(0, 9)}: ${reason}`;
}

export interface TestResultSummary {
  outcome: "passed" | "passed-with-exceptions" | "failed" | "unfinished" | "no-tests";
  size: string;
  counts: ReturnType<typeof countChangeTests>;
  commit?: string;
  failed: string[];
  /** Fails without the change too, on the target branch. */
  alreadyBroken: string[];
  /** The evidence says the change did not cause it: it passed on a retry, or reaches no changed code. */
  notCausedByChange: string[];
  didNotFinish: string[];
  /** The ticket's commands Orkestrator does not run; only the user settles them. */
  waitsForUser?: string[];
  /** Files whose every test skipped itself: nothing ran, so they block like the rest. */
  skippedThemselves: string[];
  /** Entries without a pass that the user accepted by name; none of them passed. */
  acceptedByUser?: string[];
  /** Why the change goes on without any test. */
  noTestsReason?: string;
  ranMoreThanOnce: string[];
  passed: string[];
  omitted?: number;
  whyThisSize: string[];
  notCovered: string[];
}

/** What on the machine kept entries from giving a result, or undefined. */
export function machineProblemReason(state: ChangeTestState): string | undefined {
  const stopped = unsettledChangeTests(state).filter((item) => item.machineProblem);
  if (stopped.length === 0) return undefined;
  const problems = [...new Set(stopped.map((item) => item.machineProblem!))];
  const names = stopped.slice(0, 10).map((item) => `\`${item.target}\``);
  const rest = stopped.length - names.length;
  return `${problems.slice(0, 3).join(" ")} It kept ${names.join(", ")}${rest > 0 ? ` and ${rest} more` : ""} from running, also on a second try.`;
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
          : counts.accepted > 0
            ? "passed-with-exceptions"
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
      unsettledChangeTests(state).filter(
        (item) => !isSkippedTestFile(item) && !isRefusedTicketCheck(item),
      ),
      (item) => `${where(item)} ${item.detail ?? ""}`,
    ),
    // One the user accepted is named with the accepted ones.
    skippedThemselves: list(unsettledChangeTests(state).filter(isSkippedTestFile), where),
    ranMoreThanOnce: list(
      state.items.filter((item) => (item.attempts ?? 0) > 1 && item.rerunReason),
      (item) => `${where(item)}: ${item.rerunReason}`,
    ),
    passed: list(
      passed,
      (item) =>
        `${where(item)}${seconds(item.durationMs)}${item.detail === UNKNOWN_COUNT ? " (how many tests ran is unknown)" : ""}`,
    ),
    whyThisSize: state.notes,
    notCovered: state.notCovered,
  };
  const refused = unsettledChangeTests(state).filter(isRefusedTicketCheck);
  if (refused.length > 0) summary.waitsForUser = list(refused, nameItem);
  const accepted = state.items.filter((item) => item.accepted);
  // Every one is named, however many there are.
  if (accepted.length > 0) summary.acceptedByUser = accepted.map(acceptedText);
  const reason =
    state.noTestsReason ?? (summary.outcome === "no-tests" ? noTestsReason(state) : undefined);
  if (reason) summary.noTestsReason = reason;
  if (omitted > 0) summary.omitted = omitted;
  return summary;
}
