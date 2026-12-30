/**
 * What the passes of a command are worth that failed although its report shows
 * no failure, while a file beside them skipped itself
 * (`docs/architecture/test-step.md`, "What a result settles").
 *
 * A runner may refuse a file that skips itself, which looks the same as a crash.
 * Two short runs tell them apart: the files that skipped themselves run alone,
 * and so does one file that passed, the control. The skip explains the failure
 * only when it alone fails in the same way and the control does not fail.
 */
import {
  isSkippedTestFile,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";

const SKIP_EXPLAINS = "Its command failed only because a file beside it skipped itself.";

/** The files that run alone to show that the runner succeeds without a skip. */
export function skipControls(state: ChangeTestState): ReadonlySet<string> {
  return new Set(
    state.items.flatMap((item) =>
      item.status === "unfinished" && item.besideSkip ? [item.besideSkip.control] : [],
    ),
  );
}

/** Whether this file's skip alone failed as the command did that the entry passed in. */
const refusedAlone = (skipped: ChangeTestItem | undefined, item: ChangeTestItem): boolean =>
  skipped !== undefined &&
  isSkippedTestFile(skipped) &&
  skipped.headRef === item.headRef &&
  skipped.skipCheck?.refused === true &&
  skipped.skipCheck.runId === item.runId &&
  skipped.skipCheck.commandId === item.commandId;

/** Each run an entry in doubt needs, and whether it already ended in the entry's favour. */
function evidence(
  byId: ReadonlyMap<string, ChangeTestItem>,
  item: ChangeTestItem,
): Array<{ source: ChangeTestItem | undefined; holds: boolean }> {
  const { skipped, control: controlId } = item.besideSkip!;
  const control = byId.get(controlId);
  return [
    { source: control, holds: control?.status === "passed" && control.headRef === item.headRef },
    ...skipped.map((id) => ({
      source: byId.get(id),
      holds: refusedAlone(byId.get(id), item),
    })),
  ];
}

const itemsById = (state: ChangeTestState): Map<string, ChangeTestItem> =>
  new Map(state.items.map((item) => [item.id, item]));

/** Keeps the passes in doubt that a skip is now shown to explain, with their own run. */
export function keepPassesBesideSkips(state: ChangeTestState): void {
  const byId = itemsById(state);
  const kept = state.items.filter(
    (item) =>
      item.status === "unfinished" &&
      item.besideSkip !== undefined &&
      evidence(byId, item).every(({ holds }) => holds),
  );
  for (const item of kept) {
    item.status = "passed";
    item.detail = SKIP_EXPLAINS;
    delete item.besideSkip;
  }
}

/**
 * Whether the runs that decide on an entry in doubt can still end in its
 * favour. `again` holds the entries about to be queued once more.
 */
export function skipCheckGoesOn(
  state: ChangeTestState,
  again: ReadonlySet<ChangeTestItem>,
): (item: ChangeTestItem) => boolean {
  const byId = itemsById(state);
  const runs = (source: ChangeTestItem | undefined): boolean =>
    source !== undefined && (source.status === "pending" || again.has(source));
  return (item) => {
    const parts = evidence(byId, item);
    return (
      parts.every(({ source, holds }) => holds || runs(source)) &&
      parts.some(({ source }) => runs(source))
    );
  };
}
