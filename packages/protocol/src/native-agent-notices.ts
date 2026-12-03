/**
 * Provider-neutral shapes for things a provider says *about* a turn rather
 * than in it: who interrupted it, whether a reply was moderated, and a stable
 * code naming a runtime condition (reconnecting, a configuration the provider
 * did not apply…).
 *
 * Every field is optional and default-off. A bridge that predates a shape
 * never sets it and the renderer falls back to the row's own `content`; an
 * older renderer ignores the field and still shows `content`, which bridges
 * fill with the same shared wording ({@link interruptionNoticeText},
 * {@link moderationNoticeText}). One table of words per shape is the point:
 * the same event reads the same whichever provider raised it.
 *
 * Pure and browser-safe: no I/O, no imports from `native-agent.ts` (which
 * re-exports this module).
 */

/** Longest provider reason or route label any of these shapes carries. */
export const NATIVE_AGENT_NOTICE_LABEL_MAX_CHARS = 64;

/**
 * A bounded, display-safe label: a short identifier-like token such as
 * `permission_denied`, `terminal` or `protection:self-harm`. Anything longer,
 * empty, or containing characters outside that alphabet is dropped rather
 * than trimmed, so a label can never smuggle prose (or a prompt) through.
 */
function boundedLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > NATIVE_AGENT_NOTICE_LABEL_MAX_CHARS) return undefined;
  return /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(trimmed) ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Interruption cause
// ---------------------------------------------------------------------------

/**
 * Who stopped a turn.
 *
 * - `user`: the person pressed Stop (or the provider's own interrupt key).
 * - `session`: Orkestrator's session machinery ended it — a steer that
 *   replaced the turn, a rewind, a tab closing a turn it owned.
 * - `system`: the host did — a shutdown, a container stop, a timeout.
 * - `provider`: the provider stopped the turn on its own account.
 */
export const NATIVE_AGENT_INTERRUPTION_SOURCES = ["user", "session", "system", "provider"] as const;
export type NativeAgentInterruptionSource = (typeof NATIVE_AGENT_INTERRUPTION_SOURCES)[number];

/** Carried as `interruption` on the `status` part a bridge writes when a turn is interrupted. */
export interface NativeAgentInterruption {
  source: NativeAgentInterruptionSource;
  /** Provider reason, bounded, e.g. Claude `stop` | `permission_denied` | `rewind` | `other`. */
  reason?: string;
  /** How it reached the provider, e.g. Claude `terminal` | `client`. */
  via?: string;
}

const INTERRUPTION_WORDING: Record<NativeAgentInterruptionSource, string> = {
  user: "Interrupted by user",
  session: "Stopped by the session",
  system: "Stopped by the system",
  provider: "Stopped by the provider",
};

/** Reasons worth naming after the shared sentence; anything else stays unsaid. */
const INTERRUPTION_REASON_SUFFIXES: Readonly<Record<string, string>> = {
  permission_denied: "permission denied",
  rewind: "rewind",
};

export function isNativeAgentInterruptionSource(
  value: unknown,
): value is NativeAgentInterruptionSource {
  return (
    typeof value === "string" &&
    (NATIVE_AGENT_INTERRUPTION_SOURCES as readonly string[]).includes(value)
  );
}

/**
 * The shared sentence for an interruption. `undefined` (a bridge that knows a
 * turn stopped but not who stopped it) reads "Interrupted".
 */
export function interruptionNoticeText(interruption?: NativeAgentInterruption): string {
  if (!interruption) return "Interrupted";
  const base = INTERRUPTION_WORDING[interruption.source] ?? "Interrupted";
  const suffix = interruption.reason
    ? INTERRUPTION_REASON_SUFFIXES[interruption.reason]
    : undefined;
  return suffix ? `${base} (${suffix})` : base;
}

/** Short "who" label for the row's tag: `You`, `Session`, `System`, `Provider`. */
export function interruptionSourceLabel(source: NativeAgentInterruptionSource): string {
  switch (source) {
    case "user":
      return "You";
    case "session":
      return "Session";
    case "system":
      return "System";
    case "provider":
      return "Provider";
  }
}

/** A wire value narrowed to an interruption, bounded; anything malformed is `undefined`. */
export function parseNativeAgentInterruption(value: unknown): NativeAgentInterruption | undefined {
  if (!isRecord(value) || !isNativeAgentInterruptionSource(value.source)) return undefined;
  const reason = boundedLabel(value.reason);
  const via = boundedLabel(value.via);
  return {
    source: value.source,
    ...(reason ? { reason } : {}),
    ...(via ? { via } : {}),
  };
}

// ---------------------------------------------------------------------------
// Moderation
// ---------------------------------------------------------------------------

/** `hide`: the provider withheld the reply from view. `block`: it refused to produce one. */
export const NATIVE_AGENT_MODERATION_MODES = ["hide", "block"] as const;
export type NativeAgentModerationMode = (typeof NATIVE_AGENT_MODERATION_MODES)[number];

/**
 * Carried as `moderation` on a text part. When set, the bridge keeps the
 * moderated text out of `content` (and so out of transcript reads) and puts
 * {@link moderationNoticeText} there instead.
 */
export interface NativeAgentModeration {
  mode: NativeAgentModerationMode;
  /** Bounded provider reason label, e.g. `protection:<type>` / `cyber`. */
  reason?: string;
  /** Replacement kind, e.g. `wellbeingPromptHelpline`; the renderer maps it to text. */
  replacement?: string;
}

/** Support text for a reply replaced by a wellbeing prompt. Never provider-authored. */
export const MODERATION_HELPLINE_TEXT =
  "If you are going through a difficult time, you do not have to face it alone. Consider reaching out to someone you trust, a local helpline, or emergency services.";

/** The words a known replacement kind maps to; unknown kinds show nothing extra. */
export function moderationReplacementText(replacement: string | undefined): string | undefined {
  return replacement === "wellbeingPromptHelpline" ? MODERATION_HELPLINE_TEXT : undefined;
}

/** The notice sentence alone, without any replacement text. */
export function moderationTitle(moderation: NativeAgentModeration): string {
  return moderation.mode === "block"
    ? "This reply was blocked by the provider."
    : "This reply was hidden by the provider.";
}

/**
 * The shared notice for a moderated reply. A block names its reason when the
 * provider gave one; a hidden reply gets the helpline text when the provider
 * replaced it with a wellbeing prompt.
 */
export function moderationNoticeText(moderation: NativeAgentModeration): string {
  const title = moderationTitle(moderation);
  const replacement = moderationReplacementText(moderation.replacement);
  if (replacement) return `${title} ${replacement}`;
  if (moderation.mode === "block" && moderation.reason) {
    return `${title} (${moderation.reason})`;
  }
  return title;
}

export function parseNativeAgentModeration(value: unknown): NativeAgentModeration | undefined {
  if (!isRecord(value)) return undefined;
  const mode = value.mode;
  if (mode !== "hide" && mode !== "block") return undefined;
  const reason = boundedLabel(value.reason);
  const replacement = boundedLabel(value.replacement);
  return { mode, ...(reason ? { reason } : {}), ...(replacement ? { replacement } : {}) };
}

// ---------------------------------------------------------------------------
// Notice codes
// ---------------------------------------------------------------------------

/**
 * Stable codes for runtime conditions several providers report in their own
 * words. A coded notice is titled with {@link noticeCodeTitle}, so it reads
 * the same whichever provider raised it; the provider's own message stays as
 * the detail. Unknown codes are dropped by {@link parseNativeAgentNoticeCode}
 * and the notice falls back to its message alone.
 */
export const NATIVE_AGENT_NOTICE_CODES = [
  "reconnecting",
  "config-not-applied",
  "mcp-starting",
  "extension-diagnostic",
] as const;
export type NativeAgentNoticeCode = (typeof NATIVE_AGENT_NOTICE_CODES)[number];

export function parseNativeAgentNoticeCode(value: unknown): NativeAgentNoticeCode | undefined {
  return typeof value === "string" &&
    (NATIVE_AGENT_NOTICE_CODES as readonly string[]).includes(value)
    ? (value as NativeAgentNoticeCode)
    : undefined;
}

export function noticeCodeTitle(code: NativeAgentNoticeCode): string {
  switch (code) {
    case "reconnecting":
      return "Reconnecting to the provider";
    case "config-not-applied":
      return "Configuration not applied";
    case "mcp-starting":
      return "MCP servers starting";
    case "extension-diagnostic":
      return "Extension diagnostic";
  }
}

/**
 * One line for a coded notice: `<title>: <message>`, or the message alone
 * when it has no known code or already starts with the title.
 */
export function codedNoticeText(notice: { message: string; code?: unknown }): string {
  const code = parseNativeAgentNoticeCode(notice.code);
  if (!code) return notice.message;
  const title = noticeCodeTitle(code);
  const message = notice.message.trim();
  if (!message || message === title) return title;
  if (message.toLowerCase().startsWith(title.toLowerCase())) return message;
  return `${title}: ${message}`;
}
