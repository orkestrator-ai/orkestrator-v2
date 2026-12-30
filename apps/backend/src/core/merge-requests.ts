/**
 * Which of the user's merge requests in a coordinator conversation still count
 * (Authorized merge "On request", docs/architecture/coordinator.md).
 */
import {
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorMergeRequest,
} from "@orkestrator/protocol/coordinator";

/** How long a request that waits for tests stands. */
export const MERGE_REQUEST_MAX_AGE_MS = 24 * 60 * 60_000;
/** A clock that was set back does not stretch a request. */
const CLOCK_SKEW_MS = 5 * 60_000;

export const sameMergeUrl = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

function isMergeRequest(value: unknown): value is CoordinatorMergeRequest {
  if (typeof value !== "object" || value === null) return false;
  const request = value as Record<string, unknown>;
  return (
    [request.url, request.requestedAt, request.baseBranch].every(
      (text) => typeof text === "string" && text.length > 0,
    ) &&
    typeof request.headSha === "string" &&
    /^[a-f0-9]{40}$/.test(request.headSha) &&
    (request.epoch === undefined || typeof request.epoch === "string") &&
    (request.waiting === undefined || request.waiting === true)
  );
}

/** Whether both are the same request: one the user made again is another one. */
export const sameMergeRequest = (
  left: CoordinatorMergeRequest,
  right: CoordinatorMergeRequest,
): boolean =>
  sameMergeUrl(left.url, right.url) &&
  left.requestedAt === right.requestedAt &&
  left.headSha === right.headSha &&
  left.baseBranch === right.baseBranch &&
  left.epoch === right.epoch;

interface MergeTurn {
  requestId: string;
  startedAt: string;
  /** The pull requests whose merge was tried, in lower case. */
  attempted: Set<string>;
}

/**
 * What only this process knows about merge requests: which asking turns still
 * run, what they tried, and which merges are on their way to GitHub. Kept in
 * memory on purpose, so that a restart ends every request that does not wait.
 *
 * Conversations go by their runtime id. Each holds at most the turn that runs
 * and the one before it, which a withdrawn send gives back.
 */
export class MergeRequestActivity {
  private readonly turns = new Map<string, MergeTurn[]>();
  private readonly sending = new Set<string>();

  beginTurn(runtimeId: string, requestId: string, startedAt: string): void {
    const before = this.turns.get(runtimeId)?.at(-1);
    this.turns.set(runtimeId, [
      ...(before ? [before] : []),
      { requestId, startedAt, attempted: new Set() },
    ]);
  }

  /** Ends the turns these prompts started, whether they finished or never ran. */
  endTurns(runtimeId: string, requestIds: readonly string[]): void {
    const turns = this.turns.get(runtimeId);
    if (!turns) return;
    const left = turns.filter((turn) => !requestIds.includes(turn.requestId));
    if (left.length > 0) this.turns.set(runtimeId, left);
    else this.turns.delete(runtimeId);
  }

  private turn(runtimeId: string, startedAt: string): MergeTurn | undefined {
    return this.turns.get(runtimeId)?.find((turn) => turn.startedAt === startedAt);
  }

  runs(runtimeId: string, startedAt: string): boolean {
    return this.turn(runtimeId, startedAt) !== undefined;
  }

  noteAttempt(runtimeId: string, request: CoordinatorMergeRequest): void {
    this.turn(runtimeId, request.requestedAt)?.attempted.add(request.url.toLowerCase());
  }

  attempted(runtimeId: string, request: CoordinatorMergeRequest): boolean {
    return (
      request.waiting === true ||
      this.turn(runtimeId, request.requestedAt)?.attempted.has(request.url.toLowerCase()) === true
    );
  }

  /** Marks a merge as sent to GitHub until the returned function is called. */
  beginSending(runtimeId: string, url: string): () => void {
    const key = `${runtimeId}\0${url.toLowerCase()}`;
    this.sending.add(key);
    return () => void this.sending.delete(key);
  }

  isSending(runtimeId: string, url: string): boolean {
    return this.sending.has(`${runtimeId}\0${url.toLowerCase()}`);
  }
}

/** What decides which of a conversation's stored requests count. */
export interface MergeRequestRules {
  now: number;
  /** The project's current On request period (`CoordinatorMergeRequest.epoch`). */
  epoch: string | undefined;
  /** Whether the turn that started then still runs. Asked at the time of use. */
  turnRuns(startedAt: string): boolean;
}

export interface MergeRequestRulesStorage {
  mergeRequestEpoch(projectId: string): Promise<string | undefined>;
  coordinators: { readonly mergeActivity: MergeRequestActivity };
}

export async function mergeRequestRules(
  storage: MergeRequestRulesStorage,
  {
    projectId,
    coordinatorId,
    conversationId,
  }: { projectId: string; coordinatorId: string; conversationId: string },
  now: number,
): Promise<MergeRequestRules> {
  const runtimeId = coordinatorRuntimeId(coordinatorId, conversationId);
  return {
    now,
    epoch: await storage.mergeRequestEpoch(projectId),
    turnRuns: (startedAt) => storage.coordinators.mergeActivity.runs(runtimeId, startedAt),
  };
}

/**
 * The requests that count now. One counts while the user turn that made it
 * runs, or for a day while Orkestrator postponed its merge, and only in the On
 * request period it was made in. Malformed entries are none.
 */
export function standingMergeRequests(
  conversation:
    | Pick<CoordinatorConversation, "requestedMerges" | "lastTurnOrigin" | "lastTurnStartedAt">
    | undefined,
  { now, epoch, turnRuns }: MergeRequestRules,
): CoordinatorMergeRequest[] {
  const stored: unknown = conversation?.requestedMerges;
  if (!conversation || !Array.isArray(stored)) return [];
  return stored.filter(isMergeRequest).filter((request) => {
    if (request.epoch !== epoch) return false;
    if (!request.waiting)
      return (
        conversation.lastTurnOrigin === "user" &&
        conversation.lastTurnStartedAt === request.requestedAt &&
        turnRuns(request.requestedAt)
      );
    const age = now - Date.parse(request.requestedAt);
    return age >= -CLOCK_SKEW_MS && age < MERGE_REQUEST_MAX_AGE_MS;
  });
}

export function standingMergeRequest(
  conversation: Parameters<typeof standingMergeRequests>[0],
  url: string,
  rules: MergeRequestRules,
): CoordinatorMergeRequest | undefined {
  return standingMergeRequests(conversation, rules).find((request) =>
    sameMergeUrl(request.url, url),
  );
}
