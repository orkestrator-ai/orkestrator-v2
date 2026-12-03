/**
 * A provider's moderation of an assistant reply (Codex 0.173.0
 * `agentMessage.moderation.display`), as the provider-neutral
 * `NativeAgentModeration` ("Provider-neutral turn shapes" in
 * `docs/architecture/agent-engines.md`).
 *
 * Codex sends `{ moderated, display }` on an `agentMessage` item, where
 * `display` is `AgentMessageDisplay`: `{ mode: "show", annotation?,
 * trustedContacts }`, `{ mode: "hide", replacement: AnswerReplacement }` or
 * `{ mode: "block", reason: BlockReason }`. Only `hide` and `block` are
 * moderation: the bridge then never keeps the reply's text, live or on a
 * reload, and shows `moderationNoticeText` in its place. `show`, with or
 * without an annotation, leaves the reply as it is.
 */
import {
  parseNativeAgentModeration,
  type NativeAgentModeration,
} from "@orkestrator/protocol/native-agent";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function kindOf(value: unknown): string | undefined {
  return isRecord(value) && typeof value.kind === "string" ? value.kind : undefined;
}

/** `BlockReason` → `protection:<type>`, `cyber`, or another kind's own name. */
function blockReason(value: unknown): string | undefined {
  const kind = kindOf(value);
  if (kind !== "protection" || !isRecord(value)) return kind;
  const type = value.protectionType ?? value.protection_type;
  return typeof type === "string" && type ? `protection:${type}` : kind;
}

/**
 * The moderation an app-server `agentMessage.moderation` (or a rollout's copy
 * of it) asks for, or undefined when the reply is shown. Snake-case keys are
 * accepted too, since a rollout may spell them that way. Labels the shared
 * shape cannot carry (prose, over-long) are dropped; the mode never is.
 */
export function codexModeration(moderation: unknown): NativeAgentModeration | undefined {
  if (!isRecord(moderation) || !isRecord(moderation.display)) return undefined;
  const display = moderation.display;
  if (display.mode === "hide") {
    return parseNativeAgentModeration({ mode: "hide", replacement: kindOf(display.replacement) });
  }
  if (display.mode === "block") {
    return parseNativeAgentModeration({ mode: "block", reason: blockReason(display.reason) });
  }
  return undefined;
}
