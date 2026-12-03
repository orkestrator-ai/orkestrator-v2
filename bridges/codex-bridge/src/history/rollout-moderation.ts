/**
 * Moderated replies on a history reload.
 *
 * Live, the item adapter replaces a hidden or blocked `agentMessage` with its
 * notice (`messages/moderation.ts`). A reload reads the rollout instead, where
 * the reply's text is a `response_item` assistant message and the turn item
 * Codex recorded for it is an `event_msg` `item_completed` whose `item` is the
 * core `AgentMessage`. The moderation, when the rollout keeps one, is on that
 * item, in the same spelling as the app-server item (as `McpToolCall` records
 * are; snake-case is accepted too). The two records name no common id, so
 * they pair by the reply's text within a turn, whichever comes first:
 * {@link RolloutModerations.noteCompletedItem} rewrites a part already
 * replayed, and {@link RolloutModerations.take} moderates one replayed after.
 *
 * Not yet checked against a rollout holding a real moderated reply: no
 * scripted or loopback path makes Codex moderate one.
 */
import type { NormalizedMessage, NormalizedPart } from "../messages/types.js";
import {
  moderationNoticeText,
  type NativeAgentModeration,
} from "@orkestrator/protocol/native-agent";
import { codexModeration } from "../messages/moderation.js";

/** The rollout's spelling of an assistant reply turn item (`TurnItem::AgentMessage`). */
export const ROLLOUT_AGENT_MESSAGE_ITEM_TYPE = "AgentMessage";

/** Moderated replies a turn may hold before later ones go unpaired. */
const MAX_PENDING_PER_TURN = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The reply's text: `content: [{ type: "Text", text }]`, or a plain `text`. */
function agentMessageText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === "string") return item.text;
  if (!Array.isArray(item.content)) return undefined;
  const texts = item.content
    .map((entry) => (isRecord(entry) && typeof entry.text === "string" ? entry.text : undefined))
    .filter((text): text is string => text !== undefined);
  return texts.length > 0 ? texts.join("") : undefined;
}

/** The part a moderated reply replays as. */
export function moderatedTextPart(moderation: NativeAgentModeration): NormalizedPart {
  return { type: "text", content: moderationNoticeText(moderation), moderation };
}

export class RolloutModerations {
  private turnId: string | undefined;
  private readonly pending = new Map<string, NativeAgentModeration>();

  /** Pairing never crosses a turn. */
  enterTurn(turnId: string | undefined): void {
    if (turnId === this.turnId) return;
    this.turnId = turnId;
    this.pending.clear();
  }

  /**
   * An `item_completed` record's item. When it is a moderated `AgentMessage`,
   * rewrites the newest matching text part of the turn's assistant rows, or,
   * when none has replayed yet, keeps the moderation for {@link take}.
   */
  noteCompletedItem(item: unknown, messages: NormalizedMessage[]): void {
    if (!isRecord(item) || item.type !== ROLLOUT_AGENT_MESSAGE_ITEM_TYPE) return;
    const moderation = codexModeration(item.moderation);
    if (!moderation) return;
    const text = agentMessageText(item);
    if (text === undefined) return;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role !== "assistant") continue;
      if (this.turnId !== undefined && message.turnId !== this.turnId) break;
      for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex -= 1) {
        const part = message.parts[partIndex]!;
        if (part.type !== "text" || part.moderation || part.content !== text) continue;
        message.parts[partIndex] = moderatedTextPart(moderation);
        if (message.content === text) message.content = moderationNoticeText(moderation);
        return;
      }
    }
    if (this.pending.size < MAX_PENDING_PER_TURN) this.pending.set(text, moderation);
  }

  /** The moderation recorded for a reply about to replay, consumed once. */
  take(text: string): NativeAgentModeration | undefined {
    const moderation = this.pending.get(text);
    if (moderation) this.pending.delete(text);
    return moderation;
  }
}
