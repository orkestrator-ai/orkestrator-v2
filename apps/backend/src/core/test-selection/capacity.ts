/**
 * A selected test the machine had no room for, or that something else kept from
 * starting (`docs/architecture/test-step.md`, "When the machine is full").
 * Waiting is not a result: the entry stays queued, uses up no try and never
 * becomes a gap. Once one has waited for the overall limit, or could not start
 * in several runs in a row, the step ends as not completed, and starts again by
 * itself a little later. Until those tests ran, the change does not count as
 * tested.
 */
import {
  CHANGE_TEST_LIMITS,
  type ChangeTestItem,
  type ChangeTestState,
  type ChangeTestStopCause,
} from "@orkestrator/protocol/change-tests";
import { HOST_TEST_QUEUE_BROKEN } from "@orkestrator/protocol/node/host-test-scheduler";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { MISSED_GROUPS_LIMITATION } from "./missing-tool.js";

/**
 * How long an entry waits for the machine before the step ends as not
 * completed. Also how long the validation worker lets one command wait.
 */
export const MAX_CAPACITY_WAIT_MS = 12 * 60 * 60_000;
/**
 * How many runs in a row may end before an entry could start, for example
 * because their worker was lost or the machine's test queue is broken. Neither
 * says anything about the test, and each run takes only minutes to end that way.
 */
export const MAX_UNSTARTED_RUNS = 5;
/**
 * The pause after the first, second, third and fourth such run. The first may
 * have been a passing problem; what comes back at once would otherwise use up
 * all of them within seconds.
 */
const UNSTARTED_PAUSES_MS = [0, 30_000, 60_000, 120_000];
/** The pause before a step that ended this way queues its tests again. */
export const CAPACITY_RETRY_MS = 10 * 60_000;

/** How the worker, older ones included, words a wait for the machine that ran out. */
const NO_ROOM =
  /^(?:(?:Host|Workspace) capacity wait expired|Test capacity queue is (?:full|busy)\b)/;
const waitedOnly = (limitation: string): boolean =>
  NO_ROOM.test(limitation) || limitation.startsWith(HOST_TEST_QUEUE_BROKEN);

/**
 * What ended a wait at once instead of after its limit. Such a run counts, or
 * the step would go round without a pause for as long as it lasts.
 */
function refusedBy(limitation: string): ChangeTestStopCause | undefined {
  if (limitation.startsWith(HOST_TEST_QUEUE_BROKEN)) return "queue-broken";
  if (limitation.startsWith("Test capacity queue is full")) return "no-room";
  if (limitation.startsWith("Test capacity queue is busy")) return "queue-broken";
  return limitation.startsWith(MISSED_GROUPS_LIMITATION) && /test queue did not/.test(limitation)
    ? "queue-broken"
    : undefined;
}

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
  if (waitedOnly(limitation)) return result;
  const wider = widerResult(result, run);
  return wider?.status === "incomplete" && waitedOnly(wider.limitation?.trim() ?? "")
    ? wider
    : undefined;
}

/** The result of the wider command this one was left to, when that gave no pass. */
export function widerResult(
  result: ReviewValidationResult,
  run: Pick<ReviewValidationRun, "results">,
): ReviewValidationResult | undefined {
  const covering = LEFT_TO.exec(result.limitation?.trim() ?? "")?.[1];
  return run.results.find((candidate) => candidate.id === covering);
}

/** Leaves an entry queued and adds up how long it has waited. */
export function keepWaiting(item: ChangeTestItem, result: ReviewValidationResult): void {
  const limitation = result.limitation?.trim() ?? "";
  const cause = refusedBy(limitation);
  if (cause) {
    keepUnstarted(item, { reason: limitation, cause }, result.capacityWaitMs ?? result.queuedMs);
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
export function keepUnstarted(
  item: ChangeTestItem,
  why: { reason: string; cause: ChangeTestStopCause },
  waitedMs = 0,
): void {
  const reason = /[.!?…]$/.test(why.reason) ? why.reason : `${why.reason}.`;
  item.status = "pending";
  item.attempts = Math.max(0, (item.attempts ?? 0) - 1);
  item.unstarted = {
    runs: (item.unstarted?.runs ?? 0) + 1,
    reason: clip(reason, CHANGE_TEST_LIMITS.note),
    cause: why.cause,
  };
  // Such a run may have waited for hours first.
  if (waitedMs > 0) item.capacityWaitMs = (item.capacityWaitMs ?? 0) + Math.round(waitedMs);
  item.rerunReason = clip(`It had not started: ${reason}`, CHANGE_TEST_LIMITS.reason);
}

/**
 * Lets the next run wait a little when the last ones ended before an entry
 * could start. A lost worker is noticed only after a while, which is pause
 * enough.
 */
export function pauseUnstarted(state: ChangeTestState, now: number): void {
  delete state.startAfter;
  const pauses = state.items.map((item) =>
    item.status !== "pending" || !item.unstarted || item.unstarted.cause === "runner-lost"
      ? 0
      : (UNSTARTED_PAUSES_MS[item.unstarted.runs - 1] ?? UNSTARTED_PAUSES_MS.at(-1)!),
  );
  const pause = Math.max(0, ...pauses);
  if (pause > 0) state.startAfter = new Date(now + pause).toISOString();
}

/** Whether the next run still has to wait. A clock that was set back does not prolong it. */
export function isPaused(state: ChangeTestState, now: number): boolean {
  const left = Date.parse(state.startAfter ?? "") - now;
  return left > 0 && left <= UNSTARTED_PAUSES_MS.at(-1)!;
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
 * limit, or could not start in {@link MAX_UNSTARTED_RUNS} runs in a row. An
 * entry whose last run ended for another reason than room, such as a lost
 * runner, did not lack room, however long it had waited before. With `only` the
 * step runs that one entry and the others do not matter.
 */
export function stopForCapacity(state: ChangeTestState, now: number, only?: string): boolean {
  const open = state.items.filter(
    (item) => item.status === "pending" && (only === undefined || item.id === only),
  );
  const waited = open.filter((item) => (item.capacityWaitMs ?? 0) >= MAX_CAPACITY_WAIT_MS);
  const longest = Math.max(0, ...waited.map((item) => item.capacityWaitMs!));
  const unstarted =
    open.find((item) => (item.unstarted?.runs ?? 0) >= MAX_UNSTARTED_RUNS) ??
    waited.find((item) => item.unstarted && item.unstarted.cause !== "no-room");
  if (waited.length === 0 && !unstarted) return false;
  const runs = unstarted?.unstarted!.runs ?? 0;
  const tests =
    open.length === 1
      ? "one test this change needs"
      : `${open.length} tests and checks this change needs`;
  delete state.startAfter;
  state.capacityStop = {
    cause: unstarted?.unstarted!.cause ?? "no-room",
    reason: clip(
      unstarted
        ? `In ${runs === 1 ? "the last run" : `${runs} runs in a row`} ${tests} could not start, so the change is not tested. The tests are queued again by themselves. ${runs === 1 ? "The reason" : "The last run"}: ${unstarted.unstarted!.reason}`
        : `The machine had no room for ${tests} within ${hoursText(longest)}, so the change is not tested. The tests are queued again by themselves and run as soon as there is room.`,
      CHANGE_TEST_LIMITS.note,
    ),
    at: new Date(now).toISOString(),
    retryAt: new Date(now + CAPACITY_RETRY_MS).toISOString(),
  };
  return true;
}

/**
 * Whether the step's stop is about the one entry that runs now. The others may
 * have waited for as long as they can while this one has not even asked for room.
 */
export function stopConcerns(state: ChangeTestState, only: string | undefined): boolean {
  if (only === undefined) return true;
  const item = state.items.find((candidate) => candidate.id === only);
  return (
    (item?.capacityWaitMs ?? 0) >= MAX_CAPACITY_WAIT_MS ||
    (item?.unstarted?.runs ?? 0) >= MAX_UNSTARTED_RUNS
  );
}

/** Whether a step that ended for lack of room is due to queue its tests again. */
export function capacityRetryDue(state: ChangeTestState | undefined, now: number): boolean {
  return state?.capacityStop !== undefined && Date.parse(state.capacityStop.retryAt) <= now;
}

/** For a run that a person stopped: nobody waits for its runner's answer any more. */
export function forgetSilentRunner(state: ChangeTestState | undefined): void {
  delete state?.runs.at(-1)?.lost;
}

/**
 * Lets the step start again after a repair. An entry that waited for room keeps
 * that time: it still has no result, and the limit is for all its waiting. After
 * a stop at that limit the wait starts afresh.
 */
export function resumeCapacityWait(state: ChangeTestState | undefined): void {
  if (!state) return;
  if (state.capacityStop) {
    clearCapacityStop(state);
    return;
  }
  delete state.startAfter;
  for (const item of state.items) delete item.unstarted;
}

/** Starts the wait afresh, for the next attempt or a person's own. */
export function clearCapacityStop(state: ChangeTestState | undefined): void {
  if (!state) return;
  delete state.capacityStop;
  delete state.startAfter;
  for (const item of state.items) {
    delete item.capacityWaitMs;
    delete item.unstarted;
  }
}
