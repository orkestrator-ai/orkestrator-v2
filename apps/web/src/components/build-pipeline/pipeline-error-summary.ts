import { splitSentences } from "./key-information-blocks";

/** The header's one-line error is cut to at most this many characters. */
export const PIPELINE_ERROR_SUMMARY_MAX_LENGTH = 160;

/**
 * The short form of a pipeline error shown in the build header: its first
 * line, cut to the first sentence, and to a word boundary when that sentence
 * is still too long. `truncated` says whether anything was left out, which is
 * what decides whether the header offers the full error.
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
    const cut = summary.slice(0, PIPELINE_ERROR_SUMMARY_MAX_LENGTH - 1);
    const lastSpace = cut.lastIndexOf(" ");
    const head = lastSpace > PIPELINE_ERROR_SUMMARY_MAX_LENGTH / 2 ? cut.slice(0, lastSpace) : cut;
    summary = `${head.replace(/[\s,;:.]+$/, "")}…`;
  }
  return { summary, truncated: summary !== full };
}
