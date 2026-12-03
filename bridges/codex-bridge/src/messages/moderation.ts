/**
 * A provider's moderation of an assistant reply (Codex 0.173.0
 * `agentMessage.moderation.display`), in the bridge's own shape.
 *
 * Codex sends `{ moderated, display }` on an `agentMessage` item, where
 * `display` is `AgentMessageDisplay`: `{ mode: "show", annotation?,
 * trustedContacts }`, `{ mode: "hide", replacement: AnswerReplacement }` or
 * `{ mode: "block", reason: BlockReason }`. Only `hide` and `block` are
 * moderation: the bridge then never keeps the reply's text, live or on a
 * reload, and shows {@link moderationNoticeText} in its place. `show`, with or
 * without an annotation, leaves the reply as it is.
 *
 * The field names match the provider-neutral `NativeAgentModeration` planned
 * for `@orkestrator/protocol` (`output/upgrade/shapes.md`, section 2).
 */

export interface CodexModeration {
  mode: "hide" | "block";
  /** `protection:<protectionType>` or `cyber` (from `BlockReason`); bounded. */
  reason?: string;
  /** `AnswerReplacement.kind`, e.g. `wellbeingPromptHelpline`; bounded. */
  replacement?: string;
}

/** Longest label kept from a provider reason or replacement kind. */
export const MAX_MODERATION_LABEL_LENGTH = 96;

const HIDDEN_NOTICE = "This reply was hidden by the provider.";
const BLOCKED_NOTICE = "This reply was blocked by the provider.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A short, single-line label, or undefined. */
function label(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return trimmed ? trimmed.slice(0, MAX_MODERATION_LABEL_LENGTH) : undefined;
}

/** `BlockReason` → `protection:<type>`, `cyber`, or another kind's own name. */
function blockReason(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const kind = label(value.kind);
  if (kind === "protection") {
    const type = label(value.protectionType ?? value.protection_type);
    return label(type ? `protection:${type}` : "protection");
  }
  return kind;
}

/**
 * The moderation an app-server `agentMessage.moderation` (or a rollout's copy
 * of it) asks for, or undefined when the reply is shown. Snake-case keys are
 * accepted too, since a rollout may spell them that way.
 */
export function codexModeration(moderation: unknown): CodexModeration | undefined {
  if (!isRecord(moderation)) return undefined;
  const display = moderation.display;
  if (!isRecord(display)) return undefined;
  if (display.mode === "hide") {
    const replacement = isRecord(display.replacement) ? label(display.replacement.kind) : undefined;
    return { mode: "hide", ...(replacement ? { replacement } : {}) };
  }
  if (display.mode === "block") {
    const reason = blockReason(display.reason);
    return { mode: "block", ...(reason ? { reason } : {}) };
  }
  return undefined;
}

/** What the transcript shows in place of a moderated reply. */
export function moderationNoticeText(moderation: CodexModeration): string {
  return moderation.mode === "hide" ? HIDDEN_NOTICE : BLOCKED_NOTICE;
}
