/**
 * Records test gaps: required entries without a pass that no Fix settles
 * (`docs/architecture/test-step.md`, "Test gaps"). A gap keeps its reason on
 * the entry and holds nothing: neither the build, the Multi Review nor a merge.
 */
import {
  CHANGE_TEST_LIMITS,
  isPreExistingChangeTestFailure,
  isRefusedTicketCheck,
  isSkippedTestFile,
  needsChangeTestPass,
  openChangeTests,
  requiresChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";

/** Said of what this machine cannot run although the change broke it earlier. */
export const FAILED_BEFORE = "Before that it failed in code this change touches.";

/** Whether a Fix is asked for this entry before it becomes a gap. */
function fixMaySettle(item: ChangeTestItem): boolean {
  return (
    item.fixAsked !== true &&
    item.machineProblem === undefined &&
    !isSkippedTestFile(item) &&
    !isRefusedTicketCheck(item)
  );
}

const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

function gapReason(item: ChangeTestItem): string {
  const detail = item.detail ? sentence(item.detail.trim()) : "";
  const parts: string[] = [];
  if (isRefusedTicketCheck(item)) parts.push(detail);
  else if (item.machineProblem) {
    parts.push(sentence(item.machineProblem));
    // Some of its tests ran, so the reader has to know which ones did not. A
    // file is named by its entry, and files that lack the same share a reason.
    if (item.status === "failed") {
      parts.push(item.kind === "file" ? "Its tests that need it fail here." : detail);
    }
    if (item.machineRetried) parts.push("A second try gave the same.");
    if (item.caused || (item.kind === "file" && detail.includes(FAILED_BEFORE))) {
      parts.push(FAILED_BEFORE);
    }
  } else if (isSkippedTestFile(item)) {
    parts.push(detail || "Every test in this file skipped itself.", "Nothing in it was tested.");
  } else {
    if (item.status === "failed" && !/^Ran no tests\b/.test(detail)) {
      parts.push("It failed, and the cause is unclear.");
      if (item.causeTried) parts.push(sentence(item.causeTried));
    } else if (item.status !== "failed") parts.push("It gave no result.");
    if (detail) parts.push(detail);
    if (item.fixAsked) parts.push("One Fix did not settle it.");
  }
  if (item.waived) {
    parts.push(
      "The change's own edit of the test rules leaves it out, but the target branch's rules do not.",
    );
  }
  const text = parts.join(" ");
  return text.length <= CHANGE_TEST_LIMITS.note
    ? text
    : `${text.slice(0, CHANGE_TEST_LIMITS.note - 1)}…`;
}

/**
 * Lets the build go on with checks the change still makes fail. No Fix is left for
 * them, and the pull request opens, but it is not ready.
 */
export function goOnUnrepaired(items: readonly ChangeTestItem[]): void {
  for (const item of items) item.unrepaired = true;
}

export function recordGap(item: ChangeTestItem): void {
  item.gap = gapReason(item);
}

/**
 * Records what still waits for the machine as a gap. Only for a change that is
 * merged already: nothing is left to hold back, and the tests that never ran
 * have to be named.
 */
export function recordWaitingTestsAsGaps(state: ChangeTestState): void {
  for (const item of state.items) {
    if (item.status !== "pending") continue;
    item.status = "unfinished";
    item.gap =
      (item.unstarted?.cause ?? "no-room") === "no-room"
        ? "It never ran: the pull request was merged while it waited for room on the machine."
        : "It never ran: the pull request was merged while it waited to start.";
  }
  delete state.capacityStop;
  delete state.startAfter;
}

/**
 * Records as a gap what fails without the change too because this machine lacks
 * something: nobody has to repair it, but nothing in it was tested here either.
 */
export function recordKnownMachineGaps(state: ChangeTestState): void {
  for (const item of state.items) {
    if (!item.gap && item.machineProblem !== undefined && isPreExistingChangeTestFailure(item)) {
      recordGap(item);
    }
  }
}

/**
 * Records every open entry that no Fix settles as a gap: a file that skipped
 * itself, a command that may not run, a problem of the machine, and what one
 * Fix left open. `final` also records what no Fix was asked for, once the
 * workflow asks for none. Failures the change has to answer for stay open.
 */
export function recordTestGaps(state: ChangeTestState, final = false): void {
  if (!requiresChangeTests(state)) return;
  recordKnownMachineGaps(state);
  for (const item of openChangeTests(state)) {
    if (needsChangeTestPass(item) || item.status === "pending") continue;
    if (final || !fixMaySettle(item)) recordGap(item);
  }
}
