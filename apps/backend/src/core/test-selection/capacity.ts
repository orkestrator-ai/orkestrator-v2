/**
 * A selected test the machine had no room for (`docs/architecture/test-step.md`,
 * "When the machine is full"). Waiting is not a result: the entry stays queued,
 * uses up no try and never becomes a gap. Once one has waited for the overall
 * limit the step ends as not completed, and starts again by itself a little
 * later. Until those tests ran, the change does not count as tested.
 */
import {
  CHANGE_TEST_LIMITS,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { HOST_TEST_QUEUE_BROKEN } from "@orkestrator/protocol/node/host-test-scheduler";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";

/**
 * How long an entry waits for the machine before the step ends as not
 * completed. Also how long the validation worker lets one command wait.
 */
export const MAX_CAPACITY_WAIT_MS = 12 * 60 * 60_000;
/**
 * How many runs in a row may end before an entry could start, because their
 * worker was lost or the machine's test queue is broken. Neither says anything
 * about the test, and each run takes only minutes to end that way.
 */
export const MAX_UNSTARTED_RUNS = 5;
/** The pause before a step that ended this way queues its tests again. */
export const CAPACITY_RETRY_MS = 10 * 60_000;

/** How the worker, older ones included, words a wait for the machine that ran out. */
const NO_ROOM = /^(?:(?:Host|Workspace) capacity wait expired|Test capacity queue is full)/;
const neverStarted = (limitation: string): boolean =>
  NO_ROOM.test(limitation) || limitation.startsWith(HOST_TEST_QUEUE_BROKEN);

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

/** How the worker words a command left to a wider one that gave no pass. */
const LEFT_TO = /^Covering validation ([A-Za-z0-9_-]+) did not pass/;

/**
 * The result that says the machine or its test queue, and nothing else, kept
 * this command from running: its own, or that of the wider command that was to run in its place.
 */
export function capacityWaitOf(
  result: ReviewValidationResult,
  run: Pick<ReviewValidationRun, "results">,
): ReviewValidationResult | undefined {
  if (result.status !== "incomplete") return undefined;
  const limitation = result.limitation?.trim() ?? "";
  if (neverStarted(limitation)) return result;
  const covering = LEFT_TO.exec(limitation)?.[1];
  const wider = run.results.find((candidate) => candidate.id === covering);
  return wider?.status === "incomplete" && neverStarted(wider.limitation?.trim() ?? "")
    ? wider
    : undefined;
}

/** Leaves an entry queued and adds up how long it has waited. */
export function keepWaiting(item: ChangeTestItem, result: ReviewValidationResult): void {
  const limitation = result.limitation?.trim() ?? "";
  if (limitation.startsWith(HOST_TEST_QUEUE_BROKEN)) {
    keepUnstarted(item, `${limitation}.`, result.queuedMs);
    return;
  }
  delete item.unstarted;
  item.status = "pending";
  item.attempts = Math.max(0, (item.attempts ?? 0) - 1);
  item.capacityWaitMs =
    (item.capacityWaitMs ?? 0) + Math.round(result.capacityWaitMs ?? result.queuedMs ?? 0);
  item.rerunReason = "The machine had no room for it, so it went back in the queue.";
}

/** Leaves an entry queued that its run could not start, and counts such runs. */
export function keepUnstarted(item: ChangeTestItem, reason: string, queuedMs = 0): void {
  item.status = "pending";
  item.attempts = Math.max(0, (item.attempts ?? 0) - 1);
  item.unstarted = {
    runs: (item.unstarted?.runs ?? 0) + 1,
    reason: clip(reason, CHANGE_TEST_LIMITS.note),
  };
  // Such a run may have waited for hours first.
  if (queuedMs > 0) item.capacityWaitMs = (item.capacityWaitMs ?? 0) + Math.round(queuedMs);
  item.rerunReason = clip(`It had not started: ${reason}`, CHANGE_TEST_LIMITS.reason);
}

export function hoursText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const part = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (hours === 0) return part(minutes, "minute");
  return rest === 0 ? part(hours, "hour") : `${part(hours, "hour")} ${part(rest, "minute")}`;
}

/**
 * Ends the step as not completed when an entry has waited for the overall
 * limit, or could not start in {@link MAX_UNSTARTED_RUNS} runs in a row.
 */
export function stopForCapacity(state: ChangeTestState, now: number): boolean {
  const open = state.items.filter((item) => item.status === "pending");
  const longest = Math.max(0, ...open.map((item) => item.capacityWaitMs ?? 0));
  const unstarted = open.find((item) => (item.unstarted?.runs ?? 0) >= MAX_UNSTARTED_RUNS);
  if (longest < MAX_CAPACITY_WAIT_MS && !unstarted) return false;
  const tests =
    open.length === 1
      ? "one test this change needs"
      : `${open.length} tests and checks this change needs`;
  state.capacityStop = {
    reason: clip(
      unstarted
        ? `In ${unstarted.unstarted!.runs} runs in a row ${tests} could not start, so the change is not tested. The tests are queued again by themselves. The last run: ${unstarted.unstarted!.reason}`
        : `The machine had no room for ${tests} within ${hoursText(longest)}, so the change is not tested. The tests are queued again by themselves and run as soon as there is room.`,
      CHANGE_TEST_LIMITS.note,
    ),
    at: new Date(now).toISOString(),
    retryAt: new Date(now + CAPACITY_RETRY_MS).toISOString(),
  };
  return true;
}

/** Whether a step that ended for lack of room is due to queue its tests again. */
export function capacityRetryDue(state: ChangeTestState | undefined, now: number): boolean {
  return state?.capacityStop !== undefined && Date.parse(state.capacityStop.retryAt) <= now;
}

/** Starts the wait afresh, for the next attempt or a person's own. */
export function clearCapacityStop(state: ChangeTestState | undefined): void {
  if (!state) return;
  delete state.capacityStop;
  for (const item of state.items) {
    delete item.capacityWaitMs;
    delete item.unstarted;
  }
}
