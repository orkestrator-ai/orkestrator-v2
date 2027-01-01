/**
 * Plan-quota reads for the settings page, without starting an agent.
 *
 * Every provider here answers over HTTPS from a credential this machine
 * already holds: Claude's OAuth usage endpoint, Codex's account usage endpoint
 * and Cursor's dashboard. None of them spawns a bridge, a CLI or a session, so
 * the settings pane can read plan usage when it opens rather than behind a
 * refresh control.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { PINNED_TOOL_VERSIONS } from "@orkestrator/toolchain/manifest";
import {
  accountWindowsFromPlanUsage,
  CURSOR_API_BASE,
  CURSOR_EXCHANGE_PATH,
  CURSOR_TOKEN_EXPIRY_SKEW_MS,
  cursorDashboardPath,
  cursorExchangeAccessToken,
  cursorExchangeExpiryMs,
} from "@orkestrator/protocol/node/cursor-plan-usage";
import type { NativeAgentAccountUsageWindow } from "@orkestrator/protocol/native-agent";
import {
  CLAUDE_PLAN_WINDOW_LABELS,
  claudePlanWindowFromKind,
  isPlanUsagePlatform,
  PLAN_USAGE_PLATFORMS,
  stalePlanUsageSnapshot,
  type PlanUsagePaidOverage,
  type PlanUsagePlatform,
  type PlanUsageResets,
  type PlanUsageSnapshot,
} from "@orkestrator/protocol/plan-usage";
import {
  type CommandContext,
  resolveCursorApiKey,
  resolveOpenCodeZenApiKey,
} from "../commands/index.js";
import { claudeOAuthExpiry, getClaudeOAuthAccessToken } from "../claude-host-credentials.js";
import { resolveContainerClaudeCredentials } from "../commands/files.js";
import {
  claudePlanResets,
  codexInlineResetCredits,
  codexPlanResets,
  codexResetCount,
  codexResetItems,
} from "./resets.js";
import {
  CACHE_TTL_MS,
  createPlanUsageCache,
  ERROR_CACHE_TTL_MS,
  okSnapshot,
  type PlanUsageCache,
} from "./cache.js";
import { asRecord } from "../agent-provider-runtime.js";
import { agentTestUsageOrigin } from "../agent-test-fixtures.js";
import { cursorSdkCredentialPath } from "../cursor-sdk-bridge.js";
import {
  readAddedClaudeCredentials,
  readAddedCodexAuth,
  resolveActiveAgentAccount,
} from "../agent-accounts/index.js";

/**
 * Platforms whose plan quota Orkestrator can read outside an agent session.
 *
 * Re-exported from the shared protocol module so the backend reader and the
 * settings section cannot drift into disagreeing about who has a plan read.
 */
export { isPlanUsagePlatform, PLAN_USAGE_PLATFORMS };
export type { PlanUsagePlatform };

export const OPENCODE_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/codex/usage";
/** Lists the banked reset credits (with expiry) behind the usage payload's count. */
export const CODEX_RESET_CREDITS_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
/**
 * Asks the OAuth usage read to include Claude's free resets (`cedar_ember`),
 * the query Claude Code's own reset check sends. Without it the payload has
 * no resets.
 */
const CLAUDE_RESETS_QUERY = "?cedar_ember=1";
const RESET_DETAIL_TIMEOUT_MS = 5_000;

/**
 * Where `platform`'s usage is read from: the provider's endpoint, or the same
 * path on an isolated agent-test profile's loopback usage server
 * (`agentTestUsageOrigin`), which a production backend never honours.
 */
export function planUsageUrl(
  context: CommandContext,
  platform: "claude" | "codex",
  env: NodeJS.ProcessEnv = process.env,
): string {
  return usageEndpointUrl(context, platform === "claude" ? CLAUDE_USAGE_URL : CODEX_USAGE_URL, env);
}

function usageEndpointUrl(context: CommandContext, real: string, env: NodeJS.ProcessEnv): string {
  const origin = agentTestUsageOrigin({
    runtimeFlavor: context.runtimeFlavor,
    dataDir: () => context.storage.getDataDir(),
    env,
  });
  return origin ? new URL(new URL(real).pathname, origin).toString() : real;
}

/** Re-exported so callers keep one import site for the Cursor REST base. */
export { CURSOR_API_BASE };

/** Beta header Claude Code itself sends on the OAuth usage read. */
const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";

/**
 * The User-Agent the pinned Claude Code sends on the OAuth usage read.
 *
 * The endpoint decides reset eligibility by the calling surface: without a
 * Claude Code User-Agent it answers every account `cedar_ember.eligible:
 * false` with `ineligible_reason: "surface"` and no grants, so an account
 * holding resets looked as if it held none. Checked against Claude Code
 * 2.1.319, which builds `claude-cli/<version> (external, cli)`.
 */
export const CLAUDE_USAGE_USER_AGENT = `claude-cli/${PINNED_TOOL_VERSIONS.claude} (external, cli)`;

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * How long to stop asking after a 429 that names no wait. Retrying sooner
 * spends the same allowance the account's running sessions draw on.
 */
export const RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
const MIN_RATE_LIMIT_BACKOFF_MS = 60_000;
/** A provider's Retry-After is honoured up to this, so one bad header cannot hide usage for hours. */
const MAX_RATE_LIMIT_BACKOFF_MS = 30 * 60_000;

/** A usage read the provider refused with HTTP 429. */
export class PlanUsageRateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    const minutes = Math.max(1, Math.round(retryAfterMs / 60_000));
    super(
      `Usage requests are being rate limited (HTTP 429). Retrying in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    );
  }
}

function rateLimitBackoffMs(retryAfter: string | null | undefined, now: number): number {
  const value = retryAfter?.trim();
  let delay: number | undefined;
  if (value && /^\d+$/.test(value)) delay = Number(value) * 1_000;
  else if (value) {
    const at = Date.parse(value);
    if (Number.isFinite(at)) delay = at - now;
  }
  if (delay === undefined || !Number.isFinite(delay)) return RATE_LIMIT_BACKOFF_MS;
  return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, delay));
}

function usageRequestFailed(result: HttpResult, now: number): Error {
  return result.status === 429
    ? new PlanUsageRateLimitedError(rateLimitBackoffMs(result.retryAfter, now))
    : new Error(`Usage request failed with HTTP ${result.status}`);
}

/**
 * ECMAScript `Date` only represents ±8.64e15 ms around the epoch. A provider
 * reset timestamp outside that range would produce an Invalid Date whose
 * `toISOString()` throws, aborting the whole normalization over one bad field.
 */
const MAX_DATE_MS = 8.64e15;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function finitePercent(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

function positiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isoReset(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Both epoch-second and epoch-millisecond readings are plausible; anything
    // below the year-2001 millisecond mark is treated as seconds.
    const milliseconds = value < 1_000_000_000_000 ? value * 1_000 : value;
    if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > MAX_DATE_MS) return undefined;
    return new Date(milliseconds).toISOString();
  }
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_DATE_MS) return undefined;
  return new Date(timestamp).toISOString();
}

/** A reset expressed as "in N seconds" rather than as a timestamp. */
function isoResetFromDelta(value: unknown, now: number): string | undefined {
  const seconds = typeof value === "number" && Number.isFinite(value) ? value : undefined;
  if (seconds === undefined || seconds < 0) return undefined;
  const milliseconds = now + seconds * 1_000;
  if (Math.abs(milliseconds) > MAX_DATE_MS) return undefined;
  return new Date(milliseconds).toISOString();
}

/** "5-hour limit", "Weekly limit", and so on, from a window length. */
function windowLengthLabel(windowMinutes: number | undefined, fallback: string): string {
  if (windowMinutes === undefined) return fallback;
  if (windowMinutes === 7 * 24 * 60) return "Weekly limit";
  if (windowMinutes === 24 * 60) return "Daily limit";
  if (windowMinutes % 60 === 0) return `${windowMinutes / 60}-hour limit`;
  return fallback;
}

/**
 * Map OpenCode Zen's `usage` payload onto the generic account windows.
 *
 * The plan reports a percentage spent per window, under `rolling`, `weekly`
 * and `monthly`. A window whose `status` is not `ok` is omitted rather than
 * drawn from a percent that may not apply.
 */
export function openCodePlanWindows(value: unknown): NativeAgentAccountUsageWindow[] {
  const usage = asRecord(asRecord(value)?.usage);
  if (!usage) return [];
  const windows: NativeAgentAccountUsageWindow[] = [];
  for (const [id, label] of [
    ["rolling", "Rolling"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
  ] as const) {
    const raw = asRecord(usage[id]);
    if (!raw) continue;
    if (typeof raw.status === "string" && raw.status !== "ok") continue;
    const usedPercent = finitePercent(raw.percent);
    const resetsAt = isoReset(raw.resetsAt);
    if (usedPercent === undefined && resetsAt === undefined) continue;
    windows.push({
      window: id,
      label,
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  return windows;
}

const CLAUDE_WINDOW_LABELS = CLAUDE_PLAN_WINDOW_LABELS;

function snakeCase(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function humanizeWindowId(id: string): string {
  const spaced = id.replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * The payload's `limits` list: the windows claude.ai itself draws, each with a
 * kind and, for a model's own weekly limit, the model's display name. Kinds
 * this cannot name are skipped rather than shown under a guessed label.
 */
function claudeLimitsWindows(limits: unknown): NativeAgentAccountUsageWindow[] {
  if (!Array.isArray(limits)) return [];
  const windows: NativeAgentAccountUsageWindow[] = [];
  for (const entry of limits) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const identity = claudePlanWindowFromKind(
      raw.kind,
      asRecord(asRecord(raw.scope)?.model)?.display_name,
    );
    const usedPercent = finitePercent(raw.percent);
    if (!identity || usedPercent === undefined) continue;
    if (windows.some((window) => window.window === identity.id)) continue;
    const resetsAt = isoReset(raw.resets_at ?? raw.resetsAt);
    windows.push({
      window: identity.id,
      label: identity.label,
      usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      windowMinutes: identity.windowMinutes,
    });
  }
  return windows;
}

/**
 * Map Claude's OAuth usage payload onto the generic account windows.
 *
 * The endpoint is first-party but undocumented. Its `limits` list is preferred
 * because it names windows, including a model's weekly limit. Legacy entries
 * supplement ids the list did not supply. Unknown utilization rows retain a
 * humanized fallback, excluding known internal codename placeholders.
 */
export function claudePlanWindows(value: unknown): NativeAgentAccountUsageWindow[] {
  const body = asRecord(value);
  if (!body) return [];
  const windows = claudeLimitsWindows(body.limits);
  const source = asRecord(body.usage) ?? body;
  for (const [key, entry] of Object.entries(source)) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const usedPercent = finitePercent(raw.utilization ?? raw.used_percent ?? raw.usedPercent);
    if (usedPercent === undefined) continue;
    const id = snakeCase(key);
    if (id === "nimbus_quill" || windows.some((window) => window.window === id)) continue;
    const known = CLAUDE_WINDOW_LABELS[id];
    const resetsAt = isoReset(raw.resets_at ?? raw.resetsAt);
    const windowMinutes =
      positiveNumber(raw.window_minutes ?? raw.windowMinutes) ?? known?.windowMinutes;
    windows.push({
      window: id,
      label: known?.label ?? humanizeWindowId(id),
      usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    });
  }
  return windows;
}

/**
 * Whether Claude can bill past the plan: `extra_usage`, the object Claude Code's
 * own `/usage` reads (`is_enabled`, Agent SDK `rate_limits.extra_usage`).
 */
export function claudePaidOverage(value: unknown): PlanUsagePaidOverage | undefined {
  const body = asRecord(value);
  const extra = asRecord((asRecord(body?.usage) ?? body)?.extra_usage);
  const enabled = extra?.is_enabled ?? extra?.isEnabled ?? extra?.enabled;
  return typeof enabled === "boolean" ? { enabled } : undefined;
}

/**
 * Whether Codex can bill past the plan: `credits.has_credits` or `unlimited`,
 * plus `ordinaryUsageAllowed: false`, the provider's own word that the included
 * allowance is unavailable and credits may be used instead. Field names are from
 * the pinned binary's `RateLimitStatusDetails` and `CreditStatusDetails`.
 */
export function codexPaidOverage(value: unknown): PlanUsagePaidOverage | undefined {
  const body = asRecord(value);
  if (!body) return undefined;
  const sources = [...codexDedicatedSources(body), body];
  const credits = sources
    .map((source) => asRecord(source.credits))
    .find((entry) => entry !== null && entry !== undefined);
  const hasCredits = credits?.has_credits ?? credits?.hasCredits;
  const unlimited = credits?.unlimited === true;
  const ordinary = body.ordinary_usage_allowed ?? body.ordinaryUsageAllowed;
  if (typeof hasCredits !== "boolean" && !unlimited && ordinary !== false) return undefined;
  const enabled = hasCredits === true || unlimited;
  // The usage endpoint's own word for the same thing: a limit is reached, so with
  // credits on the next turn draws them.
  const limit = asRecord(body.rate_limit ?? body.rateLimit);
  const reached = (limit?.limit_reached ?? limit?.limitReached) === true;
  return { enabled, ...(ordinary === false || (enabled && reached) ? { inUse: true } : {}) };
}

/** Codex reports window length as seconds on HTTP and as minutes on app-server. */
function windowMinutesFromSeconds(value: unknown): number | undefined {
  const seconds =
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  if (seconds === undefined) return undefined;
  return Math.ceil(seconds / 60);
}

/**
 * The ChatGPT usage endpoint and the app-server snapshot disagree about how
 * the same two windows are nested. HTTP uses `rate_limit.primary_window`;
 * app-server uses `rateLimits.primary`. A settings refresh hits HTTP, so both
 * spellings have to produce the weekly bar.
 */
function codexDedicatedSources(body: Record<string, unknown>): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = [];
  const byLimitId = asRecord(body.rate_limits_by_limit_id ?? body.rateLimitsByLimitId);
  const preferred = asRecord(byLimitId?.codex);
  if (preferred) sources.push(preferred);
  const mapped = asRecord(body.rate_limits ?? body.rateLimits);
  if (mapped) sources.push(mapped);
  const http = asRecord(body.rate_limit ?? body.rateLimit);
  if (http) sources.push(http);
  return sources;
}

function codexWindowRecord(
  source: Record<string, unknown>,
  slot: "primary" | "secondary",
): Record<string, unknown> | undefined {
  return (
    asRecord(source[slot]) ??
    asRecord(source[`${slot}_window`]) ??
    asRecord(source[`${slot}Window`]) ??
    undefined
  );
}

function parseCodexWindow(
  source: Record<string, unknown>,
  slot: "primary" | "secondary",
  now: number,
  limitName: string | undefined,
  fallbackLabel: string,
): NativeAgentAccountUsageWindow | undefined {
  const raw = codexWindowRecord(source, slot);
  if (!raw) return undefined;
  const usedPercent = finitePercent(raw.used_percent ?? raw.usedPercent);
  const windowMinutes =
    positiveNumber(
      raw.window_minutes ?? raw.windowMinutes ?? raw.window_duration_mins ?? raw.windowDurationMins,
    ) ?? windowMinutesFromSeconds(raw.limit_window_seconds ?? raw.limitWindowSeconds);
  const resetsAt =
    isoReset(raw.resets_at ?? raw.resetsAt ?? raw.reset_at ?? raw.resetAt) ??
    isoResetFromDelta(
      raw.resets_in_seconds ??
        raw.resetsInSeconds ??
        raw.reset_after_seconds ??
        raw.resetAfterSeconds,
      now,
    );
  if (usedPercent === undefined && resetsAt === undefined) return undefined;
  const label =
    slot === "primary" && limitName !== undefined
      ? limitName
      : windowLengthLabel(windowMinutes, fallbackLabel);
  return {
    window: slot,
    label,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
  };
}

function codexSnapshotWindows(
  source: Record<string, unknown>,
  now: number,
): {
  primary?: NativeAgentAccountUsageWindow;
  secondary?: NativeAgentAccountUsageWindow;
} {
  const limitName = nonEmptyString(source.limit_name) ?? nonEmptyString(source.limitName);
  return {
    primary: parseCodexWindow(source, "primary", now, limitName, "Usage limit"),
    secondary: parseCodexWindow(source, "secondary", now, limitName, "Secondary limit"),
  };
}

function snapshotWindowCount(snapshot: {
  primary?: NativeAgentAccountUsageWindow;
  secondary?: NativeAgentAccountUsageWindow;
}): number {
  return (snapshot.primary ? 1 : 0) + (snapshot.secondary ? 1 : 0);
}

/**
 * Prefer the most complete dedicated snapshot so a by-limit-id object with a
 * null secondary cannot steal the other slot from `rate_limits` and drop the
 * weekly window. The body is only a last-resort fallback.
 */
function pickCodexSnapshot(
  dedicated: Record<string, unknown>[],
  body: Record<string, unknown>,
  now: number,
): {
  primary?: NativeAgentAccountUsageWindow;
  secondary?: NativeAgentAccountUsageWindow;
} {
  let best: ReturnType<typeof codexSnapshotWindows> | undefined;
  let bestCount = 0;
  for (const source of dedicated) {
    const snapshot = codexSnapshotWindows(source, now);
    const count = snapshotWindowCount(snapshot);
    if (count > bestCount) {
      best = snapshot;
      bestCount = count;
    }
    if (bestCount === 2) break;
  }
  if (best) return best;
  return codexSnapshotWindows(body, now);
}

/**
 * Map Codex's account usage payload onto the generic account windows.
 *
 * The same primary/secondary rate-limit snapshot the app-server hands a
 * session, read here straight from the account endpoint. Field names are
 * accepted in both snake_case and camelCase because the HTTP payload and the
 * app-server protocol disagree about serialization.
 */
export function codexPlanWindows(
  value: unknown,
  now: number,
): { windows: NativeAgentAccountUsageWindow[]; plan?: string } {
  const body = asRecord(value);
  if (!body) return { windows: [] };
  const dedicated = codexDedicatedSources(body);
  const sources = [...dedicated, body];
  const chosen = pickCodexSnapshot(dedicated, body, now);
  const windows: NativeAgentAccountUsageWindow[] = [];
  if (chosen.primary) windows.push(chosen.primary);
  if (chosen.secondary) windows.push(chosen.secondary);
  const plan = sources
    .map((source) => nonEmptyString(source.plan_type) ?? nonEmptyString(source.planType))
    .find((value) => value !== undefined);
  return { windows, ...(plan !== undefined ? { plan } : {}) };
}

export function normalizeAccountWindows(value: unknown): NativeAgentAccountUsageWindow[] {
  if (!Array.isArray(value)) return [];
  const windows: NativeAgentAccountUsageWindow[] = [];
  for (const candidate of value) {
    const entry = asRecord(candidate);
    if (!entry) continue;
    const window = typeof entry.window === "string" ? entry.window : undefined;
    if (!window) continue;
    const usedPercent = finitePercent(entry.usedPercent);
    const resetsAt = isoReset(entry.resetsAt);
    windows.push({
      window,
      ...(typeof entry.label === "string" ? { label: entry.label } : {}),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(typeof entry.windowMinutes === "number" ? { windowMinutes: entry.windowMinutes } : {}),
    });
  }
  return windows;
}

function unavailableSnapshot(
  platform: AgentPlatform,
  message: string,
  fetchedAt: string,
): PlanUsageSnapshot {
  return { platform, status: "unavailable", windows: [], message, fetchedAt };
}

type HttpResult = { status: number; body: unknown; retryAfter?: string | null };

async function requestJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<HttpResult> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    return {
      status: response.status,
      body: undefined,
      retryAfter: response.headers.get("retry-after"),
    };
  }
  return { status: response.status, body: await response.json() };
}

function parseJson(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Whether this runtime may read the host's credential for a platform.
 *
 * An agent-test profile only reads what the harness explicitly granted, the
 * same gate the bridge launch paths apply before handing a token to a child.
 */
function hostCredentialAllowed(context: CommandContext, platform: PlanUsagePlatform): boolean {
  return (
    context.runtimeFlavor !== "agent-test" || context.credentialSources?.has(platform) === true
  );
}

function jwtPayload(token: string | undefined): Record<string, unknown> | undefined {
  const segment = token?.split(".")[1];
  if (!segment) return undefined;
  try {
    return asRecord(JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))) ?? undefined;
  } catch {
    return undefined;
  }
}

function jwtExpiryMs(token: string | undefined): number | undefined {
  const expirySeconds = jwtPayload(token)?.exp;
  return typeof expirySeconds === "number" && Number.isFinite(expirySeconds)
    ? expirySeconds * 1_000
    : undefined;
}

/** A stored token that can be sent, or why the one that is stored cannot. */
type StoredLogin = { token?: string; expiry?: { renewable: boolean } };

/** Codex's login from the raw `auth.json`, with the account its requests name. */
function codexLogin(
  authRaw: string | undefined,
  now: number,
): StoredLogin & { accountId?: string } {
  const tokens = asRecord(asRecord(parseJson(authRaw))?.tokens);
  const token = nonEmptyString(tokens?.access_token ?? tokens?.accessToken);
  if (!token) return {};
  const expiresAt = jwtExpiryMs(token);
  if (expiresAt !== undefined && expiresAt <= now) {
    const refreshToken = nonEmptyString(tokens?.refresh_token ?? tokens?.refreshToken);
    return { expiry: { renewable: Boolean(refreshToken) } };
  }
  return { token, accountId: chatGptAccountId(tokens) };
}

/** Names a credential without holding it: what a verdict belongs to. */
function credentialDigest(credential: string, accountId = ""): string {
  return createHash("sha256")
    .update(JSON.stringify([credential, accountId]))
    .digest("hex");
}

/** Codex tags requests with the ChatGPT account the plan belongs to. */
function chatGptAccountId(tokens: Record<string, unknown> | null | undefined): string | undefined {
  const direct = nonEmptyString(tokens?.account_id ?? tokens?.accountId);
  if (direct) return direct;
  const claims = asRecord(
    jwtPayload(nonEmptyString(tokens?.id_token ?? tokens?.idToken))?.[
      "https://api.openai.com/auth"
    ],
  );
  return nonEmptyString(claims?.chatgpt_account_id);
}

function codexAuthPath(): string {
  const home = process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME?.trim() || os.homedir();
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
  return path.join(codexHome, "auth.json");
}

async function readFileIfPresent(file: string): Promise<string | undefined> {
  return await fs.readFile(file, "utf-8").catch(() => undefined);
}

/**
 * The Cursor key the bridge would itself run under.
 *
 * Configured key first, then the login Orkestrator stored. The SDK's own
 * `~/.cursor/sdk/auth.json` is deliberately not consulted: the bridge is always
 * launched with `CURSOR_BRIDGE_AUTH_FILE` pinned to Orkestrator's file, so a
 * host CLI login would report a plan no Orkestrator agent can use.
 */
async function defaultCursorApiKey(
  context: CommandContext,
  now: number,
): Promise<string | undefined> {
  if (!hostCredentialAllowed(context, "cursor")) return undefined;
  const configured = resolveCursorApiKey((await context.storage.loadConfig()).global).apiKey;
  if (configured) return configured;
  const stored = asRecord(parseJson(await readFileIfPresent(cursorSdkCredentialPath(context))));
  const apiKey = nonEmptyString(stored?.apiKey);
  if (!apiKey) return undefined;
  const expiresAt = stored?.apiKeyExpiresAtMs;
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= now) {
    return undefined;
  }
  return apiKey;
}

/**
 * The active Claude account's OAuth login: an added account's own, or the
 * host's from the Keychain or the credentials file.
 */
async function defaultClaudeLogin(context: CommandContext, now: number): Promise<StoredLogin> {
  const active = await resolveActiveAgentAccount(context, "claude");
  let credentials: string | undefined;
  if (active.home) {
    credentials = await readAddedClaudeCredentials(active.home);
  } else if (hostCredentialAllowed(context, "claude")) {
    const { global } = await context.storage.loadConfig();
    credentials = await resolveContainerClaudeCredentials(global);
  }
  return {
    token: getClaudeOAuthAccessToken(credentials, now),
    expiry: claudeOAuthExpiry(credentials, now),
  };
}

async function defaultCodexAuthFile(context: CommandContext): Promise<string | undefined> {
  const active = await resolveActiveAgentAccount(context, "codex");
  if (active.home) return await readAddedCodexAuth(active.home);
  if (!hostCredentialAllowed(context, "codex")) return undefined;
  return await readFileIfPresent(codexAuthPath());
}

export type PlanUsageReaderDependencies = {
  fetchImpl?: FetchLike;
  /** Read for the agent-test usage origin (`planUsageUrl`); `process.env` by default. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The snapshot cache to serve from; a fresh one per reader by default. */
  cache?: PlanUsageCache;
  /**
   * Credential reads, overridable so a test never touches the host keychain,
   * `~/.codex` or a stored Cursor login.
   */
  credentials?: {
    /** Claude's OAuth access token. */
    claude?: (context: CommandContext, now: number) => Promise<string | undefined>;
    /** Raw contents of Codex's `auth.json`. */
    codex?: (context: CommandContext) => Promise<string | undefined>;
    /** The Cursor API key to exchange for a dashboard token. */
    cursor?: (context: CommandContext, now: number) => Promise<string | undefined>;
  };
};

export type PlanUsageReadOptions = {
  /** Skip the read cache so an explicit refresh actually re-reads. */
  force?: boolean;
};

export type PlanUsageRead = (
  context: CommandContext,
  platform: AgentPlatform,
  options?: PlanUsageReadOptions,
) => Promise<PlanUsageSnapshot>;

/** Whether a provider takes the stored sign-in, and when that was established. */
export type SignInVerdict = {
  accepted: boolean;
  at: number;
  /**
   * Set when no provider was asked: the stored token is past its own expiry.
   * `renewable` means a refresh token is stored with it, so the login as a
   * whole may still work.
   */
  expiry?: { renewable: boolean };
};

export type PlanUsageReader = PlanUsageRead & {
  /**
   * Fold account windows a running session just reported into the cache.
   *
   * A session read is as authoritative as the settings read and costs nothing,
   * so it both updates the card and defers the next HTTP read by a full TTL.
   */
  recordSessionWindows: (platform: AgentPlatform, windows: NativeAgentAccountUsageWindow[]) => void;
  invalidate: (platform: PlanUsagePlatform) => void;
  /**
   * What is known about the sign-in stored now, without asking the provider.
   * A token past its own expiry says so itself. Otherwise it is the last answer
   * that settled it for this very credential: a 2xx accepts it and a 401
   * rejects it. Anything else (a 403, a rate limit, no network) says nothing
   * and leaves the earlier verdict, with its time. Undefined for a credential
   * nobody asked about, such as one that replaced the one checked. A session's
   * windows never count: they prove no request of ours.
   */
  signInVerdict: (
    context: CommandContext,
    platform: AgentPlatform,
  ) => Promise<SignInVerdict | undefined>;
  /**
   * Asks the provider about the sign-in stored now; `signInVerdict` then has
   * the answer, if it gave one. Callers that ask about the same credential at
   * the same time share one read.
   */
  checkSignIn: (context: CommandContext, platform: AgentPlatform) => Promise<void>;
};

type CursorTokenCache = { entry?: { apiKey: string; token: string; expiresAt: number } };

type ReaderRuntime = {
  fetchImpl: FetchLike;
  /** Read for the agent-test usage origin; `process.env` outside tests. */
  env: NodeJS.ProcessEnv;
  now: () => number;
  claudeLogin: (context: CommandContext, now: number) => Promise<StoredLogin>;
  codexAuth: (context: CommandContext) => Promise<string | undefined>;
  cursorApiKey: (context: CommandContext, now: number) => Promise<string | undefined>;
  cursorTokens: CursorTokenCache;
  /** Exchange the Cursor key again even while an earlier token is still good. */
  exchangeCursorKey?: boolean;
  /**
   * Whether the Claude token comes from an added account. The host-credential
   * opt-out only governs the host login, so it must not hide an added one.
   */
  claudeUsesAddedAccount: (context: CommandContext) => Promise<boolean>;
  /** Told the status of each request that carried the stored credential, and its digest. */
  onCredentialAnswer?: (status: number, digest: string) => void;
};

async function defaultClaudeUsesAddedAccount(context: CommandContext): Promise<boolean> {
  return Boolean((await resolveActiveAgentAccount(context, "claude")).home);
}

async function openCodeApiKey(context: CommandContext): Promise<string | undefined> {
  if (!hostCredentialAllowed(context, "opencode")) return undefined;
  return resolveOpenCodeZenApiKey((await context.storage.loadConfig()).global).apiKey;
}

/** The stored credential a read of `platform` would send now: its digest, or its expiry. */
async function storedCredential(
  context: CommandContext,
  platform: PlanUsagePlatform,
  runtime: ReaderRuntime,
): Promise<{ digest?: string; expiry?: { renewable: boolean } }> {
  const named = (credential: string | undefined, accountId?: string) =>
    credential ? { digest: credentialDigest(credential, accountId) } : {};
  const now = runtime.now();
  if (platform === "opencode") return named(await openCodeApiKey(context));
  if (platform === "cursor") return named(await runtime.cursorApiKey(context, now));
  const login: StoredLogin & { accountId?: string } =
    platform === "claude"
      ? await runtime.claudeLogin(context, now)
      : codexLogin(await runtime.codexAuth(context), now);
  return login.expiry ? { expiry: login.expiry } : named(login.token, login.accountId);
}

async function readOpenCodePlanUsage(
  context: CommandContext,
  runtime: ReaderRuntime,
): Promise<PlanUsageSnapshot> {
  const nowIso = new Date(runtime.now()).toISOString();
  const apiKey = await openCodeApiKey(context);
  if (!apiKey) {
    return unavailableSnapshot(
      "opencode",
      "Add an OpenCode Zen API key below to see your plan usage.",
      nowIso,
    );
  }
  const response = await requestJson(runtime.fetchImpl, OPENCODE_USAGE_URL, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
  const { status, body } = response;
  runtime.onCredentialAnswer?.(status, credentialDigest(apiKey));
  if (status === 401 || status === 403) {
    return unavailableSnapshot(
      "opencode",
      "OpenCode Zen rejected the stored API key. Replace it below to see plan usage.",
      nowIso,
    );
  }
  if (status < 200 || status >= 300) throw usageRequestFailed(response, runtime.now());
  // An authoritative read with no windows means the plan is unmetered, which is
  // a fact worth stating rather than a failure.
  return okSnapshot("opencode", openCodePlanWindows(body), new Date(runtime.now()).toISOString());
}

/**
 * Claude's plan windows, from the OAuth usage endpoint Claude Code itself uses.
 *
 * Needs the OAuth login rather than an API key: an API-key account has no
 * subscription windows to report, and says so instead of drawing empty bars.
 */
async function readClaudePlanUsage(
  context: CommandContext,
  runtime: ReaderRuntime,
): Promise<PlanUsageSnapshot> {
  const nowIso = new Date(runtime.now()).toISOString();
  const { global } = await context.storage.loadConfig();
  if (
    global.useHostClaudeCredentials === false &&
    !(await runtime.claudeUsesAddedAccount(context))
  ) {
    return unavailableSnapshot(
      "claude",
      "Host Claude credentials are turned off, so plan usage cannot be read.",
      nowIso,
    );
  }
  const { token } = await runtime.claudeLogin(context, runtime.now());
  if (!token) {
    return unavailableSnapshot(
      "claude",
      "Sign in to Claude with a paid plan to see plan usage.",
      nowIso,
    );
  }
  const claudeInit = {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": CLAUDE_OAUTH_BETA,
      "User-Agent": CLAUDE_USAGE_USER_AGENT,
      Accept: "application/json",
    },
  };
  const claudeUrl = planUsageUrl(context, "claude", runtime.env);
  let response = await requestJson(
    runtime.fetchImpl,
    `${claudeUrl}${CLAUDE_RESETS_QUERY}`,
    claudeInit,
  );
  // The resets query is the one part of this read that is not the plain
  // endpoint. If the provider refuses it as a bad request, the windows are
  // still worth having without resets.
  if ([400, 404, 422].includes(response.status)) {
    response = await requestJson(runtime.fetchImpl, claudeUrl, claudeInit);
  }
  const { status, body } = response;
  runtime.onCredentialAnswer?.(status, credentialDigest(token));
  if (status === 401 || status === 403) {
    return unavailableSnapshot(
      "claude",
      "Claude rejected the stored sign-in. Sign in again to see plan usage.",
      nowIso,
    );
  }
  if (status < 200 || status >= 300) throw usageRequestFailed(response, runtime.now());
  const windows = claudePlanWindows(body);
  const readIso = new Date(runtime.now()).toISOString();
  // A payload this read cannot recognise is not evidence of an unmetered plan.
  const paidOverage = claudePaidOverage(body);
  const resets = claudePlanResets(body, runtime.now());
  return windows.length > 0
    ? {
        ...okSnapshot("claude", windows, readIso),
        ...(paidOverage ? { paidOverage } : {}),
        ...(resets ? { resets } : {}),
      }
    : unavailableSnapshot("claude", "Claude did not report plan usage for this account.", readIso);
}

/**
 * Codex's banked reset credits: the usage payload's count, plus each credit's
 * expiry from the reset-credits endpoint when the payload does not list them.
 * The count is the answer; a detail read that fails or is refused only costs
 * the expiry dates, never the count.
 */
async function readCodexResets(
  context: CommandContext,
  runtime: ReaderRuntime,
  usageBody: unknown,
  accessToken: string,
  accountId: string | undefined,
): Promise<PlanUsageResets | undefined> {
  const available = codexResetCount(usageBody);
  if (!available) return undefined;
  const now = runtime.now();
  let items = codexResetItems(codexInlineResetCredits(usageBody), now);
  if (items.length === 0) {
    try {
      const details = await requestJson(
        runtime.fetchImpl,
        usageEndpointUrl(context, CODEX_RESET_CREDITS_URL, runtime.env),
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
            ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
          },
        },
        RESET_DETAIL_TIMEOUT_MS,
      );
      if (details.status >= 200 && details.status < 300) {
        items = codexResetItems(details.body, now);
      }
    } catch {
      // Count only: the expiry dates are a convenience, not the reading.
    }
  }
  return codexPlanResets(available, items);
}

/**
 * Codex's plan windows, from the account usage endpoint behind its stored login.
 *
 * Codex refreshes `auth.json` itself; this only reads it. An expired token is
 * reported as a sign-in to refresh rather than as a failed request, because
 * running any Codex session renews it.
 */
async function readCodexPlanUsage(
  context: CommandContext,
  runtime: ReaderRuntime,
): Promise<PlanUsageSnapshot> {
  const nowIso = new Date(runtime.now()).toISOString();
  const login = codexLogin(await runtime.codexAuth(context), runtime.now());
  if (login.expiry) {
    return unavailableSnapshot(
      "codex",
      "Codex's stored sign-in has expired. Start a Codex session or sign in again to refresh it.",
      nowIso,
    );
  }
  const { token: accessToken, accountId } = login;
  if (!accessToken) {
    return unavailableSnapshot("codex", "Sign in to Codex to see plan usage.", nowIso);
  }
  const response = await requestJson(
    runtime.fetchImpl,
    planUsageUrl(context, "codex", runtime.env),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
      },
    },
  );
  const { status, body } = response;
  runtime.onCredentialAnswer?.(status, credentialDigest(accessToken, accountId));
  if (status === 401 || status === 403) {
    return unavailableSnapshot(
      "codex",
      "Codex rejected the stored sign-in. Sign in again to see plan usage.",
      nowIso,
    );
  }
  if (status < 200 || status >= 300) throw usageRequestFailed(response, runtime.now());
  const readIso = new Date(runtime.now()).toISOString();
  const { windows, plan } = codexPlanWindows(body, runtime.now());
  const paidOverage = codexPaidOverage(body);
  const resets = await readCodexResets(context, runtime, body, accessToken, accountId);
  return windows.length > 0
    ? {
        ...okSnapshot("codex", windows, readIso, plan),
        ...(paidOverage ? { paidOverage } : {}),
        ...(resets ? { resets } : {}),
      }
    : unavailableSnapshot("codex", "Codex did not report plan limits for this account.", readIso);
}

/**
 * Exchange the stored Cursor key for a short-lived dashboard token.
 *
 * Cached per key for its own lifetime: the exchange is a second round trip,
 * and the plan read is the only thing that needs it.
 */
async function cursorDashboardToken(
  apiKey: string,
  runtime: ReaderRuntime,
): Promise<string | undefined> {
  const now = runtime.now();
  const entry = runtime.cursorTokens.entry;
  const cached =
    entry?.apiKey === apiKey && entry.expiresAt > now + CURSOR_TOKEN_EXPIRY_SKEW_MS
      ? entry.token
      : undefined;
  if (cached && !runtime.exchangeCursorKey) return cached;
  const { status, body } = await requestJson(
    runtime.fetchImpl,
    `${CURSOR_API_BASE}${CURSOR_EXCHANGE_PATH}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: "{}",
    },
  );
  runtime.onCredentialAnswer?.(status, credentialDigest(apiKey));
  if (status === 401) {
    // The key itself was refused, so nothing it was exchanged for is used again.
    runtime.cursorTokens.entry = undefined;
    return undefined;
  }
  // Any other failure says nothing about the key: a token still in hand serves the read.
  if (status < 200 || status >= 300) return cached;
  const token = cursorExchangeAccessToken(body);
  if (!token) return cached;
  runtime.cursorTokens.entry = {
    apiKey,
    token,
    expiresAt: cursorExchangeExpiryMs(body, token, runtime.now()),
  };
  return token;
}

async function readCursorPlanUsage(
  context: CommandContext,
  runtime: ReaderRuntime,
): Promise<PlanUsageSnapshot> {
  const nowIso = new Date(runtime.now()).toISOString();
  const apiKey = await runtime.cursorApiKey(context, runtime.now());
  if (!apiKey) {
    return unavailableSnapshot(
      "cursor",
      "Sign in to Cursor and reconnect to see plan usage.",
      nowIso,
    );
  }
  const token = await cursorDashboardToken(apiKey, runtime);
  if (!token) {
    return unavailableSnapshot(
      "cursor",
      "Cursor would not exchange the stored credential. Sign in again to see plan usage.",
      nowIso,
    );
  }
  const response = await requestJson(
    runtime.fetchImpl,
    `${CURSOR_API_BASE}${cursorDashboardPath("GetCurrentPeriodUsage")}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: "{}",
    },
  );
  const { status, body } = response;
  // This answer is about the exchanged token, which can outlive the stored
  // key, so neither a 2xx nor a 401 here says anything about the key.
  if (status === 401 || status === 403) {
    // The exchanged token, not the key, is what the dashboard rejected: drop it
    // so the next read mints a fresh one instead of repeating the rejection.
    runtime.cursorTokens.entry = undefined;
    return unavailableSnapshot(
      "cursor",
      "Cursor rejected the stored credential. Sign in again to see plan usage.",
      nowIso,
    );
  }
  if (status < 200 || status >= 300) throw usageRequestFailed(response, runtime.now());
  const readIso = new Date(runtime.now()).toISOString();
  const windows = accountWindowsFromPlanUsage(body);
  return windows.length > 0
    ? okSnapshot("cursor", windows, readIso)
    : unavailableSnapshot("cursor", "Cursor did not report plan quota for this account.", readIso);
}

/**
 * Read one platform's plan quota without an agent session.
 *
 * Reads are cached for two minutes and shared by every caller, so opening the
 * settings pane costs at most one request per platform per window. A running
 * session that reports the same account windows folds into that cache through
 * `recordSessionWindows` and defers the next read by a full window, which is
 * why an idle pane with a busy session never has to ask the provider at all.
 * `force` bypasses the cache for a user-triggered refresh. A forced read never
 * joins the non-forced read that may already be running under the credential
 * it supersedes, and it bumps a generation so that stale read cannot overwrite
 * the fresh result when it finally lands.
 */
export function createPlanUsageReader(
  overrides: PlanUsageReaderDependencies = {},
): PlanUsageReader {
  const now = overrides.now ?? Date.now;
  // A reader built for a test gets its own cache; `AgentAccountsRuntime` builds
  // the backend's reader over the cache its session path writes through.
  const cache = overrides.cache ?? createPlanUsageCache(now);
  const flights = new Map<PlanUsagePlatform, Promise<PlanUsageSnapshot>>();
  const readGenerations = new Map<PlanUsagePlatform, number>();
  const rateLimits = new Map<PlanUsagePlatform, { until: number; snapshot: PlanUsageSnapshot }>();
  // The last settled answer per platform, for the credential its digest names.
  // `read` is the generation that got it: an older read never replaces a newer
  // one's answer, and none from before an `invalidate` counts.
  const verdicts = new Map<
    PlanUsagePlatform,
    { read: number; digest?: string; verdict?: SignInVerdict }
  >();
  type SignInCheck = { digest: string; read: Promise<unknown> };
  const checks = new Map<PlanUsagePlatform, SignInCheck>();
  const claudeToken = overrides.credentials?.claude;
  const sharedRuntime: ReaderRuntime = {
    fetchImpl: overrides.fetchImpl ?? fetch,
    env: overrides.env ?? process.env,
    now,
    claudeLogin: claudeToken
      ? async (context, at) => ({ token: await claudeToken(context, at) })
      : defaultClaudeLogin,
    codexAuth: overrides.credentials?.codex ?? defaultCodexAuthFile,
    cursorApiKey: overrides.credentials?.cursor ?? defaultCursorApiKey,
    cursorTokens: {},
    // An injected Claude credential stands in for the host login.
    claudeUsesAddedAccount: claudeToken ? async () => false : defaultClaudeUsesAddedAccount,
  };

  const startRead = (
    context: CommandContext,
    platform: AgentPlatform,
    options: PlanUsageReadOptions & { exchangeCursorKey?: boolean } = {},
  ): Promise<PlanUsageSnapshot> => {
    if (!isPlanUsagePlatform(platform)) {
      return Promise.resolve(
        unavailableSnapshot(
          platform,
          "Plan usage is not available for this platform.",
          new Date(now()).toISOString(),
        ),
      );
    }
    // A provider that answered 429 is not asked again before its wait is
    // over, even by a forced refresh. Each retry spends the same allowance.
    const rateLimit = rateLimits.get(platform);
    if (rateLimit && rateLimit.until > now()) {
      return Promise.resolve(cache.peek(platform) ?? rateLimit.snapshot);
    }
    const forced = options.force === true;
    // Only an unforced caller may be served by, or join, an existing read. A
    // forced refresh starts its own so it cannot inherit a result produced
    // under the credential the user just replaced.
    if (!forced) {
      const cached = cache.peek(platform);
      if (cached) return Promise.resolve(cached);
      const inFlight = flights.get(platform);
      if (inFlight) return inFlight;
    }
    const generation = (readGenerations.get(platform) ?? 0) + 1;
    readGenerations.set(platform, generation);
    const runtime: ReaderRuntime = {
      ...sharedRuntime,
      exchangeCursorKey: options.exchangeCursorKey,
      onCredentialAnswer: (status, digest) => {
        if ((verdicts.get(platform)?.read ?? 0) > generation) return;
        const accepted = status >= 200 && status < 300;
        if (accepted || status === 401) {
          verdicts.set(platform, { read: generation, digest, verdict: { accepted, at: now() } });
        }
      },
    };
    const read = (async (): Promise<PlanUsageSnapshot> => {
      try {
        const snapshot =
          platform === "opencode"
            ? await readOpenCodePlanUsage(context, runtime)
            : platform === "claude"
              ? await readClaudePlanUsage(context, runtime)
              : platform === "codex"
                ? await readCodexPlanUsage(context, runtime)
                : await readCursorPlanUsage(context, runtime);
        if (readGenerations.get(platform) === generation) {
          // An unavailable answer is cheap to recompute and must not outlive the
          // credential that was just fixed, so it is held only briefly.
          cache.store(
            platform,
            snapshot,
            snapshot.status === "ok" ? CACHE_TTL_MS : ERROR_CACHE_TTL_MS,
          );
        }
        return snapshot;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Plan usage is unavailable";
        // The last good reading, marked stale, says more than the failure.
        const last = cache.lastOk(platform);
        const snapshot: PlanUsageSnapshot = last
          ? stalePlanUsageSnapshot(last, now(), message)
          : {
              platform,
              status: "error",
              windows: [],
              message,
              fetchedAt: new Date(now()).toISOString(),
            };
        if (readGenerations.get(platform) === generation) {
          const ttl =
            error instanceof PlanUsageRateLimitedError ? error.retryAfterMs : ERROR_CACHE_TTL_MS;
          if (error instanceof PlanUsageRateLimitedError) {
            rateLimits.set(platform, { until: now() + ttl, snapshot });
          }
          cache.store(platform, snapshot, ttl);
        }
        return snapshot;
      }
    })().finally(() => {
      if (flights.get(platform) === read) flights.delete(platform);
    });
    flights.set(platform, read);
    return read;
  };
  const reader = ((context, platform, options) =>
    startRead(context, platform, { force: options?.force })) as PlanUsageReader;

  reader.recordSessionWindows = cache.recordSessionWindows;
  reader.invalidate = (platform) => {
    const generation = (readGenerations.get(platform) ?? 0) + 1;
    readGenerations.set(platform, generation);
    flights.delete(platform);
    checks.delete(platform);
    rateLimits.delete(platform);
    verdicts.set(platform, { read: generation });
    cache.invalidate(platform);
  };
  reader.signInVerdict = async (context, platform) => {
    if (!isPlanUsagePlatform(platform)) return undefined;
    const { digest, expiry } = await storedCredential(context, platform, sharedRuntime);
    if (expiry) return { accepted: false, at: now(), expiry };
    const last = verdicts.get(platform);
    return digest && last?.digest === digest ? last.verdict : undefined;
  };
  reader.checkSignIn = async (context, platform) => {
    if (!isPlanUsagePlatform(platform)) return;
    const { digest } = await storedCredential(context, platform, sharedRuntime);
    if (!digest) return;
    let check = checks.get(platform);
    if (check?.digest !== digest) {
      const read = startRead(context, platform, { force: true, exchangeCursorKey: true });
      const started: SignInCheck = {
        digest,
        read: read.finally(() => {
          if (checks.get(platform) === started) checks.delete(platform);
        }),
      };
      check = started;
      checks.set(platform, started);
    }
    await check.read;
  };

  return reader;
}

/**
 * One account's plan windows read with an explicit credential: an access token
 * for Claude, the raw `auth.json` for Codex. Bypasses the shared cache, which
 * describes the active account only. `retryAfterMs` is set when the provider
 * answered 429, for the caller to hold off that long.
 */
export async function readAgentAccountPlanUsage(
  context: CommandContext,
  platform: "claude" | "codex",
  credential: string | undefined,
  overrides: { fetchImpl?: FetchLike; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ snapshot: PlanUsageSnapshot; retryAfterMs?: number }> {
  const now = overrides.now ?? Date.now;
  const runtime: ReaderRuntime = {
    fetchImpl: overrides.fetchImpl ?? fetch,
    env: overrides.env ?? process.env,
    now,
    claudeLogin: async () => ({ token: credential }),
    codexAuth: async () => credential,
    cursorApiKey: async () => undefined,
    cursorTokens: {},
    claudeUsesAddedAccount: async () => true,
  };
  try {
    return {
      snapshot:
        platform === "claude"
          ? await readClaudePlanUsage(context, runtime)
          : await readCodexPlanUsage(context, runtime),
    };
  } catch (error) {
    return {
      snapshot: {
        platform,
        status: "error",
        windows: [],
        message: error instanceof Error ? error.message : "Plan usage is unavailable",
        fetchedAt: new Date(now()).toISOString(),
      },
      ...(error instanceof PlanUsageRateLimitedError ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
}
