import type { TranscriptAnnotationSource } from "@orkestrator/protocol/transcript-annotations";

// The envelope lives in the protocol package so the backend can strip it from
// session titles with the same rules the renderer uses to display it.
export {
  MAX_TRANSCRIPT_ANNOTATIONS,
  MAX_TRANSCRIPT_ANNOTATION_COMMENT_LENGTH,
  MAX_TRANSCRIPT_ANNOTATION_TEXT_LENGTH,
  buildPromptWithTranscriptAnnotations,
  isTranscriptAnnotation,
  normalizeTranscriptAnnotationComment,
  normalizeTranscriptAnnotationText,
  parsePromptTranscriptReferences,
  sendableTranscriptAnnotations,
  stripTranscriptAnnotations,
  transcriptAnnotationsFromReferences,
} from "@orkestrator/protocol/transcript-annotations";
export type {
  PromptTranscriptReference,
  TranscriptAnnotation,
  TranscriptAnnotationSource,
} from "@orkestrator/protocol/transcript-annotations";

/** Short user-facing label for where an annotation came from. */
export function transcriptAnnotationSourceLabel(
  source: TranscriptAnnotationSource | undefined,
): string {
  if (source === "browser") return "Browser element";
  if (source === "design") return "Design context";
  return "Selected text";
}

/**
 * Whose words the note on a sent quote is: a quote collected inside a browser
 * page carries that page's content, every other note is the user's own.
 */
export function transcriptReferenceNoteLabel(
  source: TranscriptAnnotationSource | undefined,
): string {
  return source === "browser" ? "Note from the page" : "Your comment";
}
