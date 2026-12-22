import { extractMarkedAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";

/** An attachment a queued prompt carries, as the queue row shows it. */
export interface QueuedPromptAttachment {
  name: string;
  path?: string;
  type?: "image" | "file";
}

/**
 * What a queued prompt row shows: its text without the marked path-reference
 * block and with each `@` mention's reference folded to the mention, and the
 * attachments it carries. Editing or sending the item keeps the full text.
 *
 * The block is transport for the agent, not something the user wrote, so the
 * queue hides it exactly as the transcript does
 * (`extractMarkedAttachmentReferences`). The structured attachments win when
 * the row has them; otherwise the files the block names are shown.
 */
export function queuedPromptDisplay(
  text: string,
  attachments?: readonly QueuedPromptAttachment[],
): { text: string; attachments: QueuedPromptAttachment[] } {
  const marked = extractMarkedAttachmentReferences(text);
  return {
    text: foldMentionReferences(marked.prompt),
    attachments:
      attachments && attachments.length > 0
        ? [...attachments]
        : marked.attachments.map(({ name, path }) => ({ name, path })),
  };
}

/**
 * The structured attachments a queued item carries, read defensively from its
 * stored record (`{ type, path, filename }`).
 */
export function queuedPromptAttachments(queued: unknown): QueuedPromptAttachment[] {
  if (!queued || typeof queued !== "object") return [];
  const candidates = (queued as { attachments?: unknown }).attachments;
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((candidate): QueuedPromptAttachment[] => {
    if (!candidate || typeof candidate !== "object") return [];
    const attachment = candidate as Record<string, unknown>;
    const path = typeof attachment.path === "string" && attachment.path ? attachment.path : "";
    const name =
      typeof attachment.filename === "string" && attachment.filename
        ? attachment.filename
        : (path.split(/[\\/]/).at(-1) ?? "");
    return [
      {
        name: name || "attachment",
        ...(path ? { path } : {}),
        ...(attachment.type === "image" || attachment.type === "file"
          ? { type: attachment.type }
          : {}),
      },
    ];
  });
}

export { queuedPromptEditText } from "@orkestrator/protocol/initial-prompt-attachments";
