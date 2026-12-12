/**
 * The account-level limit state on an app-server `RateLimitSnapshot` beside
 * its two quota windows: the spend control (`individualLimit`, a
 * `SpendControlLimitSnapshot` of `limit`, `used`, `remainingPercent` and
 * `resetsAt`), whether it was reached (`spendControlReached`), and which limit
 * stopped the account (`rateLimitReachedType`).
 *
 * The runtime retains the spend control as {@link EngineSpendControl} (a
 * rolling update is sparse) and shows it as the `spend` rate-limit window
 * ({@link spendControlWindow}), with the shared window's `limit` and
 * `remaining` ("Provider-neutral turn shapes" in
 * `docs/architecture/agent-engines.md`). `rateLimitReachedType` has no shared
 * home and rides on the usage snapshot as it is.
 */
import type { EngineRateLimitWindow, EngineSpendControl } from "../engine/types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Longest `rateLimitReachedType` kept; the protocol's values are far shorter. */
const MAX_REACHED_TYPE_LENGTH = 64;

/** Codex 0.177.1 sends `limit: "unlimited"` when the provider has no spend cap. */
function isUnlimited(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "unlimited";
}

/** A decimal amount app-server sends as a string (`"25.00"`), or a number. */
function amount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,12})?$/.test(value.trim()))
    return undefined;
  return Number(value.trim());
}

function percent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value))
    : undefined;
}

/** Unix seconds, as every other app-server `resetsAt`, to ISO-8601. */
function epochSecondsToIso(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const ms = value * 1_000;
  return Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

/**
 * The spend control a snapshot carries, or undefined when it carries none
 * (a sparse update leaves the retained one standing).
 */
export function spendControlFromSnapshot(snapshot: unknown): EngineSpendControl | undefined {
  if (!isRecord(snapshot)) return undefined;
  const individual = isRecord(snapshot.individualLimit) ? snapshot.individualLimit : undefined;
  const unlimited = isUnlimited(individual?.limit);
  const limit = amount(individual?.limit);
  const used = amount(individual?.used);
  // An unlimited cap reports `remainingPercent: 100` for compatibility only
  // (0.177.1), which would read as "0% used".
  const remainingPercent = unlimited ? undefined : percent(individual?.remainingPercent);
  const resetsAt = epochSecondsToIso(individual?.resetsAt);
  const reached =
    typeof snapshot.spendControlReached === "boolean" ? snapshot.spendControlReached : undefined;
  const control: EngineSpendControl = {
    ...(unlimited ? { unlimited: true } : limit !== undefined ? { limit } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined && used !== undefined ? { remaining: Math.max(0, limit - used) } : {}),
    ...(remainingPercent !== undefined ? { usedPercent: 100 - remainingPercent } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(reached !== undefined ? { reached } : {}),
  };
  return Object.keys(control).length > 0 ? control : undefined;
}

/** `rateLimitReachedType` (e.g. `workspace_member_credits_depleted`), bounded. */
export function rateLimitReachedType(snapshot: unknown): string | undefined {
  if (!isRecord(snapshot) || typeof snapshot.rateLimitReachedType !== "string") return undefined;
  const value = snapshot.rateLimitReachedType.trim();
  return value && value.length <= MAX_REACHED_TYPE_LENGTH && /^[A-Za-z0-9_.-]+$/.test(value)
    ? value
    : undefined;
}

/** The spend window's label in the usage panel. */
export const SPEND_LIMIT_WINDOW_LABEL = "Spend limit";

/**
 * The spend control as a rate-limit window (the shared
 * `NativeAgentRateLimitWindow`'s `limit`, `remaining`, `usedPercent` and
 * `resetsAt`), or undefined when it names none of them.
 */
export function spendControlWindow(
  control: EngineSpendControl | undefined,
): EngineRateLimitWindow | undefined {
  // An unlimited cap is not a limit window at all.
  if (!control || control.unlimited) return undefined;
  const window: EngineRateLimitWindow = {
    slot: "spend",
    label: SPEND_LIMIT_WINDOW_LABEL,
    ...(control.usedPercent !== undefined ? { usedPercent: control.usedPercent } : {}),
    ...(control.resetsAt !== undefined ? { resetsAt: control.resetsAt } : {}),
    ...(control.limit !== undefined ? { limit: control.limit } : {}),
    ...(control.remaining !== undefined ? { remaining: control.remaining } : {}),
  };
  return Object.keys(window).length > 2 ? window : undefined;
}

/**
 * The same state in app-server's own names, for the `account/rateLimits/read`
 * allowlist (`app-server-engine.ts`), which passes the snapshot through.
 */
export function allowlistSpendControl(snapshot: unknown): Record<string, unknown> {
  const raw = isRecord(snapshot) ? snapshot : {};
  const individual = isRecord(raw.individualLimit) ? raw.individualLimit : {};
  const allowed: Record<string, unknown> = {};
  for (const key of ["limit", "used"] as const) {
    if (amount(individual[key]) !== undefined) allowed[key] = String(individual[key]).trim();
  }
  if (isUnlimited(individual.limit)) allowed.limit = "unlimited";
  if (individual.unit === "credit" || individual.unit === "usd") allowed.unit = individual.unit;
  const remainingPercent = percent(individual.remainingPercent);
  if (remainingPercent !== undefined) allowed.remainingPercent = remainingPercent;
  if (typeof individual.resetsAt === "number" && Number.isFinite(individual.resetsAt)) {
    allowed.resetsAt = individual.resetsAt;
  }
  const reachedType = rateLimitReachedType(raw);
  return {
    ...(Object.keys(allowed).length > 0 ? { individualLimit: allowed } : {}),
    ...(typeof raw.spendControlReached === "boolean"
      ? { spendControlReached: raw.spendControlReached }
      : {}),
    ...(reachedType ? { rateLimitReachedType: reachedType } : {}),
  };
}

/** A sparse update's spend control over the retained one: present fields win. */
export function mergeSpendControl(
  retained: EngineSpendControl | undefined,
  update: EngineSpendControl | undefined,
): EngineSpendControl | undefined {
  if (!update) return retained;
  const merged: EngineSpendControl = { ...retained, ...update };
  if (update.unlimited === true) {
    delete merged.limit;
    delete merged.remaining;
    delete merged.usedPercent;
  } else if (update.limit !== undefined) {
    // A numeric cap replaced an unlimited one.
    delete merged.unlimited;
  }
  if (merged.unlimited !== true && merged.limit !== undefined && merged.used !== undefined) {
    merged.remaining = Math.max(0, merged.limit - merged.used);
  }
  return merged;
}
