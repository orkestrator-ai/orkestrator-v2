/**
 * The `## Orkestrator` section of a repository's root `AGENTS.md`: operating
 * decisions the user approved in a coordinator conversation, which every
 * agent working in the repository reads.
 *
 * A coordinator only proposes entries (`propose_agents_md_update`); the user
 * reviews them in Orkestrator and the backend opens a pull request, which it
 * also merges when the user approved that. This module is the one definition
 * of what a proposal may contain and how it is merged, shared by the backend
 * (which writes the file) and the renderer (which shows the user the resulting
 * diff while they edit), so the diff the user approves is the change the pull
 * request makes.
 *
 * Guarantees:
 * - Everything outside the section is preserved byte for byte. The section is
 *   created at the end of the file when it is missing.
 * - Entries are single-line bullets. Text that could start another Markdown
 *   block (a heading, fence, quote, list, table, HTML or a thematic break),
 *   line breaks, control characters and bidirectional overrides are refused,
 *   so an entry cannot escape the section or hide content.
 * - Edits preserve untargeted entries in order. Additions skip existing
 *   entries and go after the last existing entry. Duplicate targets require
 *   an explicit occurrence.
 * - Changes are re-applied to whatever the base branch holds when the pull
 *   request is made. An addition already present or an unnumbered removal already gone
 *   is a no-op; a replacement whose original is gone is a conflict, reported
 *   rather than guessed.
 *
 * Browser-safe: no Node or Bun imports.
 */

export const AGENTS_MD_FILE = "AGENTS.md";
export const ORKESTRATOR_SECTION_TITLE = "Orkestrator";
export const ORKESTRATOR_SECTION_HEADING = `## ${ORKESTRATOR_SECTION_TITLE}`;

/**
 * Written at the top of the section when the backend creates it, and put in
 * place of an earlier wording (`PREVIOUS_ORKESTRATOR_SECTION_NOTES`) when the
 * backend next changes an existing section.
 *
 * The exception for references exists because the bare rule read as a ban:
 * workers that deleted a to-do left the section naming it, and tickets were
 * marked incomplete for it (root `AGENTS.md`, "Keep references current"). It
 * covers a description the change makes untrue as well as a path, because an
 * outdated status rule was left in place the same way.
 */
export const ORKESTRATOR_SECTION_NOTE =
  "Operating decisions the user approved in Orkestrator coordinator conversations. Every agent working in this repository, workers included, must follow them. Agents change this section only through a coordinator proposal that the user approves as a pull request, except to update what their own change makes stale: a reference to a file it deletes, moves, renames or retires, or a description it makes untrue.";

/**
 * Notes the backend wrote before `ORKESTRATOR_SECTION_NOTE`. A section whose
 * preamble is exactly one of them (ignoring surrounding whitespace) gets the
 * current note when a proposal next changes the section, so a repository that
 * already had the section also gains the reference-update exception. Any
 * other preamble is the user's text and is left alone.
 */
export const PREVIOUS_ORKESTRATOR_SECTION_NOTES: readonly string[] = [
  "Operating decisions the user approved in Orkestrator coordinator conversations. Every agent working in this repository, workers included, must follow them. Agents change this section only through a coordinator proposal that the user approves as a pull request.",
  "Operating decisions the user approved in Orkestrator coordinator conversations. Every agent working in this repository, workers included, must follow them. Agents change this section only through a coordinator proposal that the user approves as a pull request, except to update a reference to a file their change deletes, moves or renames.",
];

const PREVIOUS_NOTES = new Set(PREVIOUS_ORKESTRATOR_SECTION_NOTES);

export const MAX_AGENTS_MD_CHANGES = 20;
export const MAX_AGENTS_MD_ENTRY_CHARS = 500;
export const MAX_AGENTS_MD_REASON_CHARS = 500;
export const MAX_ORKESTRATOR_SECTION_ENTRIES = 200;
export const MAX_AGENTS_MD_BYTES = 1024 * 1024;

export type AgentsMdChangeAction = "add" | "replace" | "remove";

export interface AgentsMdChange {
  action: AgentsMdChangeAction;
  /** The entry to add or remove, or the replacement text. One line. */
  text: string;
  /** For `replace`: the existing entry it replaces. */
  replaces?: string;
  /** For duplicate remove/replace targets only, counted from 1 in section order. */
  occurrence?: number;
  /**
   * With `occurrence`: a fingerprint of the matching entries the occurrence
   * was counted against ({@link bindAgentsMdOccurrences}). Approval binds it
   * to the section the user previewed, so reapplying to a base whose matching
   * entries changed is a conflict instead of editing a different copy.
   */
  matchDigest?: string;
}

export type AgentsMdErrorCode = "invalid-input" | "conflict" | "ambiguous-section" | "too-large";

export class AgentsMdSectionError extends Error {
  readonly code: AgentsMdErrorCode;
  constructor(code: AgentsMdErrorCode, message: string) {
    super(message);
    this.name = "AgentsMdSectionError";
    this.code = code;
  }
}

// Built from strings so no formatter can turn the escapes into raw characters.
const LINE_BREAK = new RegExp("[\\r\\n\\u000b\\u000c\\u0085\\u2028\\u2029]");
// Tabs are allowed (and collapsed); every other C0/C1 control is refused.
const CONTROL = new RegExp("[\\u0000-\\u0008\\u000e-\\u001f\\u007f-\\u009f]");
// Format characters can hide content or create visually identical entries.
const FORMAT = /\p{Cf}/u;
// Keep the more specific diagnostic for bidirectional overrides and isolates.
const BIDI = new RegExp("[\\u202a-\\u202e\\u2066-\\u2069]");
// What could open another Markdown block when it starts a list item's text.
const BLOCK_START =
  /^(?:#|>|<|\||[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|`{3}|~{3}|={3}|-{3}|_{3}|\*{3})/;
const BULLET_PREFIX = /^[-*+][ \t]+/;

/** Collapse whitespace and drop one leading bullet marker a caller may have typed. */
export function normalizeAgentsMdEntry(text: string): string {
  return text
    .replace(/[ \t]+/g, " ")
    .trim()
    .replace(BULLET_PREFIX, "")
    .trim();
}

/** The comparison key: entries differing only in case, spacing or a final full stop are one. */
export function agentsMdEntryKey(text: string): string {
  return normalizeAgentsMdEntry(text.replace(/\p{Cf}/gu, "").normalize("NFKC"))
    .toLowerCase()
    .replace(/[.;]+$/, "")
    .trim();
}

/** A valid entry, normalized, or an `invalid-input` error naming `field`. */
export function validateAgentsMdEntry(value: unknown, field = "text"): string {
  if (typeof value !== "string") throw invalid(`${field} must be a string`);
  if (LINE_BREAK.test(value)) throw invalid(`${field} must be a single line`);
  if (CONTROL.test(value)) throw invalid(`${field} contains control characters`);
  if (BIDI.test(value)) throw invalid(`${field} contains bidirectional control characters`);
  if (FORMAT.test(value)) throw invalid(`${field} contains invisible format characters`);
  const text = normalizeAgentsMdEntry(value);
  if (!text) throw invalid(`${field} is empty`);
  if (text.length > MAX_AGENTS_MD_ENTRY_CHARS)
    throw invalid(`${field} is longer than ${MAX_AGENTS_MD_ENTRY_CHARS} characters`);
  if (BLOCK_START.test(text.normalize("NFKC")))
    throw invalid(
      `${field} must be plain bullet text; it cannot start with a heading, quote, list, fence, table, HTML or rule marker`,
    );
  if (text.includes("<!--") || text.includes("-->"))
    throw invalid(`${field} cannot contain HTML comments`);
  return text;
}

const MATCH_DIGEST_LENGTH = 16;
const MATCH_DIGEST = /^[0-9a-f]{16}$/;

/** 64-bit FNV-1a, as hex: a change detector for one section, not a security boundary. */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(MATCH_DIGEST_LENGTH, "0");
}

function invalid(message: string): AgentsMdSectionError {
  return new AgentsMdSectionError("invalid-input", message);
}

/**
 * Validate a proposal: 1 to {@link MAX_AGENTS_MD_CHANGES} changes, each one
 * line, no two touching the same entry. Returns normalized copies.
 */
export function parseAgentsMdChanges(value: unknown): AgentsMdChange[] {
  if (!Array.isArray(value) || value.length === 0)
    throw invalid("changes must be a non-empty list");
  if (value.length > MAX_AGENTS_MD_CHANGES)
    throw invalid(`At most ${MAX_AGENTS_MD_CHANGES} changes per proposal`);
  const changes = value.map((raw, index): AgentsMdChange => {
    const where = `changes[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw invalid(`${where} must be an object`);
    const fields = raw as Record<string, unknown>;
    const unexpected = Object.keys(fields).find(
      (key) =>
        key !== "action" &&
        key !== "text" &&
        key !== "replaces" &&
        key !== "occurrence" &&
        key !== "matchDigest",
    );
    if (unexpected) throw invalid(`${where} has an unexpected field: ${unexpected}`);
    const action = fields.action;
    if (action !== "add" && action !== "replace" && action !== "remove")
      throw invalid(`${where}.action must be add, replace or remove`);
    const text = validateAgentsMdEntry(fields.text, `${where}.text`);
    const { occurrence } = fields;
    if (occurrence !== undefined) {
      if (action === "add") throw invalid(`${where}.occurrence is only for remove or replace`);
      if (typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1)
        throw invalid(`${where}.occurrence must be a positive integer`);
    }
    const { matchDigest } = fields;
    if (matchDigest !== undefined) {
      if (occurrence === undefined)
        throw invalid(`${where}.matchDigest is only for changes with an occurrence`);
      if (typeof matchDigest !== "string" || !MATCH_DIGEST.test(matchDigest))
        throw invalid(`${where}.matchDigest must be ${MATCH_DIGEST_LENGTH} lowercase hex digits`);
    }
    const target =
      occurrence === undefined
        ? {}
        : { occurrence, ...(matchDigest === undefined ? {} : { matchDigest }) };
    if (action !== "replace") {
      if (fields.replaces !== undefined)
        throw invalid(`${where}.replaces is only for replace changes`);
      return { action, text, ...target };
    }
    const replaces = validateAgentsMdEntry(fields.replaces, `${where}.replaces`);
    if (agentsMdEntryKey(replaces) === agentsMdEntryKey(text))
      throw invalid(`${where} replaces an entry with the same text`);
    return { action, text, replaces, ...target };
  });
  // Sources (what a remove or replace edits) are scoped by occurrence, so one
  // proposal can edit different copies of one entry. An unnumbered source
  // claims every copy. Destinations (what an add or replace writes) stay
  // unscoped: two changes never introduce the same entry, and no change
  // writes an entry another one edits.
  const sources = new Map<string, Set<number | "*">>();
  const destinations = new Set<string>();
  const clash = (index: number) =>
    invalid(`changes[${index}] touches an entry another change already touches`);
  for (const [index, change] of changes.entries()) {
    if (change.action !== "add") {
      const key = agentsMdEntryKey(change.action === "replace" ? change.replaces! : change.text);
      const slot = change.occurrence ?? "*";
      const claimed = sources.get(key);
      if (
        destinations.has(key) ||
        (claimed && (slot === "*" || claimed.has("*") || claimed.has(slot)))
      )
        throw clash(index);
      if (claimed) claimed.add(slot);
      else sources.set(key, new Set([slot]));
    }
    if (change.action !== "remove") {
      const key = agentsMdEntryKey(change.text);
      if (destinations.has(key) || sources.has(key)) throw clash(index);
      destinations.add(key);
    }
  }
  return changes;
}

interface Line {
  text: string;
  eol: string;
}

function splitLines(content: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf("\n", start);
    if (newline === -1) {
      lines.push({ text: content.slice(start), eol: "" });
      break;
    }
    const crlf = newline > start && content[newline - 1] === "\r";
    lines.push({
      text: content.slice(start, crlf ? newline - 1 : newline),
      eol: crlf ? "\r\n" : "\n",
    });
    start = newline + 1;
  }
  return lines;
}

const join = (lines: Line[]) => lines.map((line) => line.text + line.eol).join("");

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;

/** Tracks fenced code blocks so `#` lines inside them are not headings. */
function fenceTracker() {
  let open: string | null = null;
  return (text: string): boolean => {
    const fence = FENCE.exec(text)?.[1];
    if (open) {
      if (
        fence &&
        fence[0] === open[0] &&
        fence.length >= open.length &&
        !/\S/.test(text.trim().slice(fence.length))
      )
        open = null;
      return true;
    }
    if (fence) {
      open = fence;
      return true;
    }
    return false;
  };
}

function heading(text: string): { level: number; title: string } | null {
  const match = HEADING.exec(text);
  if (!match) return null;
  const title = (match[2] ?? "")
    .replace(/[ \t]+#+$/, "")
    .replace(/^#+$/, "")
    .trim();
  return { level: match[1]!.length, title };
}

interface ParsedDocument {
  lines: Line[];
  eol: string;
  /** Index of the `## Orkestrator` heading line, or -1. */
  headingIndex: number;
  /** First line after the section (the next level 1-2 heading), or `lines.length`. */
  endIndex: number;
}

function parseDocument(content: string): ParsedDocument {
  const lines = splitLines(content);
  const eol = lines.find((line) => line.eol)?.eol ?? "\n";
  const inFence = fenceTracker();
  let headingIndex = -1;
  let endIndex = lines.length;
  const plainParagraph = (text: string) =>
    Boolean(text.trim()) &&
    !/^(?: {4}|\t| {0,3}(?:[-*+](?:[ \t]|$)|\d+[.)][ \t]|>|#|`{3}|~{3}|<))/.test(text);
  let paragraphStart = -1;
  for (const [index, line] of lines.entries()) {
    // A BOM belongs to the file bytes, but is not part of the first heading.
    const text = index === 0 ? line.text.replace(/^\uFEFF/, "") : line.text;
    if (inFence(text)) {
      paragraphStart = -1;
      continue;
    }
    const setext = paragraphStart !== -1 && /^ {0,3}(?:=+|-+)[ \t]*$/.test(text);
    const found = setext
      ? {
          level: text.trim().startsWith("=") ? 1 : 2,
          title: lines
            .slice(paragraphStart, index)
            .map((item) => item.text.trim())
            .join(" "),
        }
      : heading(text);
    const start = setext ? paragraphStart : index;
    if (found) paragraphStart = -1;
    else if (plainParagraph(text)) {
      if (paragraphStart === -1) paragraphStart = index;
    } else paragraphStart = -1;
    if (!found || found.level > 2) continue;
    const ours = found.level === 2 && found.title.toLowerCase() === "orkestrator";
    if (ours && setext)
      throw new AgentsMdSectionError(
        "ambiguous-section",
        "Use an ATX ## Orkestrator heading before editing this section.",
      );
    if (ours && headingIndex !== -1)
      throw new AgentsMdSectionError(
        "ambiguous-section",
        "AGENTS.md has more than one ## Orkestrator section; merge them by hand first.",
      );
    if (headingIndex !== -1 && endIndex === lines.length) endIndex = start;
    if (ours) {
      headingIndex = start;
      endIndex = lines.length;
    }
  }
  return { lines, eol, headingIndex, endIndex };
}

type Block =
  | { kind: "text"; lines: Line[] }
  | { kind: "entry"; lines: Line[]; marker: string; key: string; text: string };

const ENTRY = /^([-*+])[ \t]+(.*)$/;
const CONTINUATION_BREAK = /^(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#|>|`{3}|~{3})/;

/** Split a section body into entries (top-level bullets) and everything else. */
function parseBody(lines: Line[]): Block[] {
  const blocks: Block[] = [];
  const inFence = fenceTracker();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fenced = inFence(line.text);
    const entry = fenced ? null : ENTRY.exec(line.text);
    if (!entry) {
      const last = blocks.at(-1);
      if (last?.kind === "text") last.lines.push(line);
      else blocks.push({ kind: "text", lines: [line] });
      index += 1;
      continue;
    }
    const entryLines = [line];
    const parts = [entry[2]!];
    index += 1;
    while (index < lines.length) {
      const next = lines[index]!.text;
      if (!next.trim()) break;
      if (!/^[ \t]/.test(next) && CONTINUATION_BREAK.test(next)) break;
      entryLines.push(lines[index]!);
      parts.push(next.trim());
      index += 1;
    }
    const text = parts
      .join(" ")
      .replace(/[ \t]+/g, " ")
      .trim();
    blocks.push({
      kind: "entry",
      lines: entryLines,
      marker: entry[1]!,
      key: agentsMdEntryKey(text),
      text,
    });
  }
  return blocks;
}

export interface AgentsMdSection {
  /** Whether the file has a `## Orkestrator` section. */
  exists: boolean;
  /** The section as it appears in the file (heading and body), or null. */
  text: string | null;
  /** The section's entries, in order. */
  entries: string[];
}

type EntryBlock = Extract<Block, { kind: "entry" }>;

/** The section's entries grouped by comparison key, each group in section order. */
function entriesByKey(entries: readonly EntryBlock[]): Map<string, EntryBlock[]> {
  const byKey = new Map<string, EntryBlock[]>();
  for (const entry of entries) {
    const matches = byKey.get(entry.key);
    if (matches) matches.push(entry);
    else byKey.set(entry.key, [entry]);
  }
  return byKey;
}

/** Fingerprint of the matching entries an occurrence counts, exactly as written. */
function matchesDigest(matches: readonly EntryBlock[]): string {
  return fnv1a64(JSON.stringify(matches.map((entry) => entry.lines.map((line) => line.text))));
}

/**
 * Bind every numbered change to the matching entries of `content` (a whole
 * AGENTS.md or just its section; null: none), by setting its `matchDigest`.
 * Called with the section the user previewed, so the approved occurrence
 * means the copy the user saw: if those entries differ when the change is
 * reapplied, {@link mergeOrkestratorSection} reports a conflict.
 */
export function bindAgentsMdOccurrences(
  content: string | null,
  changes: readonly AgentsMdChange[],
): AgentsMdChange[] {
  const byKey = entriesByKey(sectionEntryBlocks(content));
  return changes.map((change) => {
    if (change.action === "add" || change.occurrence === undefined) return { ...change };
    const source = change.action === "remove" ? change.text : change.replaces!;
    return {
      ...change,
      matchDigest: matchesDigest(byKey.get(agentsMdEntryKey(source)) ?? []),
    };
  });
}

function sectionEntryBlocks(content: string | null): EntryBlock[] {
  if (content === null) return [];
  const document = parseDocument(content);
  if (document.headingIndex === -1) return [];
  return parseBody(document.lines.slice(document.headingIndex + 1, document.endIndex)).filter(
    (block): block is EntryBlock => block.kind === "entry",
  );
}

/** Read the section from a file's content (null: the file does not exist). */
export function readOrkestratorSection(content: string | null): AgentsMdSection {
  if (content === null) return { exists: false, text: null, entries: [] };
  const document = parseDocument(content);
  if (document.headingIndex === -1) return { exists: false, text: null, entries: [] };
  const sectionLines = document.lines.slice(document.headingIndex, document.endIndex);
  const body = parseBody(sectionLines.slice(1));
  return {
    exists: true,
    text: join(sectionLines),
    entries: body.flatMap((block) => (block.kind === "entry" ? [block.text] : [])),
  };
}

export type AgentsMdChangeResult = "applied" | "already" | "conflict";

export interface AgentsMdChangeOutcome {
  change: AgentsMdChange;
  result: AgentsMdChangeResult;
  detail?: string;
}

export interface AgentsMdMergeResult {
  /** The whole new file; the original content when nothing changed or on conflict. */
  content: string;
  changed: boolean;
  /** The section did not exist and was added at the end of the file. */
  createdSection: boolean;
  createdFile: boolean;
  outcomes: AgentsMdChangeOutcome[];
  conflicts: AgentsMdChangeOutcome[];
  /** The section before and after, for review (`null`: there was none). */
  sectionBefore: string | null;
  sectionAfter: string | null;
  entriesAfter: string[];
}

/**
 * Apply `changes` to `content` (null: no AGENTS.md yet). Only the
 * `## Orkestrator` section changes; the rest of the file is copied byte for
 * byte. On any conflict nothing is applied and `conflicts` says why.
 */
export function mergeOrkestratorSection(
  content: string | null,
  changes: readonly AgentsMdChange[],
  options: {
    /**
     * Refuse a numbered change with no `matchDigest`: set where an approved
     * proposal is reapplied, so an occurrence never edits a copy that was not
     * the one previewed.
     */
    requireBoundOccurrences?: boolean;
  } = {},
): AgentsMdMergeResult {
  const original = content ?? "";
  if (original.length > MAX_AGENTS_MD_BYTES)
    throw new AgentsMdSectionError("too-large", "AGENTS.md is larger than 1 MiB.");
  const document = parseDocument(original);
  const { lines, eol } = document;
  const exists = document.headingIndex !== -1;
  const sectionLines = exists ? lines.slice(document.headingIndex, document.endIndex) : [];
  const blocks = exists ? parseBody(sectionLines.slice(1)) : [];
  const entries = blocks.filter((block): block is EntryBlock => block.kind === "entry");
  // Every occurrence is counted against the section as it was, before any
  // edit, so several changes to one entry's copies do not shift each other.
  const byKey = entriesByKey(entries);
  // Keep block identity through the write. A normalized key can name several
  // bullets, including ones with different spelling or continuation lines.
  const edits = new Map<Block, AgentsMdChange>();
  const outcomes: AgentsMdChangeOutcome[] = changes.map((change) => {
    const key = agentsMdEntryKey(change.text);
    if (change.action === "add")
      return byKey.has(key)
        ? { change, result: "already", detail: "Already in the section." }
        : { change, result: "applied" };

    const originalText = change.action === "remove" ? change.text : change.replaces!;
    const matches = byKey.get(agentsMdEntryKey(originalText)) ?? [];
    const { occurrence } = change;
    if (occurrence === undefined && matches.length > 1)
      return {
        change,
        result: "conflict",
        detail: `“${originalText}” matches ${matches.length} entries. Specify occurrence (1 to ${matches.length}) in section order.`,
      };
    const target = matches[(occurrence ?? 1) - 1];
    // Reapplying occurrence 1 after upstream deduplication must never delete
    // the sole survivor.
    if (occurrence !== undefined && (!target || matches.length < 2))
      return {
        change,
        result: "conflict",
        detail: `Cannot target duplicate occurrence ${occurrence} of “${originalText}” with ${matches.length} matching entries. Check the current section.`,
      };
    if (occurrence !== undefined) {
      if (change.matchDigest !== undefined && change.matchDigest !== matchesDigest(matches))
        return {
          change,
          result: "conflict",
          detail: `The entries matching “${originalText}” changed since occurrence ${occurrence} was reviewed, so it may now name a different copy. Review the proposal again.`,
        };
      if (change.matchDigest === undefined && options.requireBoundOccurrences)
        return {
          change,
          result: "conflict",
          detail: `Occurrence ${occurrence} of “${originalText}” was not approved against a reviewed section. Review the proposal again.`,
        };
    }
    if (target) {
      edits.set(target, change);
      return { change, result: "applied" };
    }
    if (change.action === "remove")
      return { change, result: "already", detail: "Already absent from the section." };
    return byKey.has(key)
      ? { change, result: "already", detail: "The replacement is already in the section." }
      : {
          change,
          result: "conflict",
          detail: `The entry to replace is no longer in the section: “${change.replaces}”.`,
        };
  });
  const conflicts = outcomes.filter((outcome) => outcome.result === "conflict");
  const applied = outcomes.filter((outcome) => outcome.result === "applied");
  const sectionBefore = exists ? join(sectionLines) : null;
  const unchanged = (): AgentsMdMergeResult => ({
    content: original,
    changed: false,
    createdSection: false,
    createdFile: false,
    outcomes,
    conflicts,
    sectionBefore,
    sectionAfter: sectionBefore,
    entriesAfter: entries.map((block) => block.text),
  });
  if (conflicts.length > 0 || applied.length === 0) return unchanged();

  const added = applied
    .filter((outcome) => outcome.change.action === "add")
    .map((outcome) => outcome.change.text);

  const bullet = (marker: string, text: string): Line => ({ text: `${marker} ${text}`, eol });
  const marker = entries[0]?.marker ?? "-";
  let entryCount = 0;
  const bodyOut: Line[] = [];
  let afterLastEntry = -1;
  for (const block of blocks) {
    if (block.kind === "text") {
      for (const line of block.lines)
        bodyOut.push(
          PREVIOUS_NOTES.has(line.text.trim()) ? { ...line, text: ORKESTRATOR_SECTION_NOTE } : line,
        );
      continue;
    }
    const edit = edits.get(block);
    if (edit?.action === "remove") continue;
    if (edit?.action === "replace") {
      // If the destination already exists, keep it in its original position.
      if (byKey.has(agentsMdEntryKey(edit.text))) continue;
      bodyOut.push(bullet(block.marker, edit.text));
    } else bodyOut.push(...block.lines);
    entryCount += 1;
    afterLastEntry = bodyOut.length;
  }
  const additions = added.map((text) => bullet(marker, text));
  if (entryCount + additions.length > MAX_ORKESTRATOR_SECTION_ENTRIES)
    throw new AgentsMdSectionError(
      "too-large",
      `The section would hold more than ${MAX_ORKESTRATOR_SECTION_ENTRIES} entries.`,
    );

  let headingLine: Line;
  let body: Line[];
  if (exists) {
    headingLine = { ...sectionLines[0]! };
    body = bodyOut;
    if (additions.length > 0) {
      if (afterLastEntry === -1) {
        // No entries yet: after the body's content, before its trailing blank lines.
        let insertAt = body.length;
        while (insertAt > 0 && !body[insertAt - 1]!.text.trim()) insertAt -= 1;
        // A blank line between the heading or preamble and the new list.
        body = [
          ...body.slice(0, insertAt),
          { text: "", eol },
          ...additions,
          ...body.slice(insertAt),
        ];
      } else {
        body = [...body.slice(0, afterLastEntry), ...additions, ...body.slice(afterLastEntry)];
      }
    }
  } else {
    headingLine = { text: ORKESTRATOR_SECTION_HEADING, eol };
    body = [
      { text: "", eol },
      { text: ORKESTRATOR_SECTION_NOTE, eol },
      { text: "", eol },
      ...additions,
    ];
  }
  // Every line ends with a newline: the original's last line may not have, and
  // an entry now follows it (a file ending without one gains it).
  const section = [headingLine, ...body].map((line) => (line.eol ? line : { ...line, eol }));
  if (exists && document.endIndex < lines.length) {
    // Keep the blank line before the next heading the original had, if any.
    const hadGap = !sectionLines.at(-1)!.text.trim();
    if (hadGap && section.at(-1)!.text.trim()) section.push({ text: "", eol });
  }

  let before: string;
  let after: string;
  if (exists) {
    before = join(lines.slice(0, document.headingIndex));
    after = join(lines.slice(document.endIndex));
  } else {
    before = original;
    if (before && !before.endsWith("\n")) before += eol;
    if (before.trim() && !before.endsWith(`${eol}${eol}`) && !before.endsWith("\n\n"))
      before += eol;
    after = "";
  }
  const sectionAfter = join(section);
  const next = before + sectionAfter + after;
  // Defence in depth: the bytes outside the section are the original's.
  const prefix = exists ? join(lines.slice(0, document.headingIndex)) : original;
  if (!next.startsWith(prefix) || !next.endsWith(after))
    throw new AgentsMdSectionError(
      "conflict",
      "The change would alter AGENTS.md outside the section.",
    );
  if (next.length > MAX_AGENTS_MD_BYTES)
    throw new AgentsMdSectionError("too-large", "AGENTS.md would be larger than 1 MiB.");
  return {
    content: next,
    changed: next !== original || content === null,
    createdSection: !exists,
    createdFile: content === null,
    outcomes,
    conflicts,
    sectionBefore,
    sectionAfter,
    entriesAfter: parseBody(section.slice(1)).flatMap((block) =>
      block.kind === "entry" ? [block.text] : [],
    ),
  };
}

export type AgentsMdDiffLine = { type: "same" | "add" | "remove"; text: string };

const MAX_DIFF_CELLS = 400_000;

/** A line diff for review. Falls back to remove-all/add-all beyond a size bound. */
export function diffAgentsMdLines(before: string, after: string): AgentsMdDiffLine[] {
  const a = splitLines(before).map((line) => line.text);
  const b = splitLines(after).map((line) => line.text);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const head = a.slice(0, start).map((text) => ({ type: "same" as const, text }));
  const tail = a.slice(endA).map((text) => ({ type: "same" as const, text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  let middle: AgentsMdDiffLine[];
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    middle = [
      ...midA.map((text) => ({ type: "remove" as const, text })),
      ...midB.map((text) => ({ type: "add" as const, text })),
    ];
  } else {
    // Longest common subsequence, walked from the start.
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i -= 1)
      for (let j = midB.length - 1; j >= 0; j -= 1)
        table[i * cols + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * cols + j + 1]! + 1
            : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
    middle = [];
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        middle.push({ type: "same", text: midA[i]! });
        i += 1;
        j += 1;
      } else if (
        j < midB.length &&
        (i === midA.length || table[i * cols + j + 1]! >= table[(i + 1) * cols + j]!)
      ) {
        middle.push({ type: "add", text: midB[j]! });
        j += 1;
      } else {
        middle.push({ type: "remove", text: midA[i]! });
        i += 1;
      }
    }
  }
  return [...head, ...middle, ...tail];
}

/** One line per change, for the pull request body, the commit and the user. */
export function describeAgentsMdChange(change: AgentsMdChange): string {
  if (change.action === "add") return `Add: ${change.text}`;
  const target = change.occurrence === undefined ? "" : ` occurrence ${change.occurrence}`;
  if (change.action === "remove") return `Remove${target}: ${change.text}`;
  return `Replace${target}: “${change.replaces}” → “${change.text}”`;
}

/**
 * What a main coordinator is told every turn about saving decisions. Kept
 * short because it is injected on every turn.
 */
export const COORDINATOR_AGENTS_MD_RULE =
  "Decisions: when the user settles a durable decision, rule or preference for future workers or conversations, repeatedly steers the same regular behaviour (corrections or instructions), or states an explicit standing preference beyond this task, ask once, briefly at a natural pause, outside urgent work, whether to save it to the ## Orkestrator section of AGENTS.md. Name the pattern noticed and quote exact entries (one plain line each, within tool limits); at most one such question per turn; batch several decisions into one question and one propose_agents_md_update call. Call only after the user agrees, using any wording they changed. You write nothing: once the user approves, Orkestrator opens and usually merges the PR. Skip one-off task details; do not re-suggest entries already in the section, unanswered or declined in this conversation unless the user raises them.";
