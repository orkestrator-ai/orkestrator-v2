import { splitSentences } from "./key-information-blocks";

/** The header's one-line error is cut to at most this many characters. */
export const PIPELINE_ERROR_SUMMARY_MAX_LENGTH = 160;

/**
 * The short form of a pipeline error shown in the build header: its first
 * line, cut to the first sentence, and to a word boundary when that sentence
 * is still too long. `truncated` says whether the text summary omits anything.
 */
export function pipelineErrorSummary(error: string): { summary: string; truncated: boolean } {
  const full = error.replace(/\r\n?/g, "\n").trim();
  const firstLine =
    full
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "";
  let summary = splitSentences(firstLine)[0] ?? firstLine;
  if (summary.length > PIPELINE_ERROR_SUMMARY_MAX_LENGTH) {
    const limit = PIPELINE_ERROR_SUMMARY_MAX_LENGTH - 1;
    // A code point spanning two UTF-16 units must fit before the ellipsis.
    const lastCodePoint = summary.codePointAt(limit - 1) ?? 0;
    const cut = summary.slice(0, lastCodePoint > 0xffff ? limit - 1 : limit);
    const lastSpace = cut.lastIndexOf(" ");
    const head = lastSpace > PIPELINE_ERROR_SUMMARY_MAX_LENGTH / 2 ? cut.slice(0, lastSpace) : cut;
    summary = `${head.replace(/[\s,;:.]+$/, "")}…`;
  }
  return { summary, truncated: summary !== full };
}
