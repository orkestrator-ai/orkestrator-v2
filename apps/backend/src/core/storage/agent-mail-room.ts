import {
  AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS,
  AGENT_MAIL_MAX_BODY_BYTES,
  AGENT_MAIL_MAX_IDEMPOTENCY_ROWS,
  AGENT_MAIL_MAX_PENDING_INJECTS,
  AGENT_MAIL_MAX_STORE_BYTES,
  AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS,
  agentMailboxId,
  type AgentMailMessage,
  type AgentMailMessageSummary,
} from "@orkestrator/protocol/agent-mail";
import { budgetSenderOf, mailPairKey } from "./agent-mail-pairs.js";
import type { PersistedAgentMailStore, PersistedMailbox } from "./agent-mail-store.js";

/**
 * Making room in the agent mail store, so a busy machine never stops
 * delivering mail. See "Making room" in docs/architecture/agent-messaging.md.
 *
 * Two limits fill independently: the number of request records, and the size
 * of the whole store. Neither ever costs mail that is still waiting for
 * delivery, or the record that keeps a recent retry from being sent twice.
 */

/** Records removed at once, so a full store makes room once per this many sends. */
export const AGENT_MAIL_RECORD_ROOM = 1_000;
/** How far under the size limit making room aims, for the same reason. */
export const AGENT_MAIL_BYTE_ROOM = Math.floor(AGENT_MAIL_MAX_STORE_BYTES / 10);
/** How far under its limit the shared delivery queue must be before mail counts as working. */
export const AGENT_MAIL_QUEUE_ROOM = AGENT_MAIL_MAX_PENDING_INJECTS / 20;
/** Routed mail this recent counts against its pair's hourly limit. */
const HOURLY_BUDGET_MS = 60 * 60_000;
/** The largest message with its record and routing fields, generously. */
const LARGEST_SEND_BYTES = AGENT_MAIL_MAX_BODY_BYTES * 2;

const SETTLED_PLACEMENTS: ReadonlySet<string> = new Set(["undeliverable", "bounced", "expired"]);

export function isSettledMessage(message: AgentMailMessage): boolean {
  return Boolean(
    message.ackedAt || message.discardedAt || SETTLED_PLACEMENTS.has(message.placement),
  );
}

/** Whether a message can still reach its recipient, so neither it nor its record may go. */
export function isAwaitingDelivery(message: AgentMailMessage, mailbox: PersistedMailbox): boolean {
  if (message.ackedAt || message.discardedAt) return false;
  // A closed main's mail moves to the next main (`moveClosedCoordinatorMail`).
  const inherited = mailbox.ownerKind === "coordinator" && mailbox.coordinatorRole !== "side";
  switch (message.placement) {
    case "pending-inject":
    case "inject-held":
      return true;
    case "stored":
    case "inject_failed":
      return !mailbox.tombstonedAt || inherited;
    case "undeliverable":
      return Boolean(mailbox.tombstonedAt) && inherited;
    default:
      return false;
  }
}

/** Old enough that no retry can come. An unreadable date is kept, as retention keeps it. */
function pastRetries(createdAt: string, now: number): boolean {
  return Date.parse(createdAt) <= now - AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS;
}

function oldestFirst(a: { createdAt: string }, b: { createdAt: string }): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

/**
 * Keys of the request records that can no longer matter, oldest first. One
 * another node may still offer again is not among them, whatever its age.
 */
function removableRecords(store: PersistedAgentMailStore, now: number): string[] {
  const waiting = new Set<string>();
  for (const mailbox of Object.values(store.mailboxes)) {
    for (const message of mailbox.messages) {
      if (isAwaitingDelivery(message, mailbox)) waiting.add(message.id);
    }
  }
  return Object.entries(store.idempotency)
    .filter(
      ([, record]) =>
        pastRetries(record.createdAt, now) &&
        !record.outboxItem &&
        !(record.messageId !== undefined && waiting.has(record.messageId)),
    )
    .sort(([, a], [, b]) => oldestFirst(a, b))
    .map(([key]) => key);
}

/**
 * Makes room for one more request record, removing the oldest that can no
 * longer matter once the store holds `AGENT_MAIL_MAX_IDEMPOTENCY_ROWS`. When
 * every record is protected the store grows instead, up to
 * `AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS`. Changes `store`; `fits` is false
 * only at that higher limit.
 */
export function makeRoomForRecord(
  store: PersistedAgentMailStore,
  now: number,
): { fits: boolean; removed: number } {
  const count = Object.keys(store.idempotency).length;
  if (count < AGENT_MAIL_MAX_IDEMPOTENCY_ROWS) return { fits: true, removed: 0 };
  const excess = count - (AGENT_MAIL_MAX_IDEMPOTENCY_ROWS - AGENT_MAIL_RECORD_ROOM);
  const keys = removableRecords(store, now).slice(0, excess);
  for (const key of keys) delete store.idempotency[key];
  return {
    fits: count - keys.length < AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS,
    removed: keys.length,
  };
}

/**
 * Messages the wake budgets are read from: each pair's newest routed message
 * (its depth and epoch), everything routed in the last hour, and each
 * mailbox's newest delivered message (its injection lineage). Removing one
 * would reset a budget nobody reset.
 */
function budgetEvidence(store: PersistedAgentMailStore, now: number): Set<string> {
  const kept = new Set<string>();
  const newestInPair = new Map<string, AgentMailMessage>();
  for (const mailbox of Object.values(store.mailboxes)) {
    let delivered: AgentMailMessage | undefined;
    for (const message of mailbox.messages) {
      if (message.injectedAt && message.injectedAt > (delivered?.injectedAt ?? "")) {
        delivered = message;
      }
      if (message.autonomousSequence === undefined) continue;
      if (now - Date.parse(message.wakeAdmittedAt ?? message.createdAt) < HOURLY_BUDGET_MS) {
        kept.add(message.id);
      }
      const from = budgetSenderOf(message);
      if (!from) continue;
      const pair = mailPairKey(from, agentMailboxId(message.toEnvironmentId, message.toTabId));
      const newest = newestInPair.get(pair);
      if (!newest || message.autonomousSequence > newest.autonomousSequence!) {
        newestInPair.set(pair, message);
      }
    }
    if (delivered) kept.add(delivered.id);
  }
  for (const message of newestInPair.values()) kept.add(message.id);
  return kept;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function withoutBody(message: AgentMailMessage): AgentMailMessageSummary {
  const { body: _body, ...summary } = message;
  return summary;
}

/**
 * Makes room in a store whose serialized size is `bytes`, over
 * `AGENT_MAIL_MAX_STORE_BYTES`: the oldest settled messages go first, then the
 * oldest delivered ones nobody acknowledged, then request records past their
 * minimum time. A message sent within that time leaves its body-free summary,
 * so a retry still answers with the message it already sent. Changes `store`.
 * Returns the mailboxes that lost messages, by project, and the bytes freed.
 */
export function makeRoomForBytes(
  store: PersistedAgentMailStore,
  bytes: number,
  now: number,
): { freed: number; mailboxes: Map<string, string> } {
  const wanted = bytes - (AGENT_MAIL_MAX_STORE_BYTES - AGENT_MAIL_BYTE_ROOM);
  const mailboxes = new Map<string, string>();
  const removed = new Set<string>();
  let freed = 0;

  type Candidate = { createdAt: string; remove: () => number };
  const settled: Candidate[] = [];
  const delivered: Candidate[] = [];
  const evidence = budgetEvidence(store, now);
  for (const [mailboxId, mailbox] of Object.entries(store.mailboxes)) {
    for (const message of mailbox.messages) {
      if (evidence.has(message.id) || isAwaitingDelivery(message, mailbox)) continue;
      const tier = isSettledMessage(message)
        ? settled
        : message.placement === "injected"
          ? delivered
          : null;
      tier?.push({
        createdAt: message.createdAt,
        remove: () => {
          removed.add(message.id);
          mailboxes.set(mailboxId, mailbox.projectId);
          const size = jsonBytes(message);
          if (pastRetries(message.createdAt, now)) return size;
          const summary = withoutBody(message);
          store.counterparts[message.id] = summary;
          return size - jsonBytes(summary) - message.id.length;
        },
      });
    }
  }
  for (const [messageId, summary] of Object.entries(store.counterparts)) {
    if (!pastRetries(summary.createdAt, now)) continue;
    settled.push({
      createdAt: summary.createdAt,
      remove: () => {
        delete store.counterparts[messageId];
        return jsonBytes(summary);
      },
    });
  }
  for (const tier of [settled, delivered]) {
    tier.sort(oldestFirst);
    for (const candidate of tier) {
      if (freed >= wanted) break;
      freed += candidate.remove();
    }
  }
  for (const mailboxId of mailboxes.keys()) {
    const mailbox = store.mailboxes[mailboxId]!;
    mailbox.messages = mailbox.messages.filter((message) => !removed.has(message.id));
    mailbox.revision += 1;
  }
  if (freed < wanted) {
    for (const key of removableRecords(store, now)) {
      if (freed >= wanted) break;
      freed += jsonBytes(store.idempotency[key]);
      delete store.idempotency[key];
    }
  }
  return { freed, mailboxes };
}

/**
 * Whether the largest message would be accepted now, and more after it: a
 * limit with one place free fills again at the next few sends, which would end
 * the user's alert and raise it anew each minute. Asked only while mail is
 * being refused, to decide when to say it works again. Changes `store`.
 */
export function hasRoomForMail(store: PersistedAgentMailStore, now: number): boolean {
  if (store.pendingInject.length > AGENT_MAIL_MAX_PENDING_INJECTS - AGENT_MAIL_QUEUE_ROOM)
    return false;
  makeRoomForRecord(store, now);
  const records = Object.keys(store.idempotency).length;
  if (records > AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS - AGENT_MAIL_RECORD_ROOM) return false;
  const bytes = jsonBytes(store) + LARGEST_SEND_BYTES;
  return (
    bytes <= AGENT_MAIL_MAX_STORE_BYTES ||
    bytes - makeRoomForBytes(store, bytes, now).freed <= AGENT_MAIL_MAX_STORE_BYTES
  );
}
