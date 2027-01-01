import { queuedPromptEditSource } from "@/lib/prompt-queue-edit";
import { designOpeningAnnotationId } from "./design-opening-context";
import { withoutDesignOpening } from "./prompt-guidance";
import { isTranscriptAnnotation, type TranscriptAnnotation } from "./transcript-annotations";

/** A queued prompt as its transfer saved it. */
interface TransferredPrompt {
  text: string;
  attachments: readonly unknown[];
  annotations?: unknown;
  metadata?: unknown;
}

/** The same prompt as the native composer holds it. */
export interface TransferredComposerDraft {
  text: string;
  annotations: TranscriptAnnotation[];
  metadata: unknown;
}

/**
 * Takes a transferred prompt apart for the native composer: the user's words in
 * the input, each quote as a draft annotation, and other guidance in the draft's
 * metadata. Sending puts all of it back.
 *
 * The transfer saves the whole text, because a client that predates this reads
 * only the text and would otherwise lose the quotes. So every native composer
 * that adopts a transferred draft, directly or through recovery, comes through
 * here. A draft that was taken apart already passes through unchanged.
 */
export function transferredComposerDraft(
  value: TransferredPrompt,
  tabId: string,
): TransferredComposerDraft {
  const { text, quotes, guidance, designOpening } = queuedPromptEditSource(value);
  const restored = quotes.map((quote): TranscriptAnnotation => {
    // A draft hands a browser note to a web annotation thread and stops sending
    // it. This one was sent already, so it stays a fixed quote of the page.
    if (quote.source === "browser") {
      return { id: quote.id, text: quote.text, comment: "", pageNote: quote.comment };
    }
    // Under this id sending writes the canvas instructions for the reference,
    // and removing the reference removes them.
    return quote.id === designOpening?.quoteId
      ? { ...quote, id: designOpeningAnnotationId(tabId) }
      : quote;
  });
  const kept = designOpening ? withoutDesignOpening(guidance, designOpening) : guidance;
  return {
    text,
    annotations: [
      ...(Array.isArray(value.annotations) ? value.annotations.filter(isTranscriptAnnotation) : []),
      ...restored,
    ],
    metadata:
      kept.before || kept.after
        ? { ...(value.metadata as object | undefined), guidance: kept }
        : value.metadata,
  };
}
