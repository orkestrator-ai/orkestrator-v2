import { useEffect, useRef, useState } from "react";
import { Inbox, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  FLOATING_NOTICE_ACTION,
  FloatingNotice,
  type FloatingNoticeTone,
} from "@/components/ui/floating-notice";
import type { AgentMailApi } from "@/lib/backend/agent-mail";
import { useAgentMailStore } from "@/stores/agentMailStore";
import { agentMailSenderLabel } from "@/lib/chat/client-only-messages";
import { deliverNowNotice, formatAgentMailTime, useAgentMailScope } from "./agent-mail-ui";
import {
  AGENT_MAIL_HOURLY_LIMIT_REASON,
  AGENT_MAIL_PLAN_MODE_REASON,
  agentMailAwaitingAgent,
  agentMailReleaseRefusal,
  isAgentMailBudgetHeld,
} from "@orkestrator/protocol/agent-mail";
import { COORDINATOR_DELEGATION_HOLD_REASON } from "@orkestrator/protocol/coordinator";

/** One summary read in flight per node, keyed by that node's store action (plan item 3010). */
const summaryHydrations = new WeakMap<() => Promise<void>, Promise<void>>();

function ensureSummaryHydrated(refresh: () => Promise<void>): void {
  if (summaryHydrations.has(refresh)) return;
  summaryHydrations.set(
    refresh,
    refresh()
      .catch(() => undefined)
      .finally(() => {
        summaryHydrations.delete(refresh);
      }),
  );
}

export function AgentMailBanner({
  environmentId,
  tabId,
  agentAvailable = true,
  deliveryHeldReason,
}: {
  environmentId: string;
  tabId: string;
  agentAvailable?: boolean;
  /** This recipient can be read, but delivery waits for this hold to clear. */
  deliveryHeldReason?: string;
}) {
  const mailboxId = `${environmentId}\0${tabId}`;
  const entry = useAgentMailStore((state) => state.summary.get(mailboxId));
  const mailbox = useAgentMailStore((state) => state.mailboxes.get(mailboxId));
  const refreshMailbox = useAgentMailStore((state) => state.refreshMailbox);
  const refreshSummary = useAgentMailStore((state) => state.refreshSummary);
  const { api } = useAgentMailScope();
  const [dismissedRevision, setDismissedRevision] = useState<number>();
  const [actionError, setActionError] = useState<string>();
  /*
   * One action at a time (FB-10d). The ref is set in the frame of the press,
   * so a second press before the re-render sends nothing; the state disables
   * the buttons until the action and its refresh have finished.
   */
  const actionBusyRef = useRef(false);
  const [actionBusy, setActionBusy] = useState(false);
  const runExclusive = (action: () => Promise<void>) => {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    // Each action reports its own failure; this only releases the buttons.
    void action()
      .catch(() => undefined)
      .finally(() => {
        actionBusyRef.current = false;
        setActionBusy(false);
      });
  };

  useEffect(() => ensureSummaryHydrated(refreshSummary), [refreshSummary]);

  useEffect(() => {
    if (
      !entry ||
      (entry.pendingInjectCount === 0 &&
        entry.failedInjectCount === 0 &&
        entry.agentUnackedCount === 0)
    )
      return;
    void refreshMailbox(environmentId, tabId).catch(() => undefined);
  }, [entry, environmentId, refreshMailbox, tabId]);

  // The API requests the complete bounded mailbox. A cached/default page is
  // insufficient both to count riders and to find an older held report.
  if (
    !entry ||
    dismissedRevision === entry.revision ||
    !mailbox ||
    mailbox.offset !== 0 ||
    mailbox.messages.length < mailbox.total
  )
    return null;
  const messages = mailbox.messages.filter((message) => !message.discardedAt);
  const failed = messages.find((message) => message.placement === "inject_failed");
  const failedCount = messages.filter((message) => message.placement === "inject_failed").length;
  const paused = messages.find(isAgentMailBudgetHeld);
  // Awareness notices (an account switch, a watched PR's checks) wait to ride along with the next
  // turn something else starts, and the transcript already lists them. They
  // are not mail the person is waiting on, so they never speak for the card or
  // take its Deliver now: on a coordinator holding a worker's report, they
  // used to name the switch and release it instead of the report.
  const riders = messages.filter(
    (message) =>
      message.placement === "pending-inject" &&
      message.rideAlong === true &&
      !message.userReleasedAt,
  );
  const pending = messages.find(
    (message) => message.placement === "pending-inject" && !riders.includes(message),
  );
  const pendingCount = messages.filter(
    (message) =>
      (message.placement === "pending-inject" ||
        (message.placement === "inject-held" &&
          (isAgentMailBudgetHeld(message) ||
            message.placementReason === COORDINATOR_DELEGATION_HOLD_REASON))) &&
      !riders.includes(message),
  ).length;
  const delegationHeld = messages.find(
    (message) =>
      message.placement === "inject-held" &&
      message.placementReason === COORDINATOR_DELEGATION_HOLD_REASON,
  );
  const capabilities = mailbox?.descriptor.capabilities;
  const awaitingAgent = capabilities
    ? messages.filter((message) => agentMailAwaitingAgent(message, capabilities))
    : [];
  // Mail the policy left in the inbox. Delivered and expired mail the agent
  // never acknowledged is not waiting, so it is not counted here.
  const inInbox =
    awaitingAgent.length === 0 && mailbox?.descriptor.injectPolicy === "off"
      ? messages.filter(
          (message) => message.placement === "stored" && !message.ackedAt && !message.discardedAt,
        )
      : [];
  const refusalOf = (message: (typeof messages)[number]) =>
    mailbox
      ? agentMailReleaseRefusal(message, {
          mutedInbound: mailbox.descriptor.mutedInbound,
          canInject: mailbox.descriptor.capabilities.canInject,
        })
      : null;
  const releasable = inInbox.filter((message) => !refusalOf(message));
  const blockedCount = inInbox.length - releasable.length;
  // Nothing in the inbox can be delivered: the card shows the warning tone.
  const undeliverable = releasable.length === 0 && blockedCount > 0;
  if (
    !failed &&
    !paused &&
    !pending &&
    inInbox.length === 0 &&
    awaitingAgent.length === 0 &&
    pendingCount === 0 &&
    failedCount === 0
  )
    return null;
  const descriptor = mailbox?.descriptor;
  const refresh = () => Promise.all([refreshMailbox(environmentId, tabId), refreshSummary()]);
  const reportActionError = (action: string, error: unknown) => {
    setActionError(error instanceof Error ? error.message : String(error));
    toast.error(`Could not ${action}`, {
      description: error instanceof Error ? error.message : String(error),
    });
  };
  const retry = async (messageId: string) => {
    setActionError(undefined);
    try {
      await api.retryAgentMailInject(environmentId, tabId, messageId);
      await refresh();
    } catch (error) {
      reportActionError("retry message delivery", error);
    }
  };
  const discard = async (messageId: string) => {
    setActionError(undefined);
    try {
      await api.discardAgentMailInject(environmentId, tabId, messageId);
      await refresh();
    } catch (error) {
      reportActionError("discard message", error);
    }
  };
  const deliver = async () => {
    // A pending message is already queued with the rest; releasing it steers
    // the queue. Inbox mail is released message by message, all of it.
    // Snapshots sort newest first, retaining send order for timestamp ties.
    // Stable ascending sort keeps that tie order while releasing context first.
    const deliverable = pending
      ? [pending]
      : releasable.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (deliverable.length === 0) return;
    setActionError(undefined);
    const failures: string[] = [];
    let result: Awaited<ReturnType<AgentMailApi["deliverAgentMailNow"]>> | undefined;
    for (const message of deliverable) {
      try {
        result = await api.deliverAgentMailNow(environmentId, tabId, message.id);
      } catch (error) {
        failures.push(`${message.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Reconcile even after partial success or a refusal; queued mail may have
    // changed while requests were in flight.
    try {
      await refresh();
    } catch (error) {
      failures.push(`Refresh: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (failures.length > 0) {
      reportActionError("deliver messages", new Error(failures.join("; ")));
    } else {
      const notice = result ? deliverNowNotice(result) : null;
      if (notice) toast.info(notice.title, { description: notice.description });
    }
  };
  let text = "Message waiting";
  if (failed) text = `Delivery failed: ${failed.placementReason || "unknown reason"}`;
  else if (paused)
    text =
      paused.placementReason === AGENT_MAIL_HOURLY_LIMIT_REASON
        ? "Delivery paused: hourly limit · resumes on its own"
        : "Delivery paused: loop budget";
  else if (deliveryHeldReason) text = `Delivery waiting: ${deliveryHeldReason}`;
  else if (pending?.placementReason === "retrying")
    text = "Delivery was refused · retrying automatically";
  else if (pending?.placementReason === "verifying")
    text = "Checking whether the last delivery arrived · retries automatically";
  else if (pending?.placementReason === "steer-unsupported")
    text = "This agent can't take messages mid-turn · delivers when the turn ends";
  else if (pending?.placementReason === "steer-too-large")
    text = "Message too large for mid-turn delivery · delivers in full when the turn ends";
  else if (pending?.placementReason === "steer-refused")
    text = "Couldn't deliver into the running turn · delivers when the turn ends";
  else if (pending?.placementReason === AGENT_MAIL_PLAN_MODE_REASON)
    text = "Delivery waits while this tab is in Plan mode";
  else if (delegationHeld) text = "Worker report waiting · delivers when the worker turn ends";
  else if (awaitingAgent.length > 0)
    text = `${awaitingAgent.length} message${awaitingAgent.length === 1 ? "" : "s"} in inbox · ${agentAvailable ? "waiting for an agent" : "enable a qualified agent in Settings"}`;
  else if (descriptor?.presence === "draft") text = "Delivery waits while this draft has focus";
  else if (pending)
    text = `${pendingCount} message${pendingCount === 1 ? "" : "s"} waiting · delivers when this agent is idle`;
  else if (releasable.length > 0) {
    const count = releasable.length;
    text = `${count} message${count === 1 ? "" : "s"} in inbox · pull only`;
    if (blockedCount > 0) text += ` · ${blockedCount} can't be delivered`;
  } else if (blockedCount > 0)
    text = `${blockedCount} message${blockedCount === 1 ? "" : "s"} in inbox · ${refusalOf(inInbox[0]!)}`;
  else
    text = `${pendingCount} message${pendingCount === 1 ? "" : "s"} waiting · delivers when this agent is idle`;

  if (deliveryHeldReason && (failed || paused)) text += ` · ${deliveryHeldReason}`;

  const tone: FloatingNoticeTone = failed
    ? "error"
    : paused || awaitingAgent.length > 0 || undeliverable
      ? "warning"
      : "info";
  const count = Math.max(1, awaitingAgent.length || inInbox.length || pendingCount + failedCount);
  const newest =
    failed ??
    paused ??
    pending ??
    delegationHeld ??
    awaitingAgent[0] ??
    releasable[0] ??
    inInbox[0];
  const discardable = failed ?? paused ?? pending;

  const actions = (
    <>
      {failed && (
        <Button
          size="sm"
          variant="secondary"
          className={FLOATING_NOTICE_ACTION}
          disabled={actionBusy || deliveryHeldReason !== undefined}
          aria-busy={actionBusy || undefined}
          onClick={() => runExclusive(() => retry(failed.id))}
        >
          <RotateCcw className="size-3" />
          Retry
        </Button>
      )}
      {paused && (
        <Button
          size="sm"
          variant="secondary"
          className={FLOATING_NOTICE_ACTION}
          disabled={actionBusy || deliveryHeldReason !== undefined}
          aria-busy={actionBusy || undefined}
          onClick={() => runExclusive(() => retry(paused.id))}
        >
          Resume
        </Button>
      )}
      {!deliveryHeldReason && (pending || releasable.length > 0) && (
        <Button
          size="sm"
          variant="secondary"
          className={FLOATING_NOTICE_ACTION}
          disabled={actionBusy}
          aria-busy={actionBusy || undefined}
          onClick={() => runExclusive(deliver)}
        >
          Deliver now
        </Button>
      )}
      {discardable && (
        <Button
          size="sm"
          variant="ghost"
          className={FLOATING_NOTICE_ACTION}
          disabled={actionBusy}
          aria-busy={actionBusy || undefined}
          onClick={() => runExclusive(() => discard(discardable.id))}
        >
          Discard
        </Button>
      )}
    </>
  );
  const sender = newest ? agentMailSenderLabel(newest.from) : undefined;
  const time = newest ? formatAgentMailTime(newest.createdAt) : "";

  return (
    <FloatingNotice
      tone={tone}
      label="Agent mail"
      summary={text}
      icon={Inbox}
      pill={count}
      onDismiss={() => setDismissedRevision(entry.revision)}
      dismissLabel="Dismiss agent mail notice"
      actions={actions}
    >
      {/* Wraps rather than truncates: the reason is what the person acts on. */}
      <p>{text}</p>
      {newest && (
        <div className="mt-2 border-t border-border pt-2">
          <p className="truncate text-muted-foreground">
            {sender}
            {time ? ` · ${time}` : ""}
          </p>
          {newest.subject && (
            <p className="mt-0.5 line-clamp-2 text-foreground/90">{newest.subject}</p>
          )}
        </div>
      )}
      {actionError && (
        <p role="alert" className="mt-2 line-clamp-3 text-failure" title={actionError}>
          {actionError}
        </p>
      )}
    </FloatingNotice>
  );
}
