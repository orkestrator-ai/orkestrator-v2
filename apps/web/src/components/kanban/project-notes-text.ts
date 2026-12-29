import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS } from "@/lib/chat/rich-markdown/markdown-plugins";

/** From this share of what agents are sent whole, the page says how close the notes are. */
const NEARLY_FULL = 0.8;

const encoder = new TextEncoder();

export interface NotesLength {
  /** UTF-8 bytes, which is what the prompt limit counts. */
  bytes: number;
  /** Bytes past what agents are sent whole; zero while the notes still fit. */
  over: number;
}

/** How the notes compare with what agents are sent whole, or null while there is nothing to say. */
export function notesLength(text: string): NotesLength | null {
  const limit = PROJECT_NOTES_LIMITS.maxPromptBytes;
  // A UTF-16 unit is at most three bytes, so ordinary notes are never encoded.
  if (text.length * 3 <= limit * NEARLY_FULL) return null;
  const bytes = encoder.encode(text).byteLength;
  if (bytes <= limit * NEARLY_FULL) return null;
  return { bytes, over: Math.max(0, bytes - limit) };
}

/** "9.2 KB", or "12 bytes" where a tenth of a kilobyte would read as zero. */
export function formatNotesSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${(bytes / 1024).toLocaleString("en", { maximumFractionDigits: 1 })} KB`;
}

export interface NotesSection {
  text: string;
  /** False for a part shown as plain text: it is too long for the Markdown parser. */
  formatted: boolean;
}

/** Sections shown formatted; the text after them is shown as written. */
export const MAX_FORMATTED_NOTES_SECTIONS = 16;

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
/** A line that belongs to the block above it even after a blank line. */
const CONTINUES_BLOCK = /^(?:\s|>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$))/;

/** Offsets where a top-level block starts, so cutting there changes no formatting. */
function blockStarts(text: string): number[] {
  const starts = [0];
  let fence: string | null = null;
  let afterBlank = false;
  for (let offset = 0; offset < text.length;) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(offset, end).replace(/\r$/, "");
    const blank = line.trim() === "";
    if (
      offset > 0 &&
      fence === null &&
      !blank &&
      (ATX_HEADING.test(line) || (afterBlank && !CONTINUES_BLOCK.test(line)))
    ) {
      starts.push(offset);
    }
    const marker = FENCE.exec(line);
    if (marker) {
      const [, run = "", rest = ""] = marker;
      if (fence === null) fence = run;
      else if (run[0] === fence[0] && run.length >= fence.length && !rest.trim()) fence = null;
    }
    afterBlank = blank;
    offset = end + 1;
  }
  return starts;
}

/**
 * The notes in parts the Markdown parser takes whole. It stops at
 * `MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS`, which is less than notes may have, so
 * longer notes are cut between blocks and every part is shown. The parts joined
 * are exactly the text. A link reference works only within its own part.
 */
export function notesSections(
  text: string,
  limit: number = MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS,
  maxFormatted = MAX_FORMATTED_NOTES_SECTIONS,
): NotesSection[] {
  if (text.length <= limit) return [{ text, formatted: true }];
  const starts = blockStarts(text);
  const sections: NotesSection[] = [];
  let from = 0;
  const push = (to: number) => {
    if (to > from) {
      sections.push({ text: text.slice(from, to), formatted: to - from <= limit });
      from = to;
    }
  };
  for (const [index, start] of starts.entries()) {
    if (sections.length >= maxFormatted) break;
    const end = starts[index + 1] ?? text.length;
    if (end - from > limit) push(start);
  }
  if (sections.length >= maxFormatted) {
    if (from < text.length) sections.push({ text: text.slice(from), formatted: false });
  } else push(text.length);
  return sections;
}
