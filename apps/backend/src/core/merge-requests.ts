/**
 * Which of the user's merge requests in a coordinator conversation still count
 * (Authorized merge "On request", docs/architecture/coordinator.md).
 */
import type {
  CoordinatorConversation,
  CoordinatorMergeRequest,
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
    (request.waiting === undefined || request.waiting === true)
  );
}

/**
 * The requests that count now. One counts in the user turn that made it, or
 * for a day while Orkestrator postponed its merge. Malformed entries are none.
 */
export function standingMergeRequests(
  conversation:
    | Pick<CoordinatorConversation, "requestedMerges" | "lastTurnOrigin" | "lastTurnStartedAt">
    | undefined,
  now: number,
): CoordinatorMergeRequest[] {
  const stored: unknown = conversation?.requestedMerges;
  if (!conversation || !Array.isArray(stored)) return [];
  return stored.filter(isMergeRequest).filter((request) => {
    if (!request.waiting)
      return (
        conversation.lastTurnOrigin === "user" &&
        conversation.lastTurnStartedAt === request.requestedAt
      );
    const age = now - Date.parse(request.requestedAt);
    return age >= -CLOCK_SKEW_MS && age < MERGE_REQUEST_MAX_AGE_MS;
  });
}

export function standingMergeRequest(
  conversation: Parameters<typeof standingMergeRequests>[0],
  url: string,
  now: number,
): CoordinatorMergeRequest | undefined {
  return standingMergeRequests(conversation, now).find((request) => sameMergeUrl(request.url, url));
}
