import {
  AGENT_MAIL_MAX_MESSAGES_PER_MAILBOX,
  AGENT_MAIL_MAX_PENDING_INJECTS,
  AgentMailError,
  agentMailCapabilities,
  agentMailReleaseRefusal,
  agentMailboxId,
  compareAgentMailStateReports,
  isAgentMailBudgetHeld,
  normalizeAgentMessagingSettings,
  type AgentMailMessage,
  type MailboxDescriptor,
} from "@orkestrator/protocol/agent-mail";
import { COORDINATOR_DELEGATION_HOLD_REASON } from "@orkestrator/protocol/coordinator";
import { ACCOUNT_AUTO_SWITCH_NOTICE_RESOURCE_PREFIX } from "@orkestrator/protocol/agent-account-auto-switch";
import type { StorageContext } from "./context.js";
import type { StorageRepositories } from "./repositories.js";
import { expireMessage, isObsoleteStandingWake } from "./agent-mail-standing-wakes.js";
import {
  AGENT_MAIL_UNVERIFIED_HANDOVER_REASON,
  AgentMailStore,
  exceedsThreadHops,
  findMessage,
  promoteStoredMessages,
  routedMessageWakes,
  type PersistedAgentMailStore,
  type PersistedMailbox,
} from "./agent-mail-store.js";

export type PendingAgentMailInject = {
  mailbox: MailboxDescriptor;
  message: AgentMailMessage;
  deferredUntil?: string;
  /** Present when an earlier dispatch's outcome is unknown and must be confirmed first. */
  verifyRequestId?: string;
  retryAttempts?: number;
  verificationAttempts?: number;
  /**
   * A status notice still inside its coalescing hold, listed only when asked
   * for: it may join a batch going to the same mailbox, never start one.
   */
  coalescingUntil?: string;
  /**
   * An awareness-only notice, listed only when asked for: it may join a batch
   * going to the same mailbox, never start one.
   */
  rideAlong?: true;
  /** The person pressed Deliver now: steer into a running turn rather than wait for it. */
  steerRequested?: true;
  /** The steer this claim or verification belongs to, when it was one. */
  steerRequestId?: string;
};

/**
 * How long a notice that only rides along waits for a batch to ride in. Awareness
 * of an account switch is stale after a day, and a coordinator that never wakes
 * must not collect them without bound.
 */
export const RIDE_ALONG_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * How many riders one mailbox's listing carries beside its waking mail. A batch
 * holds at most ten messages, so this is more than one batch can take.
 */
const RIDE_ALONG_MAX_LISTED_PER_MAILBOX = 20;

/**
 * Awareness only: it may join a batch another message starts, never start one.
 * A person's Deliver now (`userReleasedAt`) makes it an ordinary delivery.
 */
export function isRideAlongMessage(
  message: Pick<AgentMailMessage, "rideAlong" | "userReleasedAt">,
): boolean {
  return message.rideAlong === true && !message.userReleasedAt;
}

function rideAlongExpired(createdAt: string | undefined, now: number): boolean {
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  return Number.isFinite(created) && now - created > RIDE_ALONG_MAX_AGE_MS;
}

/**
 * Awareness nobody has to answer: a ride-along notice, or an automatic
 * account switch's notice that an older build filed before such notices rode
 * along (the same sender). Only retention reads this; delivery still goes by
 * `isRideAlongMessage`.
 */
export function isAwarenessOnlyMessage(
  message: Pick<AgentMailMessage, "rideAlong" | "userReleasedAt" | "from">,
): boolean {
  if (message.userReleasedAt) return false;
  if (message.rideAlong === true) return true;
  return (
    message.from.kind === "system" &&
    message.from.resourceId.startsWith(ACCOUNT_AUTO_SWITCH_NOTICE_RESOURCE_PREFIX)
  );
}

/**
 * Awareness filed as `stored` that outlived the ride-along wait. A coordinator
 * that has never started cannot take mail, so its notices are stored rather
 * than queued, and they once collected until the mailbox refused every new
 * message (`mailbox-backlog-full`).
 */
function isStaleStoredAwareness(message: AgentMailMessage, now: number): boolean {
  return (
    message.placement === "stored" &&
    !message.ackedAt &&
    !message.discardedAt &&
    isAwarenessOnlyMessage(message) &&
    rideAlongExpired(message.createdAt, now)
  );
}

/**
 * Where in a full mailbox to make room for new mail when nothing in it is
 * settled: its oldest awareness notice still waiting, or -1. A notice whose
 * dispatch is being confirmed stays, as `expireStaleRiders` keeps it.
 */
export function oldestEvictableAwareness(
  store: PersistedAgentMailStore,
  mailbox: PersistedMailbox,
): number {
  let found = -1;
  mailbox.messages.forEach((message, index) => {
    if (message.ackedAt || message.discardedAt || !isAwarenessOnlyMessage(message)) return;
    if (message.placement !== "stored" && message.placement !== "pending-inject") return;
    const verifying = store.pendingInject.some(
      (entry) =>
        entry.mailboxId === mailbox.mailboxId &&
        entry.messageId === message.id &&
        entry.verifyRequestId,
    );
    if (verifying) return;
    if (found < 0 || message.createdAt.localeCompare(mailbox.messages[found]!.createdAt) < 0)
      found = index;
  });
  return found;
}

/**
 * Drop ride-along notices that outlived their wait, as `expired`: this
 * mailbox's, or every mailbox's when `mailboxId` is omitted. A notice whose
 * dispatch is still being confirmed stays until its journal answers. Stored
 * awareness that outlived the same wait goes too. Returns the mailboxes that
 * changed.
 */
export function expireStaleRiders(store: PersistedAgentMailStore, mailboxId?: string): string[] {
  const now = Date.now();
  const changed = new Set<string>();
  const mailboxes =
    mailboxId === undefined ? Object.values(store.mailboxes) : [store.mailboxes[mailboxId]];
  for (const mailbox of mailboxes) {
    if (!mailbox) continue;
    for (const message of mailbox.messages) {
      if (!isStaleStoredAwareness(message, now)) continue;
      message.placement = "expired";
      message.discardedAt = new Date(now).toISOString();
      message.revision += 1;
      changed.add(mailbox.mailboxId);
    }
  }
  for (const id of changed) store.mailboxes[id]!.revision += 1;
  store.pendingInject = store.pendingInject.filter((entry) => {
    if (mailboxId !== undefined && entry.mailboxId !== mailboxId) return true;
    if (entry.verifyRequestId) return true;
    const mailbox = store.mailboxes[entry.mailboxId];
    const message = mailbox?.messages.find((candidate) => candidate.id === entry.messageId);
    if (!mailbox || !message || message.placement !== "pending-inject") return true;
    if (!isRideAlongMessage(message) || !rideAlongExpired(message.createdAt, now)) return true;
    message.placement = "expired";
    message.discardedAt = new Date(now).toISOString();
    message.revision += 1;
    mailbox.revision += 1;
    changed.add(entry.mailboxId);
    return false;
  });
  return Array.from(changed);
}

/**
 * Why a rider a newer report of the same state replaced, or a standing wake that
 * no longer applied, was never delivered.
 */
export const AGENT_MAIL_SUPERSEDED_REASON = "superseded";

/**
 * Drop this mailbox's waiting riders whose state a newer notice reports, as
 * `expired`, so at most one report per subject waits and none is delivered after
 * the notice that ended it. One being dispatched or confirmed stays: it may have
 * arrived. `finishAgentMailInject` asks again once that is known. So does one a
 * person released. Returns whether anything changed.
 */
export function retireSupersededRiders(store: PersistedAgentMailStore, mailboxId: string): boolean {
  const mailbox = store.mailboxes[mailboxId];
  if (!mailbox) return false;
  const newest = new Map<string, AgentMailMessage>();
  for (const message of mailbox.messages) {
    const report = message.stateReport;
    if (!report) continue;
    const current = newest.get(report.key)?.stateReport;
    // Equal positions are one retried notice whose reading moved on: the later wins.
    if (!current || compareAgentMailStateReports(current, report) <= 0)
      newest.set(report.key, message);
  }
  const retired = new Set<string>();
  for (const message of mailbox.messages) {
    if (!message.stateReport || newest.get(message.stateReport.key) === message) continue;
    if (!isRideAlongMessage(message) || message.ackedAt || message.discardedAt) continue;
    if (message.placement !== "stored" && message.placement !== "pending-inject") continue;
    const verifying = store.pendingInject.some(
      (entry) =>
        entry.mailboxId === mailboxId && entry.messageId === message.id && entry.verifyRequestId,
    );
    if (verifying) continue;
    message.placement = "expired";
    message.placementReason = AGENT_MAIL_SUPERSEDED_REASON;
    message.discardedAt = new Date().toISOString();
    message.revision += 1;
    retired.add(message.id);
  }
  if (retired.size === 0) return false;
  store.pendingInject = store.pendingInject.filter(
    (entry) => entry.mailboxId !== mailboxId || !retired.has(entry.messageId),
  );
  mailbox.revision += 1;
  return true;
}

/**
 * Delay before retrying a failed delivery: quick at first, then settling at a
 * quarter of an hour. A refused dispatch is retried for as long as the message
 * is retained, so nobody has to press Retry for mail to arrive eventually.
 */
const AGENT_MAIL_RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

export function agentMailRetryDelayMs(attempt: number): number {
  return AGENT_MAIL_RETRY_DELAYS_MS[
    Math.min(Math.max(attempt, 1), AGENT_MAIL_RETRY_DELAYS_MS.length) - 1
  ]!;
}

/**
 * Longest wait before a held delivery is offered again: 2 s, doubling, then
 * every minute. A hold the session's presence cannot see (a Claude CLI still
 * running background work refuses a prompt while its turn reads idle) has no
 * activity edge to end it, so this wait is the only thing between retries.
 * Edges still clear it at once (`resetAgentMailInjectBackoff`).
 */
export const AGENT_MAIL_HELD_BACKOFF_MAX_MS = 60_000;

/**
 * How often a steer the recipient's turn holds is asked about while the agent has
 * not read it. A step can run for many minutes, so these checks never count
 * against `AGENT_MAIL_MAX_VERIFY_ATTEMPTS`.
 */
export const AGENT_MAIL_STEER_WAIT_POLL_MS = 5_000;

/** Inconclusive journal checks before an ambiguous dispatch is given up as failed. */
export const AGENT_MAIL_MAX_VERIFY_ATTEMPTS = 8;

/**
 * When a coalescing hold for this recipient ends: an open window if a notice
 * already started one, otherwise a new one. Joining rather than starting keeps
 * a burst of notices in one delivery instead of a chain of overlapping holds.
 */
export function coalescingWindow(
  store: PersistedAgentMailStore,
  mailboxId: string,
  coalesceMs: number,
): string {
  const now = Date.now();
  const open = store.pendingInject
    .filter(
      (entry) =>
        entry.mailboxId === mailboxId &&
        entry.coalescing === true &&
        entry.retryAt !== undefined &&
        Date.parse(entry.retryAt) > now,
    )
    .map((entry) => entry.retryAt!)
    .sort()[0];
  return open ?? new Date(now + coalesceMs).toISOString();
}

/**
 * Inject scheduling: the queue of mail waiting to be delivered into a turn,
 * its claim/settle cycle, retries and verification, and the holds (stored
 * mail, delegation reports, a replaced coordinator's mail) that release onto
 * it.
 */
export class AgentMailInjects {
  constructor(
    private readonly context: StorageContext,
    private readonly repos: StorageRepositories,
    private readonly store: AgentMailStore,
  ) {}

  /**
   * Make already-stored mail deliverable once a mailbox gains an agent.
   *
   * A coordinator conversation has no provider until its first prompt, and a
   * mailbox with no agent cannot be injected into — so a workflow notice or a
   * worker reply that arrives in the meantime is filed as `stored` and would
   * otherwise sit there for good. Assignment is the moment that becomes
   * deliverable, and this applies exactly the eligibility rule
   * `retryAgentMailInject` uses for the same transition, rather than a looser
   * one that could wake mail the user muted or already acknowledged.
   */
  async promoteStoredAgentMailForMailbox(environmentId: string, tabId: string): Promise<number> {
    const settings = normalizeAgentMessagingSettings(
      (await this.repos.config.loadConfig()).global.agentMessaging,
    );
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailbox = store.mailboxes[agentMailboxId(environmentId, tabId)];
      if (!mailbox) return 0;
      const promoted = promoteStoredMessages(store, mailbox, settings, "all");
      if (promoted === 0) return 0;
      mailbox.revision += 1;
      store.revision += 1;
      await this.store.save(store);
      this.context.changes.announce("agent-mail", mailbox.mailboxId, mailbox.projectId);
      this.context.changes.announceAgentMailSummary([mailbox.projectId]);
      return promoted;
    });
  }

  /** Whether this exact delegation has a worker report waiting to be released. */
  async hasDelegationHeldAgentMail(
    associationId: string,
    coordinatorEnvironmentId: string,
    coordinatorTabId: string,
    workerEnvironmentId: string,
    workerTabId: string,
    { includeClosedMailbox = false }: { includeClosedMailbox?: boolean } = {},
  ): Promise<boolean> {
    const store = await this.store.snapshot();
    const mailbox = store.mailboxes[agentMailboxId(coordinatorEnvironmentId, coordinatorTabId)];
    return Boolean(
      mailbox?.messages.some(
        (message) =>
          ((message.placement === "inject-held" &&
            message.placementReason === COORDINATOR_DELEGATION_HOLD_REASON) ||
            (includeClosedMailbox &&
              mailbox.tombstonedAt &&
              message.placement === "undeliverable" &&
              message.placementReason === "tab-closed")) &&
          (message.coordinatorDelegationId === associationId ||
            message.coordinatorDelegationId === undefined) &&
          (message.from.kind === "tab" || message.from.kind === "node") &&
          message.from.environmentId === workerEnvironmentId &&
          message.from.tabId === workerTabId &&
          !message.ackedAt &&
          !message.discardedAt,
      ),
    );
  }

  /**
   * Release the mail a finished worker sent while its coordinator was waiting.
   *
   * Every held message becomes deliverable at once, oldest first, so the
   * coordinator's next turn sees the whole exchange in order rather than one
   * message now and the rest on later sweeps. The durable delegation wake kind,
   * recorded before this mutation, distinguishes a silent worker from a retry
   * after an earlier pass already released the report.
   */
  async releaseDelegationHeldAgentMail(
    associationId: string,
    coordinatorEnvironmentId: string,
    coordinatorTabId: string,
    workerEnvironmentId: string,
    workerTabId: string,
  ): Promise<number> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailboxId = agentMailboxId(coordinatorEnvironmentId, coordinatorTabId);
      const mailbox = store.mailboxes[mailboxId];
      if (!mailbox) return 0;
      let released = 0;
      const held = mailbox.messages
        .filter(
          (message) =>
            message.placement === "inject-held" &&
            message.placementReason === COORDINATOR_DELEGATION_HOLD_REASON &&
            (message.coordinatorDelegationId === associationId ||
              message.coordinatorDelegationId === undefined) &&
            (message.from.kind === "tab" || message.from.kind === "node") &&
            message.from.environmentId === workerEnvironmentId &&
            message.from.tabId === workerTabId &&
            !message.ackedAt &&
            !message.discardedAt,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const message of held) {
        message.placement = "pending-inject";
        delete message.placementReason;
        message.injectRequestId ??= `mail-inject-${message.id}`;
        message.revision += 1;
        if (
          !store.pendingInject.some(
            (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === message.id,
          )
        ) {
          store.pendingInject.push({ mailboxId, messageId: message.id });
        }
        released += 1;
      }
      if (released === 0) return 0;
      mailbox.revision += 1;
      store.revision += 1;
      await this.store.save(store);
      this.context.changes.announce("agent-mail", mailbox.mailboxId, mailbox.projectId);
      this.context.changes.announceAgentMailSummary([mailbox.projectId]);
      return released;
    });
  }

  /**
   * Release worker mail still held for a delegation nobody owes a wake any
   * more.
   *
   * A report can be held in the instant between its delegation being read as
   * open and that delegation closing with a "finished without a report"
   * notice. The wake then never looks for it, and without this it would stay
   * held for good. `owed` is every delegation still open or closed but not yet
   * woken; anything held for a different delegation is released to deliver as
   * ordinary mail.
   */
  async releaseOrphanedDelegationHolds(owed: ReadonlySet<string>): Promise<number> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      let released = 0;
      const changed = new Set<PersistedMailbox>();
      for (const mailbox of Object.values(store.mailboxes)) {
        for (const message of mailbox.messages) {
          if (
            message.placement !== "inject-held" ||
            message.placementReason !== COORDINATOR_DELEGATION_HOLD_REASON ||
            !message.coordinatorDelegationId ||
            owed.has(message.coordinatorDelegationId) ||
            message.ackedAt ||
            message.discardedAt
          ) {
            continue;
          }
          message.placement = "pending-inject";
          delete message.placementReason;
          message.injectRequestId ??= `mail-inject-${message.id}`;
          message.revision += 1;
          store.pendingInject.push({ mailboxId: mailbox.mailboxId, messageId: message.id });
          changed.add(mailbox);
          released += 1;
        }
      }
      if (released === 0) return 0;
      for (const mailbox of changed) mailbox.revision += 1;
      store.revision += 1;
      await this.store.save(store);
      for (const mailbox of changed) {
        this.context.changes.announce("agent-mail", mailbox.mailboxId, mailbox.projectId);
      }
      this.context.changes.announceAgentMailSummary(
        Array.from(changed, (entry) => entry.projectId),
      );
      return released;
    });
  }

  /**
   * Hand a replaced main coordinator's unhandled mail to the new main.
   *
   * Closing the main tombstones its mailbox, which marks what was waiting there
   * undeliverable — including a worker's report held for a delegation. When a
   * new main starts it collects that mail: a report its delegation still owes
   * goes back to being held for that delegation (which moved with it), mail
   * held by the loop budget or hourly limit stays held, mail whose dispatch to
   * the old main was never confirmed is stored for an explicit release
   * (`AGENT_MAIL_UNVERIFIED_HANDOVER_REASON`), anything else waits for
   * delivery. Acknowledged, discarded and expired mail stays where it was.
   */
  async moveClosedCoordinatorMail(
    coordinatorId: string,
    to: { environmentId: string; tabId: string },
    owedDelegations: ReadonlySet<string>,
  ): Promise<number> {
    const settings = normalizeAgentMessagingSettings(
      (await this.repos.config.loadConfig()).global.agentMessaging,
    );
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const target = store.mailboxes[agentMailboxId(to.environmentId, to.tabId)];
      if (!target || target.tombstonedAt || target.coordinatorRole === "side") return 0;
      const cutoff = Date.now() - settings.retentionDays * 86_400_000;
      let moved = 0;
      for (const mailbox of Object.values(store.mailboxes)) {
        if (
          mailbox === target ||
          mailbox.ownerKind !== "coordinator" ||
          mailbox.coordinatorId !== coordinatorId ||
          (!mailbox.formerMainMessageIds?.length &&
            (!mailbox.tombstonedAt || mailbox.coordinatorRole === "side"))
        ) {
          continue;
        }
        const inherited = mailbox.formerMainMessageIds && new Set(mailbox.formerMainMessageIds);
        const keep: AgentMailMessage[] = [];
        for (const message of mailbox.messages) {
          const waiting =
            message.placement === "pending-inject" ||
            message.placement === "inject-held" ||
            message.placement === "stored" ||
            (message.placement === "undeliverable" &&
              (message.placementReason === "tab-closed" ||
                message.placementReason === AGENT_MAIL_UNVERIFIED_HANDOVER_REASON));
          if (
            !waiting ||
            (message.from.kind === "system" && message.from.recipientIncarnation) ||
            // Keep later mail addressed to the side agent in its own inbox.
            (inherited && !inherited.has(message.id)) ||
            message.ackedAt ||
            message.discardedAt ||
            Date.parse(message.createdAt) < cutoff ||
            target.messages.length >= AGENT_MAIL_MAX_MESSAGES_PER_MAILBOX
          ) {
            keep.push(message);
            continue;
          }
          message.toEnvironmentId = target.environmentId;
          message.toTabId = target.tabId;
          message.toIncarnationId = target.incarnationId;
          // Mail a budget held stays held: only the user's Resume (or the
          // drain, for the hourly limit) releases it, whichever main it is on.
          // Replacing the main is not a Resume, and releasing it here let two
          // coordinators' loop restart in the new main (#2075).
          if (message.placementReason === AGENT_MAIL_UNVERIFIED_HANDOVER_REASON) {
            // The old main may have received it: keep it in the new main's
            // inbox with the reason, never on the inject queue.
            message.placement = "stored";
          } else if (message.placement !== "stored" && !isAgentMailBudgetHeld(message)) {
            const owed =
              message.coordinatorDelegationId !== undefined &&
              owedDelegations.has(message.coordinatorDelegationId);
            const canInject = agentMailCapabilities(
              target.tabType,
              target.agent,
              target.locked,
            ).canInject;
            message.placement = owed ? "inject-held" : canInject ? "pending-inject" : "stored";
            message.placementReason = owed
              ? COORDINATOR_DELEGATION_HOLD_REASON
              : canInject
                ? undefined
                : "recipient-cannot-inject";
            if (!owed && canInject) {
              message.injectRequestId ??= `mail-inject-${message.id}`;
              store.pendingInject.push({ mailboxId: target.mailboxId, messageId: message.id });
            }
          }
          message.revision += 1;
          target.messages.push(message);
          moved += 1;
        }
        if (keep.length !== mailbox.messages.length) {
          store.pendingInject = store.pendingInject.filter(
            (entry) =>
              entry.mailboxId !== mailbox.mailboxId ||
              keep.some((message) => message.id === entry.messageId),
          );
          mailbox.messages = keep;
          if (inherited)
            mailbox.formerMainMessageIds = keep
              .filter((message) => inherited.has(message.id))
              .map((message) => message.id);
          mailbox.revision += 1;
        }
      }
      if (moved === 0) return 0;
      // The new main may already hold a newer report than one that moved in.
      retireSupersededRiders(store, target.mailboxId);
      target.revision += 1;
      store.revision += 1;
      await this.store.save(store);
      this.context.changes.announce("agent-mail", target.mailboxId, target.projectId);
      // Source mailboxes may be any coordinator's: no single project is named.
      this.context.changes.announceAgentMailSummary([undefined]);
      return moved;
    });
  }

  /**
   * `steer`: Deliver now. If the recipient is mid-turn, the next dispatch
   * offers the message to that turn instead of waiting for it to end.
   */
  async retryAgentMailInject(
    environmentId: string,
    tabId: string,
    messageId: string,
    options: { steer?: boolean } = {},
  ): Promise<AgentMailMessage> {
    const settings = normalizeAgentMessagingSettings(
      (await this.repos.config.loadConfig()).global.agentMessaging,
    );
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailboxId = agentMailboxId(environmentId, tabId);
      const mailbox = store.mailboxes[mailboxId];
      const message = mailbox?.messages.find((candidate) => candidate.id === messageId);
      if (!mailbox || !message)
        throw new AgentMailError("message-not-found", "Message not found in this mailbox");
      const resumesLoopBudget = isAgentMailBudgetHeld(message);
      const wakesPending = message.placement === "pending-inject";
      if (message.placement === "stored" && !message.ackedAt && !message.discardedAt) {
        // A person asked for this message, so a refusal says why rather than
        // returning the message unchanged as if something had happened.
        const refusal =
          agentMailReleaseRefusal(message, {
            mutedInbound: mailbox.mutedInbound,
            canInject: agentMailCapabilities(mailbox.tabType, mailbox.agent, mailbox.locked)
              .canInject,
          }) ??
          (exceedsThreadHops(message)
            ? "This thread has reached its reply limit."
            : message.injectDepth !== 0 && !routedMessageWakes(message, mailbox, settings)
              ? "This is an agent's reply to delivered mail; delivering it could start a reply loop."
              : null);
        if (refusal) throw new AgentMailError("policy-denied", refusal);
      }
      const wakesStored =
        message.placement === "stored" && !message.ackedAt && !message.discardedAt;
      if (
        message.placement !== "inject_failed" &&
        !resumesLoopBudget &&
        !wakesPending &&
        !wakesStored
      )
        return message;
      if (wakesPending) {
        const pending = store.pendingInject.find(
          (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === message.id,
        );
        if (pending) {
          delete pending.nextAttemptAt;
          pending.attempts = 0;
          // A person asked: skip the remaining wait. A pending journal check
          // stays, so an ambiguous dispatch is still never sent twice.
          delete pending.retryAt;
        }
      }
      message.placement = "pending-inject";
      if (!wakesPending || wakesStored) delete message.placementReason;
      message.injectRequestId ??= `mail-inject-${message.id}`;
      // A person asked for this message. The drain delivers it once even when
      // the mailbox policy is off, without the caller having to change that
      // policy (which would also change how every later message is routed).
      message.userReleasedAt = new Date().toISOString();
      const released = [message];
      if (resumesLoopBudget) {
        // Resume is one decision for this tab, not one per message: release
        // everything its budgets were holding and start a new budget for every
        // pair it is in. Replies keep their thread identity, and the epoch
        // still cannot move by changing subject or acknowledging mail.
        mailbox.budgetResetSequence = store.revision + 1;
        for (const sibling of mailbox.messages) {
          if (sibling === message || !isAgentMailBudgetHeld(sibling) || sibling.discardedAt)
            continue;
          sibling.placement = "pending-inject";
          delete sibling.placementReason;
          sibling.injectRequestId ??= `mail-inject-${sibling.id}`;
          sibling.userReleasedAt = message.userReleasedAt;
          sibling.revision += 1;
          released.push(sibling);
        }
        for (const entry of released) {
          entry.threadDepth = 0;
          entry.injectDepth = 0;
          entry.autonomousSequence = store.revision + 1;
        }
      }
      for (const entry of released) {
        if (
          !store.pendingInject.some(
            (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === entry.id,
          )
        ) {
          store.pendingInject.push({ mailboxId, messageId: entry.id });
        }
      }
      if (options.steer) {
        const entry = store.pendingInject.find(
          (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === message.id,
        );
        // An unconfirmed dispatch is confirmed first; it is never offered again.
        if (entry && !entry.verifyRequestId) entry.steerRequested = true;
      }
      message.revision += 1;
      mailbox.revision += 1;
      store.revision += 1;
      await this.store.save(store);
      this.context.changes.announce("agent-mail", mailbox.mailboxId, mailbox.projectId);
      this.context.changes.announceAgentMailSummary([mailbox.projectId]);
      return message;
    });
  }

  /** Expire an unused one-pass steer without disturbing a dispatch or its journal. */
  async clearAgentMailSteerRequest(
    environmentId: string,
    tabId: string,
    messageId: string,
  ): Promise<boolean> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const entry = store.pendingInject.find((candidate) => {
        const mailbox = store.mailboxes[candidate.mailboxId];
        return (
          mailbox?.environmentId === environmentId &&
          mailbox.tabId === tabId &&
          candidate.messageId === messageId
        );
      });
      if (!entry?.steerRequested || entry.verifyRequestId) return false;
      delete entry.steerRequested;
      await this.store.save(store);
      return true;
    });
  }

  async listPendingAgentMailInjects(
    limit = 100,
    options: {
      includeDeferred?: boolean;
      includeCoalescing?: boolean;
      /** Also list unconfirmed dispatches whose next check is not due yet. */
      includeVerifying?: boolean;
    } = {},
  ): Promise<PendingAgentMailInject[]> {
    const [store, config] = await Promise.all([
      this.store.snapshot(),
      this.repos.config.loadConfig(),
    ]);
    const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
    const pending: PendingAgentMailInject[] = [];
    const max = Math.max(1, Math.min(limit, AGENT_MAIL_MAX_PENDING_INJECTS));
    /*
     * Riders are gathered apart from the limit, and listed only for a mailbox
     * that also has mail able to start its batch. Counting them against the
     * limit would let a hundred waiting notices fill every snapshot, so the
     * drain would never reach the mail behind them; listing them for a mailbox
     * with nothing else would offer a turn that only acknowledges them.
     */
    const riders = new Map<string, PendingAgentMailInject[]>();
    const starters = new Set<string>();
    const now = Date.now();
    const entries = store.pendingInject.toSorted((a, b) => {
      const aDeferred = a.nextAttemptAt && Date.parse(a.nextAttemptAt) > now ? 1 : 0;
      const bDeferred = b.nextAttemptAt && Date.parse(b.nextAttemptAt) > now ? 1 : 0;
      return aDeferred - bDeferred;
    });
    for (const {
      mailboxId,
      messageId,
      nextAttemptAt,
      retryAt,
      retryAttempts,
      verificationAttempts,
      verifyRequestId,
      coalescing,
      steerRequested,
      steerRequestId,
    } of entries) {
      const held = Boolean(retryAt && Date.parse(retryAt) > now);
      if (
        held &&
        !(coalescing && options.includeCoalescing) &&
        !(verifyRequestId && options.includeVerifying)
      )
        continue;
      const deferred = Boolean(nextAttemptAt && Date.parse(nextAttemptAt) > now);
      if (deferred && !options.includeDeferred) continue;
      const mailbox = store.mailboxes[mailboxId];
      const message = mailbox?.messages.find((candidate) => candidate.id === messageId);
      if (!mailbox || !message || message.placement !== "pending-inject") continue;
      // A rider whose dispatch is unconfirmed is listed like any other entry:
      // confirming it against the journal starts no turn.
      const rideAlong = isRideAlongMessage(message) && !verifyRequestId;
      if (rideAlong && !options.includeCoalescing) continue;
      if (rideAlong && rideAlongExpired(message.createdAt, now)) continue;
      if (!rideAlong && pending.length >= max) continue;
      const entry: PendingAgentMailInject = {
        mailbox: this.repos.agentMailboxes.descriptor(mailbox, settings.defaultInjectPolicy),
        message,
        ...(deferred && nextAttemptAt ? { deferredUntil: nextAttemptAt } : {}),
        ...(verifyRequestId ? { verifyRequestId } : {}),
        ...(retryAttempts ? { retryAttempts } : {}),
        ...(verificationAttempts ? { verificationAttempts } : {}),
        ...(held && retryAt && !verifyRequestId ? { coalescingUntil: retryAt } : {}),
        ...(rideAlong ? { rideAlong: true as const } : {}),
        ...(steerRequested ? { steerRequested } : {}),
        ...(steerRequestId ? { steerRequestId } : {}),
      };
      if (rideAlong) {
        const waiting = riders.get(mailboxId) ?? [];
        if (waiting.length < RIDE_ALONG_MAX_LISTED_PER_MAILBOX) waiting.push(entry);
        riders.set(mailboxId, waiting);
        continue;
      }
      pending.push(entry);
      // Only mail that can start a batch lets its mailbox's riders be listed.
      if (!held && !verifyRequestId) starters.add(mailboxId);
    }
    for (const mailboxId of starters) pending.push(...(riders.get(mailboxId) ?? []));
    return pending;
  }

  /**
   * Expire every ride-along notice that waited longer than
   * `RIDE_ALONG_MAX_AGE_MS`, so a lapsed one stops counting as pending even
   * when no later notice arrives to sweep it, and stored awareness as old
   * (`expireStaleRiders`). Writes only when one lapsed.
   */
  async expireStaleAgentMailRiders(): Promise<number> {
    const snapshot = await this.store.snapshot();
    const now = Date.now();
    const stale =
      snapshot.pendingInject.some((entry) => {
        if (entry.verifyRequestId) return false;
        const message = snapshot.mailboxes[entry.mailboxId]?.messages.find(
          (candidate) => candidate.id === entry.messageId,
        );
        return (
          message?.placement === "pending-inject" &&
          isRideAlongMessage(message) &&
          rideAlongExpired(message.createdAt, now)
        );
      }) ||
      Object.values(snapshot.mailboxes).some((mailbox) =>
        mailbox.messages.some((message) => isStaleStoredAwareness(message, now)),
      );
    if (!stale) return 0;
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const changed = expireStaleRiders(store);
      if (changed.length === 0) return 0;
      store.revision += 1;
      await this.store.save(store);
      for (const mailboxId of changed)
        this.context.changes.announce(
          "agent-mail",
          mailboxId,
          store.mailboxes[mailboxId]?.projectId,
        );
      this.context.changes.announceAgentMailSummary(
        changed.map((mailboxId) => store.mailboxes[mailboxId]?.projectId),
      );
      return changed.length;
    });
  }

  /** Activity edges clear held delivery backoff in writer order. */
  async resetAgentMailInjectBackoff(mailboxId: string): Promise<void> {
    await this.store.enqueue(async () => {
      const store = await this.store.load();
      let changed = false;
      for (const entry of store.pendingInject) {
        if (entry.mailboxId !== mailboxId || !entry.nextAttemptAt) continue;
        delete entry.nextAttemptAt;
        entry.attempts = 0;
        changed = true;
      }
      if (changed) await this.store.save(store);
    });
  }

  async listInterruptedAgentMailInjects(): Promise<PendingAgentMailInject[]> {
    const [store, config] = await Promise.all([
      this.store.snapshot(),
      this.repos.config.loadConfig(),
    ]);
    const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
    const interrupted: PendingAgentMailInject[] = [];
    for (const mailbox of Object.values(store.mailboxes)) {
      for (const message of mailbox.messages) {
        if (message.placement !== "inject-held" || message.placementReason !== "submitting") {
          continue;
        }
        const steerRequestId = store.pendingInject.find(
          (entry) => entry.mailboxId === mailbox.mailboxId && entry.messageId === message.id,
        )?.steerRequestId;
        interrupted.push({
          mailbox: this.repos.agentMailboxes.descriptor(mailbox, settings.defaultInjectPolicy),
          message,
          ...(steerRequestId ? { steerRequestId } : {}),
        });
      }
    }
    return interrupted;
  }

  /** One durable startup attempt per queued item, only for a local family worker. */
  async claimAgentMailWorkerStart(environmentId: string, messageId: string): Promise<boolean> {
    const environment = await this.repos.projects.getEnvironment(environmentId);
    if (
      !environment ||
      environment.environmentType !== "local" ||
      environment.status !== "stopped" ||
      environment.deletionRequestedAt
    )
      return false;
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const located = findMessage(store, messageId);
      const message = located?.message;
      const recipient = located?.mailbox;
      if (
        !message ||
        !recipient ||
        message.from.kind !== "coordinator" ||
        message.route !== "coordinator" ||
        message.placement !== "pending-inject" ||
        !message.recipientStoppedAtSend ||
        message.workerStartAttemptedAt ||
        message.recipientStopGeneration !== (environment.stopGeneration ?? 0) ||
        recipient.coordinatorOrigin !== message.from.environmentId
      )
        return false;
      // A queued batch asks for one start, even if it contains several requests.
      const now = new Date().toISOString();
      for (const mailbox of Object.values(store.mailboxes)) {
        if (mailbox.environmentId !== environmentId) continue;
        for (const item of mailbox.messages) {
          if (
            item.placement === "pending-inject" &&
            item.recipientStopGeneration === message.recipientStopGeneration
          )
            item.workerStartAttemptedAt = now;
        }
      }
      await this.store.save(store);
      return true;
    });
  }

  /**
   * Claim one pending message for dispatch. `joinCoalescing` lets a status
   * notice still inside its coalescing hold ride along with a batch already
   * going to this mailbox: the hold only exists to gather notices into one
   * wake, and that wake is happening now. `steerRequestId` records, with the
   * claim, that this dispatch is a steer, so a restart asks the right journal.
   * `verifyNow` claims an unconfirmed dispatch before its next check is due. A
   * closed pipeline worker mailbox still lets one be confirmed, never dispatched.
   */
  async beginAgentMailInject(
    mailboxId: string,
    messageId: string,
    incarnationId: string,
    verificationRequestId?: string,
    options: { joinCoalescing?: boolean; steerRequestId?: string; verifyNow?: boolean } = {},
  ): Promise<AgentMailMessage | null> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailbox = store.mailboxes[mailboxId];
      const message = mailbox?.messages.find((candidate) => candidate.id === messageId);
      if (
        !mailbox ||
        !message ||
        mailbox.incarnationId !== incarnationId ||
        (mailbox.tombstonedAt && !(mailbox.kind === "pipeline" && verificationRequestId)) ||
        message.toIncarnationId !== incarnationId ||
        message.placement !== "pending-inject"
      )
        return null;
      const resource = message.notice?.resource;
      if (
        message.from.kind === "system" &&
        resource?.kind === "subork" &&
        this.repos.suborks.getSuborkBatch(resource.id)?.delivery === "not-needed"
      ) {
        message.placement = "expired";
        message.discardedAt = new Date().toISOString();
        store.pendingInject = store.pendingInject.filter((entry) => entry.messageId !== messageId);
        await this.store.save(store);
        return null;
      }
      // Confirming an earlier dispatch starts nothing, so it is never refused here.
      if (
        !verificationRequestId &&
        (await isObsoleteStandingWake(this.repos.coordinators, message))
      ) {
        expireMessage(store, mailboxId, message, AGENT_MAIL_SUPERSEDED_REASON);
        mailbox.revision += 1;
        store.revision += 1;
        await this.store.save(store);
        this.context.changes.announce("agent-mail", mailboxId, mailbox.projectId);
        this.context.changes.announceAgentMailSummary([mailbox.projectId]);
        return null;
      }
      const pendingEntry = store.pendingInject.find(
        (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === messageId,
      );
      if (
        pendingEntry?.verifyRequestId !== verificationRequestId ||
        // A rider never starts a dispatch; confirming an earlier one is not a start.
        (isRideAlongMessage(message) && !options.joinCoalescing && !verificationRequestId) ||
        (pendingEntry?.retryAt &&
          Date.parse(pendingEntry.retryAt) > Date.now() &&
          !(options.verifyNow && verificationRequestId) &&
          !(options.joinCoalescing && pendingEntry.coalescing)) ||
        (pendingEntry?.nextAttemptAt && Date.parse(pendingEntry.nextAttemptAt) > Date.now())
      )
        return null;
      message.placement = "inject-held";
      if (pendingEntry) {
        pendingEntry.lastHoldReason = message.placementReason;
        if (options.steerRequestId) pendingEntry.steerRequestId = options.steerRequestId;
      }
      message.placementReason = "submitting";
      await this.store.save(store);
      return message;
    });
  }

  /**
   * Record, on messages this process has claimed, the request id of the
   * dispatch that carries them, so a restart can ask that dispatch's journal.
   */
  async recordAgentMailInjectRequest(
    mailboxId: string,
    messageIds: readonly string[],
    requestId: string,
  ): Promise<void> {
    await this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailbox = store.mailboxes[mailboxId];
      if (!mailbox) return;
      let changed = false;
      for (const message of mailbox.messages) {
        if (
          !messageIds.includes(message.id) ||
          message.placement !== "inject-held" ||
          message.placementReason !== "submitting"
        )
          continue;
        message.injectRequestId = requestId;
        changed = true;
      }
      if (changed) await this.store.save(store);
    });
  }

  async finishAgentMailInject(
    mailboxId: string,
    messageId: string,
    outcome:
      /**
       * `via: "steer"`: it landed in the recipient's running turn. `requestId`:
       * the dispatch that carried it, which for a batch is another message's.
       */
      | { outcome: "accepted"; via?: "steer"; requestId?: string }
      | { outcome: "held"; reason: string }
      | { outcome: "failed"; reason: "ambiguous" | "rejected" }
      /** Refused before it reached the agent: queue it again after a delay. */
      | { outcome: "retry"; reason: string }
      /**
       * Outcome unknown: confirm `requestId` against the journal before
       * resending — the steer journal when `steer` is set. `waiting`: the turn
       * holds the steer and the agent has not read it, which is an answer, so
       * it is asked again soon and never counts as an inconclusive check.
       */
      | { outcome: "verify"; requestId: string; steer?: true; waiting?: true },
  ): Promise<AgentMailMessage | null> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      const mailbox = store.mailboxes[mailboxId];
      const message = mailbox?.messages.find((candidate) => candidate.id === messageId);
      if (
        !mailbox ||
        !message ||
        message.placement !== "inject-held" ||
        message.placementReason !== "submitting"
      )
        return null;
      const pendingIndex = store.pendingInject.findIndex(
        (candidate) => candidate.mailboxId === mailboxId && candidate.messageId === messageId,
      );
      const pendingEntry = pendingIndex >= 0 ? store.pendingInject[pendingIndex] : undefined;
      let announce = true;
      if (outcome.outcome === "accepted") {
        message.placement = "injected";
        message.injectedAt = new Date().toISOString();
        if (outcome.via === "steer") message.injectedVia = "steer";
        // Only now: until it is delivered, each message keeps an id of its own to retry with.
        if (outcome.requestId) message.injectRequestId = outcome.requestId;
        delete message.placementReason;
        if (pendingIndex >= 0) store.pendingInject.splice(pendingIndex, 1);
      } else if (outcome.outcome === "held") {
        const reason = outcome.reason.slice(0, 100);
        const previousReason = pendingEntry?.lastHoldReason;
        message.placement = "pending-inject";
        message.placementReason = reason;
        const attempts = Math.min(6, (pendingEntry?.attempts ?? 0) + 1);
        const delayMs = Math.min(AGENT_MAIL_HELD_BACKOFF_MAX_MS, 2_000 * 2 ** (attempts - 1));
        const next = {
          mailboxId,
          messageId,
          attempts,
          nextAttemptAt: new Date(Date.now() + delayMs).toISOString(),
          lastHoldReason: reason,
          ...(pendingEntry?.coalescing &&
          pendingEntry.retryAt &&
          Date.parse(pendingEntry.retryAt) > Date.now()
            ? { coalescing: true as const, retryAt: pendingEntry.retryAt }
            : {}),
        };
        if (pendingIndex >= 0) store.pendingInject[pendingIndex] = next;
        else store.pendingInject.push(next);
        announce = previousReason !== reason;
      } else if (outcome.outcome === "retry" || outcome.outcome === "verify") {
        const retryAttempts =
          (pendingEntry?.retryAttempts ?? 0) + (outcome.outcome === "retry" ? 1 : 0);
        const waiting = outcome.outcome === "verify" && outcome.waiting === true;
        const verificationAttempts =
          outcome.outcome === "verify" && !waiting
            ? (pendingEntry?.verificationAttempts ?? 0) + 1
            : 0;
        const reason = outcome.outcome === "retry" ? "retrying" : "verifying";
        // `beginAgentMailInject` saved the placement reason it replaced.
        const previousReason = pendingEntry?.lastHoldReason;
        message.placement = "pending-inject";
        message.placementReason = reason;
        const next = {
          mailboxId,
          messageId,
          retryAttempts,
          verificationAttempts,
          retryAt: new Date(
            Date.now() +
              (waiting
                ? AGENT_MAIL_STEER_WAIT_POLL_MS
                : agentMailRetryDelayMs(
                    outcome.outcome === "verify" ? verificationAttempts : retryAttempts,
                  )),
          ).toISOString(),
          lastHoldReason: reason,
          ...(outcome.outcome === "verify" ? { verifyRequestId: outcome.requestId } : {}),
          ...(outcome.outcome === "verify" && outcome.steer
            ? { steerRequestId: outcome.requestId }
            : {}),
          ...(outcome.outcome === "retry" &&
          pendingEntry?.coalescing &&
          pendingEntry.retryAt &&
          Date.parse(pendingEntry.retryAt) > Date.now()
            ? { coalescing: true as const, retryAt: pendingEntry.retryAt }
            : {}),
        };
        if (pendingIndex >= 0) store.pendingInject[pendingIndex] = next;
        else store.pendingInject.push(next);
        announce = previousReason !== reason;
      } else {
        message.placement = "inject_failed";
        message.placementReason = outcome.reason;
        if (pendingIndex >= 0) store.pendingInject.splice(pendingIndex, 1);
      }
      // Back in the queue, a rider may be older than a report accepted meanwhile.
      if (message.stateReport && retireSupersededRiders(store, mailboxId)) announce = true;
      if (announce) {
        message.revision += 1;
        mailbox.revision += 1;
        store.revision += 1;
      }
      await this.store.save(store);
      if (announce) {
        this.context.changes.announce("agent-mail", mailboxId, mailbox.projectId);
        this.context.changes.announceAgentMailSummary([mailbox.projectId]);
      }
      return message;
    });
  }

  async recoverInterruptedAgentMailInjects(): Promise<number> {
    return this.store.enqueue(async () => {
      const store = await this.store.load();
      let recovered = 0;
      for (const mailbox of Object.values(store.mailboxes)) {
        for (const message of mailbox.messages) {
          if (message.placement !== "inject-held" || message.placementReason !== "submitting")
            continue;
          message.placement = "inject_failed";
          message.placementReason = "ambiguous";
          message.revision += 1;
          mailbox.revision += 1;
          recovered += 1;
        }
      }
      if (recovered === 0) return 0;
      store.revision += 1;
      await this.store.save(store);
      this.context.changes.announceAgentMailSummary([undefined]);
      return recovered;
    });
  }
}
