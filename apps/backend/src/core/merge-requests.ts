/**
 * Which of the user's merge requests in a coordinator conversation still count
 * (Authorized merge "On request", docs/architecture/coordinator.md).
 */
import {
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorMergeRefusal,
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
    (request.turnStartedAt === undefined || typeof request.turnStartedAt === "string") &&
    (request.after === undefined ||
      (Array.isArray(request.after) &&
        request.after.every(
          (item) => typeof item?.url === "string" && typeof item.requestedAt === "string",
        ))) &&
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
  /** The prompt that started it, and the user's steers that asked for a merge in it. */
  requestIds: Set<string>;
  startedAt: string;
  /** The merges that were tried, by request and pull request. */
  attempted: Set<string>;
  /** Why the user's messages in this turn permit no merge, newest last. */
  refused: CoordinatorMergeRefusal[];
}

/** Refusals kept for one turn. */
const MAX_REFUSALS = 100;

/** The `lastTurnStartedAt` of the turn a request was made in. */
const turnOf = (request: CoordinatorMergeRequest): string =>
  request.turnStartedAt ?? request.requestedAt;
const attemptOf = (request: CoordinatorMergeRequest): string =>
  `${request.requestedAt}\0${request.url.toLowerCase()}`;

/**
 * What only this process knows about merge requests: which turns still run,
 * what they tried or may not merge, and which merges are on their way to GitHub. Kept in memory on purpose, so that a
 * restart ends every request that does not wait.
 *
 * Conversations go by their runtime id. Each holds at most the turn that runs
 * and the one before it, which a withdrawn send gives back.
 */
export class MergeRequestActivity {
  /** How long a merge call waits for a message that is still being read. */
  waitLimitMs = 15_000;
  private readonly turns = new Map<string, MergeTurn[]>();
  private readonly sending = new Set<string>();

  beginTurn(
    runtimeId: string,
    requestId: string,
    startedAt: string,
    refused: readonly CoordinatorMergeRefusal[] = [],
  ): void {
    const before = this.turns.get(runtimeId)?.at(-1);
    this.turns.set(runtimeId, [
      ...(before ? [before] : []),
      {
        requestIds: new Set([requestId]),
        startedAt,
        attempted: new Set(),
        refused: [...refused],
      },
    ]);
  }

  /**
   * The user steered the turn that runs, so it also ends when one of these
   * requests does. A turn this process did not see start is known from here on.
   * The returned function takes that back when nothing was delivered.
   */
  joinTurn(runtimeId: string, startedAt: string, requestIds: readonly string[]): () => void {
    const turn = this.turn(runtimeId, startedAt);
    if (!turn) {
      this.beginTurn(runtimeId, requestIds[0]!, startedAt);
      const begun = this.turn(runtimeId, startedAt)!;
      for (const id of requestIds) begun.requestIds.add(id);
      return () => this.keepTurns(runtimeId, (item) => item !== begun);
    }
    const added = requestIds.filter((id) => !turn.requestIds.has(id));
    for (const id of added) turn.requestIds.add(id);
    return () => {
      for (const id of added) turn.requestIds.delete(id);
    };
  }

  /** Ends the turns these requests belong to, whether they finished or never ran. */
  endTurns(runtimeId: string, requestIds: readonly string[]): void {
    this.keepTurns(runtimeId, (turn) => !requestIds.some((id) => turn.requestIds.has(id)));
  }

  private keepTurns(runtimeId: string, keep: (turn: MergeTurn) => boolean): void {
    const left = this.turns.get(runtimeId)?.filter(keep) ?? [];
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
    this.turn(runtimeId, turnOf(request))?.attempted.add(attemptOf(request));
  }

  attempted(runtimeId: string, request: CoordinatorMergeRequest): boolean {
    return (
      request.waiting === true ||
      this.turn(runtimeId, turnOf(request))?.attempted.has(attemptOf(request)) === true
    );
  }

  /** Keeps why the newest turn may not merge, for the answer to a later try in it. */
  noteRefused(runtimeId: string, ...refused: CoordinatorMergeRefusal[]): void {
    const turn = this.turns.get(runtimeId)?.at(-1);
    if (turn) turn.refused = [...turn.refused, ...refused].slice(-MAX_REFUSALS);
  }

  /** Why the turn may not merge this pull request, when the user did ask for it. */
  refusal(runtimeId: string, startedAt: string | undefined, url: string): string | undefined {
    const refused = (startedAt && this.turn(runtimeId, startedAt)?.refused) || [];
    return (
      refused.findLast((item) => sameMergeUrl(item.url, url)) ??
      refused.findLast((item) => item.url === undefined)
    )?.reason;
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
 * The requests that count now. One counts while the turn it was made in runs,
 * or for a day while Orkestrator postponed its merge, and only in the On
 * request period it was made in. That turn is the user's own, or whichever one
 * they sent the message into. Malformed entries are none.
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
        (request.turnStartedAt !== undefined || conversation.lastTurnOrigin === "user") &&
        conversation.lastTurnStartedAt === turnOf(request) &&
        turnRuns(turnOf(request))
      );
    const age = now - Date.parse(request.requestedAt);
    return age >= -CLOCK_SKEW_MS && age < MERGE_REQUEST_MAX_AGE_MS;
  });
}

/**
 * Whether the user sent a merge instruction into the turn that is the newest
 * one. It may not have arrived, and permits no merge: that is
 * `assertSteeredMerge` and `standingMergeRequests`.
 */
export function mergeSteeredIntoTurn(
  conversation: Partial<Pick<CoordinatorConversation, "sentMerges" | "lastTurnStartedAt">>,
): boolean {
  const { sentMerges, lastTurnStartedAt } = conversation;
  return (
    typeof lastTurnStartedAt === "string" &&
    Array.isArray(sentMerges) &&
    sentMerges.some((entry) => entry?.turn?.startedAt === lastTurnStartedAt && !entry.turn.ended)
  );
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
