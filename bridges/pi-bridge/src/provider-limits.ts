/**
 * Provider rate limits from Pi's `after_provider_response` hook.
 *
 * Since Pi 1.6.1 the hook fires for every provider HTTP response, error
 * responses (4xx/5xx) and retried attempts included, on OpenAI, Azure OpenAI,
 * Anthropic and Google models as well as the providers that already reported
 * them (OpenAI Codex, Mistral, Radius, Bedrock). Coverage depends on provider
 * and transport: some report empty headers. The event is
 * `{ type: "after_provider_response", status, headers }`.
 *
 * Two things are read from it, and only as parsed numbers and timestamps — no
 * raw header value is ever copied:
 *
 * - rate-limit windows (`limit`, `remaining`, `resetsAt`, `usedPercent`) from
 *   the `x-ratelimit-*` family (OpenAI style, per requests/tokens, and the
 *   generic unsuffixed form) and `anthropic-ratelimit-*`, published as the
 *   shared `rateLimits` on `/status`;
 * - on a 4xx/5xx, the wait the provider asked for (`retry-after-ms`,
 *   `retry-after` in seconds or as an HTTP date), as `retryAfterMs` on the
 *   turn's failure record, bounded to a day.
 */
import type { NativeAgentRateLimitWindow } from "@orkestrator/protocol/native-agent";
import { stateChanged } from "./observation.js";
import type { SessionState } from "./state.js";

/**
 * The shared window with the fields shapes.md §5 adds, held bridge-side until
 * the shared type carries them.
 */
export type PiRateLimitWindow = NativeAgentRateLimitWindow & {
  limit?: number;
  remaining?: number;
  retryAfterMs?: number;
};

/** A day: a longer wait is a usage limit, not a retry. */
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000;
/** Windows kept per session, newest last. */
const MAX_WINDOWS = 8;

type Headers = Record<string, string | undefined>;

function lowerHeaders(headers: unknown): Headers {
  const result: Headers = {};
  if (!headers || typeof headers !== "object") return result;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === "string") result[name.toLowerCase()] = value.trim();
  }
  return result;
}

function count(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function bounded(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(ms));
}

/** `6m0s`, `1.5s`, `20ms`, `1h2m` (OpenAI's reset form) to milliseconds. */
function goDuration(value: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?(?:h|ms|m|s))+$/.test(value)) return undefined;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)) {
    const number = Number(amount);
    total +=
      unit === "h"
        ? number * 3_600_000
        : unit === "m"
          ? number * 60_000
          : unit === "s"
            ? number * 1_000
            : number;
  }
  return total;
}

/**
 * A reset header as an absolute time: a duration (`6m0s`), seconds from now,
 * epoch seconds, or an ISO date (Anthropic). `undefined` when unreadable.
 */
function resetTime(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const duration = goDuration(value);
  if (duration !== undefined) return now + duration;
  const seconds = count(value);
  if (seconds !== undefined) {
    // Epoch seconds are a time; anything shorter than a year is a delay.
    return seconds > 1e9 ? seconds * 1_000 : now + seconds * 1_000;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The wait a response asked for, from `retry-after-ms` or `retry-after`. */
export function retryAfterMsFromHeaders(headers: unknown, now = Date.now()): number | undefined {
  const lower = lowerHeaders(headers);
  const ms = count(lower["retry-after-ms"]);
  if (ms !== undefined) return bounded(ms);
  const value = lower["retry-after"];
  if (value === undefined) return undefined;
  const seconds = count(value);
  if (seconds !== undefined) return bounded(seconds * 1_000);
  const date = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
  return Number.isFinite(date) ? bounded(Math.max(0, date - now)) : undefined;
}

/** The header families read, and the fixed label part each window gets. */
const FAMILIES: Array<{ label: string; limit: string; remaining: string; reset: string }> = [
  ...(["requests", "tokens"] as const).map((unit) => ({
    label: unit,
    limit: `x-ratelimit-limit-${unit}`,
    remaining: `x-ratelimit-remaining-${unit}`,
    reset: `x-ratelimit-reset-${unit}`,
  })),
  {
    label: "requests",
    limit: "x-ratelimit-limit",
    remaining: "x-ratelimit-remaining",
    reset: "x-ratelimit-reset",
  },
  ...(
    [
      ["requests", "requests"],
      ["tokens", "tokens"],
      ["input tokens", "input-tokens"],
      ["output tokens", "output-tokens"],
    ] as const
  ).map(([label, unit]) => ({
    label,
    limit: `anthropic-ratelimit-${unit}-limit`,
    remaining: `anthropic-ratelimit-${unit}-remaining`,
    reset: `anthropic-ratelimit-${unit}-reset`,
  })),
];

/**
 * The rate-limit windows one response reports, labelled `<provider> <unit>`.
 * `provider` is Pi's provider id (never a header value).
 */
export function rateLimitWindowsFromHeaders(
  headers: unknown,
  provider: string | undefined,
  now = Date.now(),
  retryAfterMs?: number,
): PiRateLimitWindow[] {
  const lower = lowerHeaders(headers);
  const windows = new Map<string, PiRateLimitWindow>();
  for (const family of FAMILIES) {
    const limit = count(lower[family.limit]);
    const remaining = count(lower[family.remaining]);
    const reset = resetTime(lower[family.reset], now);
    if (limit === undefined && remaining === undefined) continue;
    const label = `${provider ? `${provider} ` : ""}${family.label}`.slice(0, 128);
    if (windows.has(label)) continue;
    const usedPercent =
      limit !== undefined && remaining !== undefined && limit > 0
        ? Math.min(100, Math.max(0, ((limit - remaining) / limit) * 100))
        : undefined;
    windows.set(label, {
      label,
      ...(limit === undefined ? {} : { limit }),
      ...(remaining === undefined ? {} : { remaining }),
      ...(usedPercent === undefined ? {} : { usedPercent: Math.round(usedPercent * 10) / 10 }),
      ...(reset === undefined ? {} : { resetsAt: new Date(reset).toISOString() }),
      // A window with nothing left is the one the wait applies to.
      ...(retryAfterMs !== undefined && remaining === 0 ? { retryAfterMs } : {}),
    });
  }
  return [...windows.values()];
}

/**
 * Record one provider response. Never throws and never awaits: it runs on
 * Pi's extension hook, in the request path.
 */
export function recordProviderResponse(
  state: SessionState,
  event: { status?: unknown; headers?: unknown },
  provider: string | undefined,
  now = Date.now(),
): void {
  try {
    const status = typeof event.status === "number" ? event.status : 0;
    const failed = status >= 400 && status <= 599;
    const retryAfterMs = failed ? retryAfterMsFromHeaders(event.headers, now) : undefined;
    // The latest failed response's wait; a later one that asked none clears it.
    if (failed) state.turnRetryAfterMs = retryAfterMs;
    const windows = rateLimitWindowsFromHeaders(event.headers, provider, now, retryAfterMs);
    if (windows.length === 0) return;
    const merged = new Map((state.rateLimits ?? []).map((window) => [window.label, window]));
    for (const window of windows) {
      merged.delete(window.label);
      merged.set(window.label, window);
    }
    state.rateLimits = [...merged.values()].slice(-MAX_WINDOWS);
    stateChanged(state);
  } catch {
    // A malformed response says nothing about the limits; the turn goes on.
  }
}
