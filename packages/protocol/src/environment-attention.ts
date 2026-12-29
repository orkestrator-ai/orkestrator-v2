import type { EnvironmentUnreadReason } from "./contract/domains/environments/models.js";
import { withFailureReason } from "./failure-reasons.js";

/**
 * Backend -> client "an environment needs attention" notifications.
 *
 * The backend raises one event each time it lights an environment's unread
 * badge on its own (an agent finished, failed, is waiting or asked a
 * question, or a terminal-hosted agent finished). A client marking an
 * environment unread is not attention and raises nothing. Clients use it for
 * presentation only (the "agent stopped" and "agent question" sounds, the
 * desktop notifications); the environment snapshot stays authoritative for the
 * badge itself.
 *
 * Exceptions to "one per badge edge", for events the user must not miss: a
 * badge already lit for a reason that needs no input (the agent finished or
 * failed) raises again when an agent then asks a question or waits on the
 * user, and every recorded agent failure raises, whatever the badge already
 * shows. The other way round, turns cut off by one update or restart of
 * Orkestrator raise one event together. A newly recorded credential request
 * also raises independently of the badge edge, since its approval card can be
 * on a background tab.
 *
 * Each event has a unique `attentionId`, so a client that receives it twice
 * (a replayed stream, a reconnect) acts on it once. Events raised while a
 * client was disconnected are not replayed: a missed sound is not state. The
 * one an update or restart raises comes before any client can connect, so the
 * backend also keeps it for the first that asks (`take_interruption_notice`).
 * Content-free: identifiers, a reason and a timestamp only.
 */

export const ENVIRONMENT_ATTENTION_EVENT = "environment-attention";

export const ENVIRONMENT_ATTENTION_REASONS = [
  "agent_finished",
  "agent_failed",
  "agent_waiting",
  "agent_question",
  "terminal_finished",
] as const;

export type EnvironmentAttentionReason = (typeof ENVIRONMENT_ATTENTION_REASONS)[number];

/**
 * Reasons that mean an agent is blocked on the user: it asked a question, or it
 * stopped on an approval, a plan or a prompt it cannot continue past alone.
 */
export const INPUT_NEEDED_ATTENTION_REASONS = [
  "agent_waiting",
  "agent_question",
] as const satisfies readonly EnvironmentAttentionReason[];

export function isInputNeededAttentionReason(
  value: unknown,
): value is (typeof INPUT_NEEDED_ATTENTION_REASONS)[number] {
  return (INPUT_NEEDED_ATTENTION_REASONS as readonly unknown[]).includes(value);
}

/** Reasons that mean an agent, in a chat or a terminal, ended its work normally. */
export function isFinishedAttentionReason(value: unknown): boolean {
  return value === "agent_finished" || value === "terminal_finished";
}

/**
 * Whose failure it is, as its owner recorded it: an agent's in a tab, a build
 * pipeline's, or one nobody attributed (also every failure without a tab from
 * a machine that predates the record).
 */
export type FailureSource = "agent" | "build-pipeline" | "unknown";

const FAILURE_WORDS: Record<FailureSource, string> = {
  agent: "Agent failed",
  "build-pipeline": "Build failed",
  unknown: "Failed",
};

/**
 * The one wording of an unread failure: the environment row, its bell, the
 * attention list, the message on opening it, the desktop notification and the
 * coordinator's list all read it here. With a reason it ends in it, "Agent
 * failed: usage limit reached"; work a planned stop cut off says only that,
 * "Interrupted by an app update". A reason that is not on the fixed list
 * (`failure-reasons.ts`) is left out, whatever it says.
 */
export function failureWords(source: FailureSource, reason?: unknown): string {
  return withFailureReason(FAILURE_WORDS[source], reason);
}

function unreadReasonPriority(reason: EnvironmentUnreadReason): number {
  if (isInputNeededAttentionReason(reason)) return 2;
  return reason === "agent_failed" ? 1 : 0;
}

/** Choose the displayed reason from the entries that are still unread. */
export function preferredUnreadReason(
  environmentReason: EnvironmentUnreadReason | undefined,
  sessions: readonly { reason: EnvironmentUnreadReason }[],
  overflow = false,
): EnvironmentUnreadReason | undefined {
  let reason = environmentReason;
  for (const entry of sessions) {
    if (!reason || unreadReasonPriority(entry.reason) >= unreadReasonPriority(reason)) {
      reason = entry.reason;
    }
  }
  return reason ?? (overflow ? "agent_finished" : undefined);
}

export interface EnvironmentAttentionEvent {
  attentionId: string;
  environmentId: string;
  projectId: string;
  reason: EnvironmentAttentionReason;
  occurredAt: string;
  credentialRequest?: boolean;
  /** The tab it happened in, when its session is known. Absent from older backends. */
  tabId?: string;
  /**
   * Why it failed (`failure-reasons.ts`), when known. An interruption is
   * announced once per planned stop, whatever number of environments it cut
   * off, and is shown quietly.
   */
  failureReason?: string;
}

export function isEnvironmentAttentionReason(value: unknown): value is EnvironmentAttentionReason {
  return (ENVIRONMENT_ATTENTION_REASONS as readonly unknown[]).includes(value);
}

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

export function isEnvironmentAttentionEvent(value: unknown): value is EnvironmentAttentionEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (
    isId(event.attentionId) &&
    isId(event.environmentId) &&
    isId(event.projectId) &&
    isEnvironmentAttentionReason(event.reason) &&
    (event.credentialRequest === undefined || typeof event.credentialRequest === "boolean") &&
    (event.tabId === undefined ||
      (typeof event.tabId === "string" && event.tabId.length > 0 && event.tabId.length <= 2_048)) &&
    (event.failureReason === undefined || isId(event.failureReason)) &&
    typeof event.occurredAt === "string" &&
    event.occurredAt.length <= 64
  );
}

/**
 * Backend -> client "a coordinator was woken for a worker it was waiting on".
 *
 * Raised once per delegation, after the wake (the worker's report, or the notice
 * standing in for one) was delivered to the coordinator. Presentation only, on
 * the same terms as above: `attentionId` is stable for the wake so a client acts
 * on it once, a client that was away hears nothing later, and it is content-free.
 */
export const COORDINATOR_WAKE_ATTENTION_EVENT = "coordinator-wake-attention";

export interface CoordinatorWakeAttentionEvent {
  attentionId: string;
  projectId: string;
  coordinatorId: string;
  occurredAt: string;
}

export function isCoordinatorWakeAttentionEvent(
  value: unknown,
): value is CoordinatorWakeAttentionEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (
    isId(event.attentionId) &&
    isId(event.projectId) &&
    isId(event.coordinatorId) &&
    typeof event.occurredAt === "string" &&
    event.occurredAt.length <= 64
  );
}
