/**
 * What a failed Cursor turn's error says in structured form.
 *
 * Since 1.5.3 every SDK error may carry `retryAfterMs`, and a 429
 * (`RateLimitError`) carries `rateLimit` from the `X-RateLimit-*` headers
 * (`dist/esm/errors.d.ts`). This module reads both into the session's turn
 * failure and its rate-limit window. The SDK wraps errors it rethrows
 * (`wrapSdkError` keeps the original as `cause`), so the cause chain is read
 * too. Matching is by `name`, never by text: the SDK's messages can carry
 * request details.
 *
 * Nothing here retries. A capacity refusal still has no shape to classify on
 * (to-do 1010 task 4); `retryAfterMs` is kept so that backoff can honour it.
 */
import type { NativeAgentRateLimitWindow } from "@orkestrator/protocol/native-agent";
import {
  boundedRetryAfterMs,
  type ProviderFailureReason,
} from "@orkestrator/protocol/provider-failures";
import { stateChanged } from "./state-revision.js";
import type { CursorTurnFailure, SessionState } from "./state.js";

export const CURSOR_RATE_LIMIT_LABEL = "Cursor API requests";

const MAX_CAUSE_DEPTH = 5;

export interface CursorErrorFacts {
  reason?: ProviderFailureReason;
  retryAfterMs?: number;
  rateLimit?: { limit?: number; remaining?: number; reset?: number };
}

/** Each error in `error`'s cause chain, outermost first, bounded. */
export function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    const record = current as Record<string, unknown>;
    if (chain.includes(record)) break;
    chain.push(record);
    current = record.cause;
  }
  return chain;
}

/** The first error in the chain with this `name`. */
export function findNamedError(error: unknown, name: string): Record<string, unknown> | undefined {
  return errorChain(error).find((entry) => entry.name === name);
}

function boundedInteger(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? Math.floor(value)
    : undefined;
}

/** Read what the SDK's error classes say, from the error or its causes. */
export function cursorErrorFacts(error: unknown): CursorErrorFacts {
  const chain = errorChain(error);
  const rateLimited = chain.find((entry) => entry.name === "RateLimitError");
  let retryAfterMs: number | undefined;
  for (const entry of chain) {
    // The shared bound (`boundedRetryAfterMs`, 0 to 24 h, clamped), so the
    // value is the one the backend would accept from the wire anyway.
    retryAfterMs = boundedRetryAfterMs(entry.retryAfterMs);
    if (retryAfterMs !== undefined) break;
  }
  const window =
    rateLimited && typeof rateLimited.rateLimit === "object" && rateLimited.rateLimit !== null
      ? (rateLimited.rateLimit as Record<string, unknown>)
      : undefined;
  const rateLimit = window
    ? {
        ...optional("limit", boundedInteger(window.limit, Number.MAX_SAFE_INTEGER)),
        ...optional("remaining", boundedInteger(window.remaining, Number.MAX_SAFE_INTEGER)),
        ...optional("reset", boundedInteger(window.reset, Number.MAX_SAFE_INTEGER)),
      }
    : undefined;
  return {
    ...(rateLimited ? { reason: "rate-limit" as const } : {}),
    ...optional("retryAfterMs", retryAfterMs),
    ...(rateLimit && Object.keys(rateLimit).length > 0 ? { rateLimit } : {}),
  };
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

/** `X-RateLimit-Reset` is Unix seconds; anything implausible is dropped. */
function resetTime(reset: number | undefined): string | undefined {
  if (reset === undefined) return undefined;
  const ms = reset * 1000;
  // Before 2001 or more than a year out is not a quota window this run hit.
  if (ms < 978_307_200_000 || ms > Date.now() + 366 * 24 * 60 * 60 * 1000) return undefined;
  return new Date(ms).toISOString();
}

/**
 * Record the structured facts of a failure the session now reports as `error`.
 *
 * Always replaces the previous record, so a failure with no structured facts
 * clears a stale reason rather than inheriting it. A rate limit also refreshes
 * the session's request-quota window.
 */
export function recordTurnFailure(
  state: SessionState,
  error: unknown,
  forError: string,
  turnId: string,
  now: number = Date.now(),
): CursorTurnFailure {
  const facts = cursorErrorFacts(error);
  const resetsAt = resetTime(facts.rateLimit?.reset);
  const failure: CursorTurnFailure = {
    forError,
    turnId,
    occurredAt: new Date(now).toISOString(),
    ...(facts.reason ? { reason: facts.reason } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(facts.retryAfterMs !== undefined ? { retryAfterMs: facts.retryAfterMs } : {}),
  };
  state.turnFailure = failure;
  if (facts.reason === "rate-limit") {
    const { limit, remaining } = facts.rateLimit ?? {};
    const usedPercent =
      limit !== undefined && remaining !== undefined && limit > 0 && remaining <= limit
        ? Math.round(((limit - remaining) / limit) * 1000) / 10
        : undefined;
    state.rateLimit = {
      label: CURSOR_RATE_LIMIT_LABEL,
      ...optional("usedPercent", usedPercent),
      ...optional("resetsAt", resetsAt),
      ...optional("limit", limit),
      ...optional("remaining", remaining),
      ...optional("retryAfterMs", facts.retryAfterMs),
      observedAt: now,
    };
  }
  stateChanged(state);
  return failure;
}

/**
 * The `failureReason` / `failedTurn` pair a snapshot carries beside `error`,
 * the same fields the Claude bridge publishes. Empty unless the session is in
 * error with the very text the record was made for.
 */
export function publicTurnFailure(state: SessionState): Record<string, unknown> {
  const failure = state.turnFailure;
  if (state.status !== "error" || !failure || failure.forError !== state.error) return {};
  return {
    ...(failure.reason ? { failureReason: failure.reason } : {}),
    // `bridgeSessionErrorFields` (backend `http-bridge/transport.ts`) reads
    // `resetsAt` and `retryAfterMs` from here onto the error row's `failure`.
    failedTurn: {
      id: failure.turnId,
      occurredAt: failure.occurredAt,
      ...(failure.resetsAt ? { resetsAt: failure.resetsAt } : {}),
      ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
    },
  };
}

/**
 * The quota window as a shared `NativeAgentRateLimitWindow`, while it still
 * says something: until its reset passes, or for an hour when Cursor sent no
 * reset.
 */
export function publicRateLimits(
  state: SessionState,
  now: number = Date.now(),
): NativeAgentRateLimitWindow[] | undefined {
  const window = state.rateLimit;
  if (!window) return undefined;
  const expiresAt = window.resetsAt ? Date.parse(window.resetsAt) : window.observedAt + 3_600_000;
  if (!(expiresAt > now)) return undefined;
  const { observedAt: _observedAt, ...published } = window;
  return [published];
}

/** A turn finished normally: the quota it ran under is no longer exhausted. */
export function clearRateLimitAfterSuccess(state: SessionState): void {
  if (!state.rateLimit) return;
  state.rateLimit = undefined;
  stateChanged(state);
}
