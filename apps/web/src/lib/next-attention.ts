/**
 * "Send and go to next": picks the next tab that needs the user and opens it,
 * on whichever machine it is. Which tabs count, and in what order, is the
 * shared attention list's (`./attention-list`).
 *
 * The two steps are apart on purpose. The destination is chosen before the
 * message is sent, so what the reply changes cannot redirect the user, and it
 * is opened only once the message was accepted.
 */
import { toast } from "sonner";
import { activateAlert, alertMachineAvailable } from "@/lib/alert-navigation";
import {
  isOutstanding,
  leadsToTab,
  rowsToVisitNext,
  type AttentionOrigin,
} from "@/lib/attention-list";
import { isFocusHeldElsewhere } from "@/lib/background-focus";
import { appCommandScope } from "@/lib/node-scope-slots";
import { useAlertsStore, type WindowAlert } from "@/stores/alertsStore";

/** Where to go once the message is accepted: the alerts by id, best first. */
export type NextAttention = readonly string[];

export function chooseNextAttention(origin: AttentionOrigin): NextAttention {
  return rowsToVisitNext(useAlertsStore.getState().rows, origin, appCommandScope().nodeId).map(
    ({ id }) => id,
  );
}

/** The pane calls the same machines "unavailable", so neither offers what the other cannot open. */
function reachable(row: WindowAlert): boolean {
  return (
    alertMachineAvailable(row) &&
    !useAlertsStore.getState().reads.unavailable.some(({ nodeId }) => nodeId === row.nodeId)
  );
}

/**
 * Typing must not go on into the tab the message was sent from, which stays on
 * screen when the next one is in another pane. The tab that opens takes focus
 * itself (`focusComposer`). An open dialog or menu keeps it.
 */
function releaseFocus(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && !isFocusHeldElsewhere()) active.blur();
}

/**
 * Opens the first choice that still needs the user and can be reached. A send
 * can take a while, so one answered elsewhere or gone offline since is passed
 * over. With none left it says so and stays.
 */
export function openNextAttention(next: NextAttention): void {
  const { rows, reads } = useAlertsStore.getState();
  const waiting = next.flatMap((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return row && isOutstanding(row) ? [row] : [];
  });
  const row = waiting.find(reachable);
  if (row) {
    releaseFocus();
    activateAlert(row, { focusComposer: true });
    return;
  }
  const { loading, failed, partial } = reads.environments;
  const incomplete =
    waiting.length > 0 ||
    loading ||
    failed.length > 0 ||
    partial.length > 0 ||
    reads.unavailable.some(({ disabled }) => !disabled);
  const notes = [
    ...(incomplete ? ["Some machines or environments could not be checked."] : []),
    // Setup approval or a failed environment: needs the user, but is no tab to go to.
    ...(rows.some((row) => row.target.kind !== "account" && isOutstanding(row) && !leadsToTab(row))
      ? ["Alerts lists something that is not in a tab."]
      : []),
  ];
  toast.info("Nothing else is waiting for you", {
    id: "send-and-go-to-next",
    ...(notes.length ? { description: notes.join(" ") } : {}),
  });
}
