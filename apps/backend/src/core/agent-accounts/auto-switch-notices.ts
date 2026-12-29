import {
  ACCOUNT_AUTO_SWITCH_NOTICE_RESOURCE_PREFIX,
  autoSwitchNoticeText,
  type AgentAccountAutoSwitchedEvent,
} from "@orkestrator/protocol/agent-account-auto-switch";
import {
  AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS,
  AgentMailError,
  refusedForGood,
  wasAlreadySent,
} from "@orkestrator/protocol/agent-mail";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import {
  coordinatorMainConversation,
  coordinatorRuntimeId,
  isLiveCoordinatorWork,
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorWorkflowAssociation,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import type { AgentMailNotice } from "@orkestrator/protocol/agent-mail";
import { noticeText } from "@orkestrator/protocol/coordinator-notices";
import type { AgentMailOutboxItem, StorageService } from "../storage/index.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("agent-accounts");

/** How recently a coordinator took a turn for a switch to concern it. */
const RECENT_TURN_MS = 24 * 60 * 60_000;

/** Whether this coordinator has unfinished work or took a turn in the last day. */
function isInUse(
  workspace: CoordinatorWorkspace,
  workflows: readonly CoordinatorWorkflowAssociation[],
  now: number,
): boolean {
  return (
    workspace.conversations.some(({ statusTurn, lastTurnStartedAt }) => {
      // Answering a status question from Orkestrator is not use.
      const at = statusTurn ? statusTurn.previousTurnStartedAt : lastTurnStartedAt;
      return at !== undefined && now - Date.parse(at) < RECENT_TURN_MS;
    }) ||
    workflows.some((item) => item.coordinatorId === workspace.id && isLiveCoordinatorWork(item))
  );
}

/**
 * Tell the coordinators in use on this node about an automatic switch, as a
 * workflow notice through the mail store: the open main of each project with
 * unfinished work or a turn in the last day. Orkestrator's own conversation
 * is never among them, because it takes no notices. It belongs to no repository, so it
 * starts no coordinator (`CoordinatorNoticeRouter`), and the switch never waits on
 * one. Mail that is turned off or refused for one coordinator does not stop the
 * others hearing. With `requireDelivery` a failure that may pass is raised, so the
 * sender can try again, once every coordinator has been tried. A refusal that
 * cannot change (`refusedForGood`) and a full mailbox are never raised: retrying
 * cannot help. They are logged and added to `refusedBy`, and a retry that passes
 * the same set does not ask those coordinators again.
 * Nor is a request id already used for this switch: it was delivered. A leaf's
 * notice of a switch over a day old is dropped as delivered: it is no news, and
 * the record that it reached a coordinator may be gone.
 */
export async function mailAutoSwitchNotice(
  storage: Pick<StorageService, "sendAgentMail"> & {
    coordinators: Pick<StorageService["coordinators"], "getCoordinatorReconciliationState">;
  },
  event: AgentAccountAutoSwitchedEvent,
  machineName: string,
  options: {
    /** On a leaf, whether this project's coordinator is the one that hears it. */
    hearsHere?(projectId: string): Promise<boolean>;
    /** The coordinator this move was made for. */
    quietProjectId?: string;
    /** Let notices about one limit, such as this and its stop, land as one wake. */
    coalesceMs?: number;
    requireDelivery?: boolean;
    /** Main conversations that refused this switch on an earlier attempt; added to here. */
    refusedBy?: Set<string>;
    /** The leaf's outbox item this notice came from. */
    outboxItem?: AgentMailOutboxItem;
  } = {},
): Promise<void> {
  const now = Date.now();
  if (options.outboxItem && now - Date.parse(event.at) > AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS) return;
  const { workspaces, workflows } = await storage.coordinators.getCoordinatorReconciliationState();
  const platformLabel = AGENT_PLATFORM_LABELS[event.platform];
  const { subject, body } = autoSwitchNoticeText({
    platformLabel,
    machineName,
    from: event.from,
    to: event.to,
    reason: event.reason,
  });
  // The transcript draws this as one line from these facts, and it rides in
  // the coordinator's next batch instead of starting a turn that only
  // acknowledges it.
  const notice: AgentMailNotice = {
    resource: {
      kind: "account-switch",
      id: event.platform,
      label: noticeText(machineName, 120) ?? "this machine",
    },
    accountSwitch: {
      provider: platformLabel,
      from: noticeText(event.from, 120) ?? "another account",
      to: noticeText(event.to, 120) ?? "another account",
    },
    state: "account-switched",
    tone: "info",
  };
  const retryable: unknown[] = [];
  await Promise.all(
    workspaces.map(async (workspace) => {
      const main = coordinatorMainConversation(workspace);
      if (!main || workspace.projectId === options.quietProjectId) return;
      if (workspace.projectId === ORKESTRATOR_WORKSPACE_ID) return;
      if (options.refusedBy?.has(main.id)) return;
      if (!isInUse(workspace, workflows, now)) return;
      if (options.hearsHere && !(await options.hearsHere(workspace.projectId))) return;
      await storage
        .sendAgentMail(
          {
            kind: "system",
            projectId: workspace.projectId,
            source: "workflow",
            resourceId: `${ACCOUNT_AUTO_SWITCH_NOTICE_RESOURCE_PREFIX}${event.platform}`,
          },
          {
            requestId:
              `account-auto-switch:${main.id}:${machineName}:${event.platform}:${event.at}`.slice(
                0,
                200,
              ),
            toEnvironmentId: coordinatorRuntimeId(workspace.id, main.id),
            toTabId: main.tabId,
            subject,
            body,
          },
          {
            notice,
            rideAlong: true,
            ...(options.outboxItem ? { outboxItem: options.outboxItem } : {}),
            ...(options.coalesceMs !== undefined ? { coalesceMs: options.coalesceMs } : {}),
          },
        )
        .catch((error: unknown) => {
          // The request id names this switch for this coordinator, so a conflict
          // means it was already placed, in words an earlier build rendered
          // differently. It was delivered: raising it kept a leaf's notice in
          // the outbox, conflicting on every collect, for good.
          if (wasAlreadySent(error)) return;
          // A mailbox full of mail that needs an answer will not take awareness
          // on a retry either. Raising it, or a refusal for good, kept the leaf's
          // notice in its outbox and retried it, and every switch after it, for good.
          const full = error instanceof AgentMailError && error.code === "mailbox-backlog-full";
          const canPass = !full && !refusedForGood(error);
          if (options.requireDelivery && canPass) {
            // The sender logs what it retries.
            retryable.push(error);
            return;
          }
          options.refusedBy?.add(main.id);
          log.warn("switch-notice.failed", {
            audience: "coordinator",
            ...(error instanceof AgentMailError ? { code: error.code } : {}),
          });
        });
    }),
  );
  if (retryable.length > 0) throw retryable[0];
}
