import { buildNativeComposerPrompt } from "@/lib/chat/design-opening-context";
import { buildInitialPromptWithAttachmentReferences } from "@/lib/initial-prompt-attachments";
import type { NativeComposeDraft } from "@/stores/nativeComposeStore";
import type { FileMention } from "@/types";

type DraftContent = Pick<NativeComposeDraft, "text" | "mentions" | "attachments" | "annotations">;
type SerializeMentions = (text: string, mentions: FileMention[]) => string;

/**
 * The first prompt the unassigned composer builds from `draft`.
 *
 * A coordinator's or a bug report's launch prompt is exactly this text: the
 * user wrote it in that composer, and the launch carries it to the bound tab.
 */
export function firstPromptFromDraft(
  draft: DraftContent,
  tabId: string,
  serializeForLLM: SerializeMentions,
): string {
  return buildNativeComposerPrompt(
    buildInitialPromptWithAttachmentReferences(
      serializeForLLM(draft.text, draft.mentions),
      draft.attachments.map(({ name, path }) => ({ name, path })),
    ),
    tabId,
    draft.annotations,
  );
}

/**
 * Whether the tab's draft is the launch prompt's own, so the launch may claim
 * it under its request id and clear it once the dispatch is accepted.
 *
 * A launch prompt (a tab's opening prompt, a coordinator's first prompt) is
 * sent from its own text, not from the composer. The caller first verifies
 * that every draft attachment belongs to the launch. The draft is the launch's
 * when it:
 * - already carries the launch's request id (an earlier attempt restored it);
 * - holds no typed text, only what the launch seeded (opening images); or
 * - is the text the launch prompt was built from in the unassigned composer.
 *
 * Anything else is a different message the user typed while the launch
 * waited, and must outlive the launch.
 */
export function launchPromptOwnsDraft(
  draft: DraftContent & Pick<NativeComposeDraft, "requestId">,
  launch: { text: string; requestId: string },
  tabId: string,
  serializeForLLM: SerializeMentions,
): boolean {
  if (draft.requestId !== undefined) return draft.requestId === launch.requestId;
  if (!draft.text.trim() && draft.annotations.length === 0) return true;
  return firstPromptFromDraft(draft, tabId, serializeForLLM).trim() === launch.text.trim();
}
