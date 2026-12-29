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
  /**
   * Link definitions from other parts that this one uses, to be parsed ahead of
   * it. Together with the text they stay within the parser's limit.
   */
  definitions?: string;
}

/** Sections shown formatted; the text after them is shown as written. */
export const MAX_FORMATTED_NOTES_SECTIONS = 16;

/** What may stand before a code fence inside a quote, and inside a list item. */
const QUOTE_PREFIX = /^(?: {0,3}>[ \t]?)+/;
const LIST_PREFIX = /^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))+/;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
/** A line that belongs to the block above it even after a blank line. */
const CONTINUES_BLOCK = /^(?:\s|>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$))/;

/** `[label]: address "title"` on one line; `[^label]:` is a footnote. */
const LINK_DEFINITION =
  /^ {0,3}\[(?!\^)((?:[^[\]\\]|\\.){1,999})\]:[ \t]*(?:<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/;
/** Longer lines are not read as definitions; an address has no use for more. */
const MAX_LINK_DEFINITION = 4_000;
const BRACKETED = /\[((?:[^[\]\\]|\\[\s\S]){1,999})\]/g;

interface LinkDefinition {
  offset: number;
  /** The line and the blank line that ends it. */
  source: string;
}

type LinkDefinitions = ReadonlyMap<string, LinkDefinition>;

interface Fence {
  run: string;
  quoted: boolean;
  /** The column its list item's text starts in; zero when no list marker precedes it. */
  column: number;
}

/** Labels match as in Markdown: case and the amount of white space do not count. */
function labelKey(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase().toUpperCase();
}

/** The column after this text, with tab stops every four. */
function columnAfter(text: string): number {
  let column = 0;
  for (const character of text) column += character === "\t" ? 4 - (column % 4) : 1;
  return column;
}

/** The fence a line opens, or null. */
function openedFence(line: string): Fence | null {
  const inQuote = line.replace(QUOTE_PREFIX, "");
  const inItem = inQuote.replace(LIST_PREFIX, "");
  const [, run, info = ""] = FENCE.exec(inItem) ?? [];
  // With a backtick after it, a run of backticks is code within a line.
  if (!run || (run.startsWith("`") && info.includes("`"))) return null;
  return {
    run,
    quoted: inQuote !== line,
    column: inItem === inQuote ? 0 : columnAfter(inQuote.slice(0, inQuote.indexOf(run))),
  };
}

/** Whether the quote or list item that holds a fence ends before this line, and the fence with it. */
function leavesFence(line: string, fence: Fence): boolean {
  if (fence.quoted && !QUOTE_PREFIX.test(line)) return true;
  const text = fence.quoted ? line.replace(QUOTE_PREFIX, "") : line;
  return text.trim() !== "" && columnAfter(/^[ \t]*/.exec(text)![0]) < fence.column;
}

function closesFence(line: string, fence: Fence): boolean {
  const text = fence.quoted ? line.replace(QUOTE_PREFIX, "") : line;
  const [, run = "", rest = ""] = FENCE.exec(text) ?? [];
  return run.startsWith(fence.run) && !rest.trim();
}

/**
 * Offsets where a top-level block starts, so cutting there changes no
 * formatting, and the link definitions, which count for the whole text.
 */
function scanBlocks(text: string): { starts: number[]; definitions: LinkDefinitions } {
  const starts = [0];
  const definitions = new Map<string, LinkDefinition>();
  let fence: Fence | null = null;
  let afterBlank = false;
  // A definition cannot follow a paragraph's line directly.
  let mayDefine = true;
  for (let offset = 0; offset < text.length;) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(offset, end).replace(/\r$/, "");
    const blank = line.trim() === "";
    if (fence && leavesFence(line, fence)) fence = null;
    if (fence) {
      if (closesFence(line, fence)) {
        fence = null;
        mayDefine = true;
      }
    } else {
      const heading = ATX_HEADING.test(line);
      if (offset > 0 && !blank && (heading || (afterBlank && !CONTINUES_BLOCK.test(line)))) {
        starts.push(offset);
      }
      const label: string | null | undefined =
        mayDefine && line.length <= MAX_LINK_DEFINITION ? LINK_DEFINITION.exec(line)?.[1] : null;
      const key: string = label ? labelKey(label) : "";
      // The first definition of a label is the one that counts.
      if (key && !definitions.has(key)) {
        definitions.set(key, { offset, source: `${line.trim()}\n\n` });
      }
      mayDefine = blank || heading || key !== "";
      fence = openedFence(line);
    }
    afterBlank = blank;
    offset = end + 1;
  }
  return { starts, definitions };
}

/** The definitions from elsewhere for the labels in one block. */
function definitionsUsed(
  text: string,
  from: number,
  to: number,
  definitions: LinkDefinitions,
): Set<LinkDefinition> {
  const used = new Set<LinkDefinition>();
  if (definitions.size === 0) return used;
  for (const [, label = ""] of text.slice(from, to).matchAll(BRACKETED)) {
    const definition = definitions.get(labelKey(label));
    if (definition && (definition.offset < from || definition.offset >= to)) used.add(definition);
  }
  return used;
}

/**
 * The notes in parts the Markdown parser takes whole. It stops at
 * `MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS`, which is less than notes may have, so
 * longer notes are cut between blocks and every part is shown. The texts joined
 * are exactly the notes. A part brings the link definitions it uses from other
 * parts; a footnote works only within its own part.
 */
export function notesSections(
  text: string,
  limit: number = MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS,
  maxFormatted = MAX_FORMATTED_NOTES_SECTIONS,
): NotesSection[] {
  if (text.length <= limit) return [{ text, formatted: true }];
  const { starts, definitions } = scanBlocks(text);
  const sections: NotesSection[] = [];
  let from = 0;
  let needed = new Set<LinkDefinition>();
  let neededLength = 0;
  const push = (to: number) => {
    if (to <= from) return;
    const formatted = to - from <= limit;
    let brought = "";
    if (formatted) {
      for (const { offset, source } of needed) {
        const elsewhere = offset < from || offset >= to;
        if (elsewhere && to - from + brought.length + source.length <= limit) brought += source;
      }
    }
    sections.push({
      text: text.slice(from, to),
      formatted,
      ...(brought ? { definitions: brought } : {}),
    });
    from = to;
    needed = new Set();
    neededLength = 0;
  };
  for (const [index, start] of starts.entries()) {
    if (sections.length >= maxFormatted) break;
    const end = starts[index + 1] ?? text.length;
    const used = definitionsUsed(text, start, end, definitions);
    let added = 0;
    for (const definition of used) if (!needed.has(definition)) added += definition.source.length;
    if (end - from + neededLength + added > limit) push(start);
    for (const definition of used) {
      if (needed.has(definition)) continue;
      needed.add(definition);
      neededLength += definition.source.length;
    }
  }
  if (sections.length >= maxFormatted) {
    if (from < text.length) sections.push({ text: text.slice(from), formatted: false });
  } else push(text.length);
  return sections;
}
