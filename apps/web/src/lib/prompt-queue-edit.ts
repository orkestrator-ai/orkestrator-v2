import {
  buildInitialPromptWithAttachmentReferences,
  extractMarkedAttachmentReferences,
} from "@orkestrator/protocol/initial-prompt-attachments";
import {
  promptQueueEditLeaseExpired,
  type PromptQueueEditBeginRefusal,
  type PromptQueueEditConflict,
  type PromptQueueEditLease,
  type PromptQueueEditView,
} from "@orkestrator/protocol/prompt-queue-edit";
import {
  findDesignOpening,
  splitPromptGuidance,
  withoutDesignOpening,
  type DesignOpening,
  type PromptGuidance,
} from "@/lib/chat/prompt-guidance";
import { queuedPromptEditText } from "@/lib/chat/queued-prompt-text";
import {
  buildPromptWithTranscriptAnnotations,
  parsePromptTranscriptReferences,
  transcriptAnnotationsFromReferences,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";

export type { PromptQueueEditConflict, PromptQueueEditView };

// The answers of the in-place edit commands, as the web reads them. The queue
// itself is opaque here: callers refresh their own projection afterwards.

export type PromptQueueEditBeginResult =
  | {
      status: "editing";
      lease: PromptQueueEditLease;
      message: unknown;
      tookOver?: boolean;
      queue: unknown;
    }
  | {
      status: "refused";
      reason: PromptQueueEditBeginRefusal;
      expiresAt?: string;
      queue: unknown;
    };

export type PromptQueueEditRenewResult =
  | { status: "renewed"; expiresAt: string }
  | { status: "conflict"; reason: PromptQueueEditConflict };

export type PromptQueueEditFinishResult =
  | { status: "committed" | "released"; queue: unknown }
  | { status: "conflict"; reason: PromptQueueEditConflict; current?: unknown; queue: unknown };

export type PromptQueueEditFinish =
  | { outcome: "cancel" | "release-expired" }
  | { outcome: "commit"; text: string; attachments?: readonly unknown[] };

/** A file or image a queued prompt carries, as stored. */
export interface QueuedPromptStoredAttachment {
  type: "image" | "file";
  path: string;
  filename?: string;
  dataUrl?: string;
  [key: string]: unknown;
}

/** What the editor starts from: the text a person wrote, and what goes with it. */
export interface QueuedPromptEditSource {
  /** The text without the attachment path-reference block, when that block was removable. */
  text: string;
  attachments: QueuedPromptStoredAttachment[];
  /** Whether a path-reference block was removed, so a commit writes it back. */
  referencesStripped: boolean;
  /** The quotes the text carried. A commit writes the ones kept back. */
  quotes: TranscriptAnnotation[];
  /** Guidance Orkestrator wrapped around the user's words, kept out of the editor. */
  guidance: PromptGuidance;
  /** The part of `guidance` that one of the quotes brought, so removing it removes both. */
  designOpening?: DesignOpening;
}

/** The stored attachments of a queued item, keeping only well-formed ones. */
export function queuedPromptStoredAttachments(message: unknown): QueuedPromptStoredAttachment[] {
  if (!message || typeof message !== "object") return [];
  const candidates = (message as { attachments?: unknown }).attachments;
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((candidate): QueuedPromptStoredAttachment[] => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const attachment = candidate as Record<string, unknown>;
    if (attachment.type !== "image" && attachment.type !== "file") return [];
    if (typeof attachment.path !== "string" || !attachment.path) return [];
    return [attachment as QueuedPromptStoredAttachment];
  });
}

/** The display name of a stored attachment. */
export function queuedPromptAttachmentName(attachment: QueuedPromptStoredAttachment): string {
  return attachment.filename || attachment.path.split(/[\\/]/).at(-1) || "attachment";
}

/**
 * The editor's starting point for a queued item. What Orkestrator added for the
 * agent is hidden and written back on commit: the quotes the item carries, a
 * marked path-reference block that names exactly its attachments, and guidance
 * around the person's words.
 */
export function queuedPromptEditSource(message: unknown): QueuedPromptEditSource {
  const record = (message && typeof message === "object" ? message : {}) as Record<string, unknown>;
  const raw = typeof record.text === "string" ? record.text : "";
  const attachments = queuedPromptStoredAttachments(message);
  const { cleanPrompt, references } = parsePromptTranscriptReferences(raw);
  const withoutPaths = queuedPromptEditText(cleanPrompt, attachments);
  const { text, guidance } = splitPromptGuidance(withoutPaths);
  const quotes = transcriptAnnotationsFromReferences(references, "queued-quote");
  const designOpening = findDesignOpening(guidance, quotes);
  return {
    text,
    guidance,
    ...(designOpening ? { designOpening } : {}),
    attachments,
    referencesStripped: withoutPaths !== cleanPrompt,
    quotes,
  };
}

/**
 * What a commit sends: the edited text with everything the editor hid put back
 * around it in the order sending wrote it. The path-reference block is rebuilt
 * for the attachments still kept when the source had one, and the quotes for
 * those still kept. The canvas instructions a design reference brought go with
 * it when it was removed. Text and attachments travel in one request, so they
 * change together.
 */
export function queuedPromptEditCommit(
  source: Pick<QueuedPromptEditSource, "referencesStripped" | "guidance" | "designOpening">,
  text: string,
  attachments: readonly QueuedPromptStoredAttachment[],
  quotes: readonly TranscriptAnnotation[] = [],
): { text: string; attachments: QueuedPromptStoredAttachment[] } {
  const kept = [...attachments];
  const { designOpening } = source;
  const { before, after } =
    designOpening && !quotes.some(({ id }) => id === designOpening.quoteId)
      ? withoutDesignOpening(source.guidance, designOpening)
      : source.guidance;
  const guided = before || after ? `${before}${text.trim()}${after}`.trim() : text;
  const withPaths = source.referencesStripped
    ? buildInitialPromptWithAttachmentReferences(
        extractMarkedAttachmentReferences(guided).prompt,
        kept.map((attachment) => ({
          name: queuedPromptAttachmentName(attachment),
          path: attachment.path,
        })),
      )
    : guided;
  return { text: buildPromptWithTranscriptAnnotations(withPaths, quotes), attachments: kept };
}

/** Whether a commit would leave the prompt with nothing to send. */
export function queuedPromptEditEmpty(
  text: string,
  attachments: readonly QueuedPromptStoredAttachment[],
  quotes: readonly TranscriptAnnotation[] = [],
): boolean {
  return text.trim().length === 0 && attachments.length === 0 && quotes.length === 0;
}

/** How a queued row stands with respect to in-place edits. */
export type QueuedPromptEditState =
  /** This client is editing it. */
  | "local"
  /** Another client holds a live lease. */
  | "elsewhere"
  /** A lease ran out without being finished: held until someone reviews it. */
  | "review";

/** The edit state of each queued item, from the projection's `editing` list. */
export function queuedPromptEditStates(
  editing: readonly PromptQueueEditView[] | undefined,
  localLeaseId: string | undefined,
  now = Date.now(),
): Map<string, QueuedPromptEditState> {
  const states = new Map<string, QueuedPromptEditState>();
  for (const view of editing ?? []) {
    states.set(
      view.messageId,
      view.leaseId === localLeaseId
        ? "local"
        : promptQueueEditLeaseExpired(view, now)
          ? "review"
          : "elsewhere",
    );
  }
  return states;
}

/** The note a queued row shows for its edit state. */
export function queuedPromptEditNote(state: QueuedPromptEditState): string {
  switch (state) {
    case "local":
      return "Editing; it will not be sent until you save or cancel.";
    case "elsewhere":
      return "Being edited on another device; it will not be sent until that edit finishes.";
    case "review":
      return "An edit was left unfinished, so this prompt is held. Edit it or release it to send.";
  }
}

/** Why an edit could not begin, as the person reads it. */
export function describePromptQueueEditRefusal(reason: PromptQueueEditBeginRefusal): string {
  switch (reason) {
    case "missing":
      return "This prompt already left the queue, so it can no longer be edited.";
    case "frozen":
      return "This queued item can't be edited.";
    case "held-elsewhere":
      return "This prompt is being edited on another device. Take over to edit it here.";
  }
}

/** A conflict the editor shows, with what the person can do about it. */
export function describePromptQueueEditConflict(reason: PromptQueueEditConflict): string {
  switch (reason) {
    case "lease-lost":
      return "Another device took over editing this prompt. Your text is still here.";
    case "changed":
      return "This prompt was changed elsewhere while you were editing. Your text is still here.";
    case "missing":
      return "This prompt was removed from the queue while you were editing. Your text is still here.";
  }
}
