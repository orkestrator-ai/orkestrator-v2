import { toast } from "sonner";
import {
  deletionWaitText,
  failedDeletionMark,
  followDeletion,
  type DeletionFollowTiming,
} from "@orkestrator/protocol/environment-deletion-follow";
import type { EnvironmentsApi } from "@orkestrator/protocol/contract/domains/environments";
import { environmentHasDeletionTombstone } from "@orkestrator/protocol/node-summaries";
import type { MachineView } from "@/lib/federation/aggregate";
import { nodeEnvironments } from "@/lib/federation/federated-actions";
import type { SelectedEnvironment } from "@/lib/federation/selected-environments";
import type { FederatedEnvironment } from "@/lib/federation/summaries";
import {
  checkLifecycle,
  observeOnOwner,
  runOnOwner,
  WorkInProgressError,
} from "@/lib/portal/environment-work";
import { readInSlot } from "@/lib/portal/deletion-slots";
import {
  dismissNodeOutcome,
  listNodeOutcomes,
  OutcomeUnknownError,
  type PortalStore,
} from "@/lib/portal/portal-store";
import { deletionToast } from "./deletion-toast";

/** One sidebar row to delete, as it was when the user confirmed. */
export type DeletedRow = Pick<FederatedEnvironment, "ref" | "name" | "deleteFailure">;

/**
 * The message takes over from the machine's own "Outcome unknown" notices.
 * When nothing can be learned, the message says so and stays.
 */
async function withdrawNotices(errors: unknown[]): Promise<void> {
  const lost = errors.filter((error) => error instanceof OutcomeUnknownError);
  if (!lost[0]) return;
  const keys = new Set(lost.map(({ requestKey }) => requestKey));
  for (const outcome of await listNodeOutcomes(lost[0].nodeId))
    if (keys.has(outcome.requestKey)) await dismissNodeOutcome(outcome.outcomeId);
}

/**
 * The failed deletion each row carries before the retry: null for none, and
 * undefined when its machine did not say. A machine that does not answer once
 * is not asked about the rest.
 */
async function earlierFailures(owner: EnvironmentsApi, rows: readonly DeletedRow[]) {
  const marks: Array<string | null | undefined> = rows.map(({ deleteFailure }) =>
    deleteFailure ? undefined : null,
  );
  try {
    for (const [index, { ref }] of rows.entries()) {
      if (marks[index] === null) continue;
      const { backendId, environmentId } = ref;
      marks[index] = failedDeletionMark(
        await readInSlot(backendId, () => owner.getEnvironment({ environmentId })),
      );
    }
  } catch {
    // The rest stays unknown.
  }
  return marks;
}

/**
 * The environment record as `followDeletion` reads it. A delete the machine
 * accepted waits unmarked behind other work there, so while the record shows
 * none, the machine's receipt says whether it still waits or was refused.
 */
async function readDeleted(
  owner: EnvironmentsApi,
  environmentId: string,
  earlier: string | null | undefined,
) {
  const record = await owner.getEnvironment({ environmentId });
  if (!record) return record;
  const raw: Record<string, unknown> = { ...record };
  const failed = failedDeletionMark(raw);
  // A failure nobody knew of before may be an old one: the receipt says more.
  const isNew = earlier !== undefined && failed !== earlier;
  if (failed ? isNew : environmentHasDeletionTombstone(raw)) return record;
  const work = (await observeOnOwner(owner, [environmentId]))?.[0];
  if (work?.kind !== "delete") return record;
  if (work.actions.includes("refresh")) return { ...record, lifecycleOperation: "queued" };
  if (!work.actions.includes("review") || !work.failure) return record;
  return { ...record, deletionRequestedAt: work.operationId, deletionError: work.failure };
}

/**
 * Delete environments of one machine from the sidebar, once the user
 * confirmed; one promise for each row. A machine that does not answer within
 * the command node's minute is asked, by reading only, until the deletion has
 * ended. One message for each such environment says so, and then what became
 * of it. A promise rejects with a failure the machine answered at once.
 */
export function deleteEnvironmentRows(
  portal: PortalStore,
  machine: Pick<MachineView, "name">,
  rows: readonly DeletedRow[],
  timing?: Partial<DeletionFollowTiming>,
): Promise<void>[] {
  const machineId = rows[0]!.ref.backendId;
  const owner = nodeEnvironments(portal, machineId);
  const inTurn = <T>(read: () => Promise<T>) => readInSlot(machineId, read);
  // A retry: the failure a row carries is not the answer to this deletion.
  const earlier = earlierFailures(owner, rows);
  // A durable delete receipt, so a lost answer is recovered from the owner.
  const sent = earlier.then(() =>
    runOnOwner(
      owner,
      "delete",
      rows.map(({ ref }) => ref.environmentId),
      false,
      inTurn,
    ),
  );
  sent
    .then(
      (answers) => answers.flatMap(({ lostReply, error }) => [lostReply, error]),
      (error: unknown) => [error],
    )
    .then(withdrawNotices)
    .catch(() => undefined);

  return rows.map(async ({ ref: { environmentId }, name }, index) => {
    try {
      const answer = (await sent).find((entry) => entry.environmentId === environmentId);
      // Without a receipt of its own, only the lost reply is known of it.
      if (answer && !answer.operation && answer.lostReply) throw answer.lostReply;
      // An older machine deletes one by one, and each can lose its own reply.
      if (answer?.error instanceof OutcomeUnknownError) throw answer.error;
      checkLifecycle(answer?.operation ?? null);
      return;
    } catch (error) {
      if (!(error instanceof OutcomeUnknownError || error instanceof WorkInProgressError))
        throw error;
    }
    const mark = (await earlier)[index];
    const what = `“${name}” on ${machine.name}`;
    const message = deletionToast();
    const end = await followDeletion({
      environmentId,
      read: () => inTurn(() => readDeleted(owner, environmentId, mark)),
      earlier: mark,
      timing,
      onWait: (wait) =>
        message.progress(
          `${wait.deleting ? "Still deleting" : "Deleting"} ${what}…`,
          deletionWaitText(machine.name, wait),
        ),
    });
    if (end.outcome === "deleted") message.end(toast.success, `Deleted ${what}.`);
    else if (end.outcome === "failed")
      message.end(toast.error, `Could not delete ${what}`, end.reason);
    else if (end.outcome === "unknown")
      message.end(toast.warning, `Not confirmed: deletion of ${what}`, end.reason);
  });
}

/** As many as one request to a machine may name. */
const MAX_ROWS = 128;

/** The same for rows of one other machine in the sidebar's selection, by selection id. */
export function deleteSelectedRows(
  portal: PortalStore,
  selected: readonly SelectedEnvironment[],
): Map<string, Promise<void>> {
  const { machine } = selected[0]!.remote!;
  const drawn = Array.from(machine.environmentsByProject.values()).flat();
  const rows = selected.map(({ selectionId, name, remote }) => ({
    name,
    ref: remote!.ref,
    deleteFailure: drawn.find((row) => row.key === selectionId)?.deleteFailure ?? null,
  }));
  const runs: Promise<void>[] = [];
  for (let at = 0; at < rows.length; at += MAX_ROWS)
    runs.push(...deleteEnvironmentRows(portal, machine, rows.slice(at, at + MAX_ROWS)));
  return new Map(selected.map(({ selectionId }, index) => [selectionId, runs[index]!]));
}
