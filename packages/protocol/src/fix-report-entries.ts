/**
 * The entries of a Fix report that keep it from being complete: failed
 * commands and limitations.
 *
 * Three uses share them. A report that says `complete: true` beside one is
 * refused with a message that names it and the honest ways on
 * ({@link FixReportBlockedError}). The result slot remembers the entries of
 * every refused report ({@link collectRefusedEntries}). And an entry missing
 * from the accepted report without an explanation is kept in that report's
 * `notes` ({@link keepDroppedEntries}), where every reader of the report, old
 * ones included, already looks. Keeping an entry never refuses a report.
 *
 * Texts are redacted and bounded before they are stored or shown. What tells
 * two entries apart is {@link RefusedReportEntry.id}, never the shown text.
 */
import { sha256Hex } from "./graphs/sha256.js";
import { redactSecrets, redactShellSecrets } from "./secret-redaction.js";
import type { WorkflowResultValidationIssue } from "./workflow-results.js";

/** One blocking entry of a refused report, redacted and bounded. */
export interface RefusedReportEntry {
  /** `overflow` stands for entries past {@link FIX_REPORT_ENTRY_LIMITS}`.remembered`. */
  kind: "command" | "limitation" | "overflow";
  /**
   * Digest of the whole entry as submitted: a command line without the space
   * around it, as the completion rule compares it; a limitation without regard
   * to case, spacing and closing punctuation.
   */
  id: string;
  /** The command line or the limitation, with whitespace collapsed. Display only. */
  text: string;
  /** What the report said about a failed command. */
  summary?: string;
}

/** What the contract of a Fix report allows beyond the shared rules. */
export interface FixReportPolicy {
  /** Whether a failed command may carry `excusedFailures` (not in a pipeline). */
  allowExcuses?: boolean;
}

export const FIX_REPORT_ENTRY_LIMITS = Object.freeze({
  /** Entries one refusal names; the rest are counted. */
  named: 8,
  /** Characters of an entry a refusal quotes. */
  previewLength: 160,
  /** Characters of one refusal issue (the result service cuts at 512). */
  issueLength: 500,
  /** Characters of the whole refusal as one error message. */
  messageLength: 2_400,
  /** Entries remembered for one result slot; past it, only that there were more. */
  remembered: 256,
  /** Entries remembered, and kept in the notes, at length. Later ones are remembered in short. */
  detailed: 24,
  textLength: 2_000,
  summaryLength: 200,
  /** Notes the kept entries take up; more entries than this share notes. */
  keptNotes: 6,
  /** Below the pipeline's own limit for a stored note, so none is cut there. */
  keptNoteLength: 590,
});

/** Starts every note Orkestrator adds for an entry the agent left out. */
export const KEPT_ENTRY_NOTE_PREFIX = "Kept by Orkestrator from a refused report: ";
/** Between entries that share a note. An entry's own whitespace is collapsed, so it holds none. */
const KEPT_ENTRY_SEPARATOR = "\n";

/** Most notes a stored Fix result may hold, and their length (`multi-review.ts`). */
const MAX_REPORT_NOTES = 512;
const MAX_REPORT_NOTE_LENGTH = 100_000;
/** Input bound of the redaction and matching passes. */
const MAX_SCANNED_CHARS = 16_384;
/** Why a failed command may be no fault of the change (`excusedFailures`). */
export const EXCUSE_REASONS = ["pre-existing", "flaky", "unrelated", "environmental"] as const;

interface ReportCommand {
  command: string;
  result: "passed" | "failed";
  summary?: unknown;
  excusedFailures?: unknown;
}

interface Blocker {
  entry: RefusedReportEntry;
  path: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cut(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clean(value: string, limit: number = MAX_SCANNED_CHARS): string {
  return cut(redactSecrets(redactShellSecrets(collapse(value.slice(0, MAX_SCANNED_CHARS)))), limit);
}

/** Limitations are prose: case and closing punctuation do not make another remark. */
function prose(value: string): string {
  const folded = collapse(value).toLocaleLowerCase("en-US");
  // Nothing but punctuation stays as it is: an empty text would match everything.
  return folded.replace(/[\s.…!]+$/, "") || folded;
}

function digest(value: string): string {
  return sha256Hex(value).slice(0, 32);
}

const commandId = (command: string): string => digest(command.trim());
const limitationId = (limitation: string): string => digest(prose(limitation));

function reportCommands(
  report: Record<string, unknown>,
): { entry: ReportCommand; index: number }[] {
  if (!Array.isArray(report.commandsRun)) return [];
  return report.commandsRun.flatMap((entry: unknown, index) =>
    record(entry) &&
    typeof entry.command === "string" &&
    entry.command.trim().length > 0 &&
    (entry.result === "passed" || entry.result === "failed")
      ? [{ entry: entry as unknown as ReportCommand, index }]
      : [],
  );
}

function texts(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

/** Whether `excusedFailures` names at least one failure, each with a reason and evidence. */
export function isExcusedValidationFailures(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 128 &&
    value.every(
      (entry) =>
        record(entry) &&
        Object.keys(entry).length === 3 &&
        typeof entry.failure === "string" &&
        entry.failure.length <= 16_384 &&
        entry.failure.trim().length > 0 &&
        EXCUSE_REASONS.some((reason) => reason === entry.reason) &&
        typeof entry.evidence === "string" &&
        entry.evidence.length <= 16_384 &&
        entry.evidence.trim().length > 0,
    )
  );
}

/** A failure with an excuse its contract accepts. Any other excuse leaves it a failure. */
function excused(entry: ReportCommand, { allowExcuses = false }: FixReportPolicy): boolean {
  return allowExcuses && isExcusedValidationFailures(entry.excusedFailures);
}

/**
 * What blocks a report: each command whose last result is an unexcused
 * failure, then each limitation. Reads any value, since a refused report may
 * be malformed elsewhere.
 */
function blockers(report: unknown, policy: FixReportPolicy): Blocker[] {
  if (!record(report)) return [];
  const last = new Map<string, { entry: ReportCommand; index: number }>();
  for (const command of reportCommands(report)) last.set(command.entry.command.trim(), command);
  const found: Blocker[] = [];
  for (const { entry, index } of last.values()) {
    if (entry.result !== "failed" || excused(entry, policy)) continue;
    const summary =
      typeof entry.summary === "string"
        ? clean(entry.summary, FIX_REPORT_ENTRY_LIMITS.summaryLength)
        : "";
    found.push({
      path: `$.commandsRun[${index}]`,
      entry: {
        kind: "command",
        id: commandId(entry.command),
        text: clean(entry.command, FIX_REPORT_ENTRY_LIMITS.textLength),
        ...(summary ? { summary } : {}),
      },
    });
  }
  if (Array.isArray(report.limitations)) {
    report.limitations.forEach((limitation: unknown, index) => {
      if (typeof limitation !== "string" || limitation.trim() === "") return;
      found.push({
        path: `$.limitations[${index}]`,
        entry: {
          kind: "limitation",
          id: limitationId(limitation),
          text: clean(limitation, FIX_REPORT_ENTRY_LIMITS.textLength),
        },
      });
    });
  }
  return found;
}

export function hasFixReportBlockers(report: unknown, policy: FixReportPolicy = {}): boolean {
  return blockers(report, policy).length > 0;
}

/** A result validation issue, with the one code every result contract knows. */
export interface FixReportRefusalIssue extends WorkflowResultValidationIssue {
  code: "invalid_value";
}

function preview(entry: RefusedReportEntry): string {
  return cut(entry.text, FIX_REPORT_ENTRY_LIMITS.previewLength);
}

const HONEST_WAYS =
  "Do not remove an entry to get the report accepted. Run a failed check again and report its new result, or set `complete` to false and keep the entry. Only a remark that blocks nothing belongs in `notes`.";

/** A report that says it is complete while it lists what is not. */
export class FixReportBlockedError extends Error {
  readonly issues: FixReportRefusalIssue[];

  constructor(report: unknown, policy: FixReportPolicy = {}) {
    const limits = FIX_REPORT_ENTRY_LIMITS;
    const found = blockers(report, policy);
    const named = found.slice(0, limits.named);
    const more = found.length - named.length;
    const list = named.map(({ entry }) =>
      entry.kind === "command"
        ? `failed command \`${preview(entry)}\``
        : `limitation "${preview(entry)}"`,
    );
    if (more > 0) list.push(`${more} more`);
    super(
      cut(
        `Fix result cannot be complete while validation failures or limitations remain. ${HONEST_WAYS} Blocking: ${list.join("; ")}.`,
        limits.messageLength,
      ),
    );
    this.name = "FixReportBlockedError";
    const issue = (path: string, message: string): FixReportRefusalIssue => ({
      path,
      code: "invalid_value",
      message: cut(message, limits.issueLength),
    });
    this.issues = [
      issue(
        "$.complete",
        `Fix result cannot be complete while validation failures or limitations remain. ${HONEST_WAYS}`,
      ),
      ...named.map(({ entry, path }) =>
        entry.kind === "command"
          ? issue(
              path,
              `This command's last result is failed: \`${preview(entry)}\`. Run it again and report the new result, or set \`complete\` to false.${policy.allowExcuses ? " A failure this change did not cause can carry its evidence in `excusedFailures`." : ""} If another command replaced it, say so in \`notes\`: quote this command in backticks and name what replaced it.`,
            )
          : issue(
              path,
              `This limitation blocks completion: "${preview(entry)}". If it leaves work undone or untested, set \`complete\` to false. If it is a remark that takes nothing away from the finished work, move it to \`notes\` word for word. If you resolved it, quote it in \`notes\` and say how.`,
            ),
      ),
      ...(more > 0
        ? [issue("$", `${more} more failed commands or limitations block it too.`)]
        : []),
    ];
  }
}

/** The issues of a thrown refusal, or one issue at the root for any other error. */
export function parserErrorIssues(error: unknown): WorkflowResultValidationIssue[] {
  if (error instanceof FixReportBlockedError) return error.issues;
  const message = error instanceof Error ? error.message : String(error);
  return [{ path: "$", code: "invalid_value", message: message.slice(0, 512) }];
}

const OVERFLOW_ENTRY: RefusedReportEntry = Object.freeze({
  kind: "overflow",
  id: "overflow",
  text: "",
});

function short(entry: RefusedReportEntry): RefusedReportEntry {
  return { kind: entry.kind, id: entry.id, text: preview(entry) };
}

/**
 * Adds entries not remembered yet. The oldest are the likeliest dropped and
 * keep their detail; later ones are shortened, and past the bound one entry
 * records that there were more.
 */
export function mergeRefusedEntries(
  remembered: readonly RefusedReportEntry[],
  added: readonly RefusedReportEntry[],
): RefusedReportEntry[] {
  const limits = FIX_REPORT_ENTRY_LIMITS;
  const merged = new Map<string, RefusedReportEntry>();
  let overflow = false;
  for (const entry of [...remembered, ...added]) {
    const key = `${entry.kind}\0${entry.id}`;
    if (entry.kind === "overflow") overflow = true;
    else if (merged.has(key) || merged.size < limits.remembered) merged.set(key, entry);
    else overflow = true;
  }
  return [
    ...[...merged.values()].map((entry, index) => (index < limits.detailed ? entry : short(entry))),
    ...(overflow ? [OVERFLOW_ENTRY] : []),
  ];
}

/**
 * What to remember once `report` was refused: the entries known so far, less
 * any command it reports as run again and passed, or as excused the way its
 * contract accepts, plus its own.
 */
export function collectRefusedEntries(
  remembered: readonly RefusedReportEntry[],
  report: unknown,
  policy: FixReportPolicy = {},
): RefusedReportEntry[] {
  const settled = new Set<string>();
  if (record(report)) {
    for (const { entry } of reportCommands(report)) {
      const id = commandId(entry.command);
      if (entry.result === "passed" || excused(entry, policy)) settled.add(id);
      else settled.delete(id);
    }
  }
  return mergeRefusedEntries(
    remembered.filter((entry) => entry.kind !== "command" || !settled.has(entry.id)),
    blockers(report, policy).map(({ entry }) => entry),
  );
}

const QUOTES = [
  ["`", "`"],
  ['"', '"'],
  ["“", "”"],
  ["'", "'"],
] as const;

/** The texts an agent may quote an entry by: in full, and as a refusal shortened it. */
function quotable(entry: RefusedReportEntry): string[] {
  const limits = FIX_REPORT_ENTRY_LIMITS;
  const shown = preview(entry);
  const shortened = shown.length === limits.previewLength && shown.endsWith("…");
  const full = entry.text.length < limits.textLength && !(shortened && entry.text === shown);
  return [...(full ? [entry.text] : []), ...(shortened ? [shown] : [])];
}

/** Whether a remark says anything beside what it quotes. */
function saysMore(rest: string): boolean {
  const own = rest.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, " ");
  return (own.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 2;
}

/** Whether a remark quotes one of `forms` between quotation marks and says something about it. */
function explains(remark: string, text: string, ...otherForms: string[]): boolean {
  const forms = [text, ...otherForms];
  if (text.endsWith("…")) forms.push(`${text.slice(0, -1)}...`);
  return forms.some(
    (form) =>
      form !== "" &&
      QUOTES.some(([open, close]) => {
        const quoted = `${open}${form}${close}`;
        return remark.includes(quoted) && saysMore(remark.split(quoted).join(" "));
      }),
  );
}

/** Whether a note opens with the whole limitation and goes on after a break in the sentence. */
function opensWith(note: string, limitation: string): boolean {
  if (limitation.split(" ").length < 3 || !note.startsWith(limitation)) return false;
  return /^(?:[.,;:!?](?:\s|$)|\s*[—–(])/.test(note.slice(limitation.length));
}

/**
 * Whether the report still accounts for an entry. A command does while it is
 * listed with any result; a limitation while it stands in `limitations` or
 * `notes` as a remark of its own, or opens a note. Either does when a note or
 * limitation quotes it and says something about it. A text that could mean
 * another entry as well explains neither.
 */
function accountedFor(
  report: Record<string, unknown>,
  remembered: readonly RefusedReportEntry[],
): (entry: RefusedReportEntry) => boolean {
  const notes = texts(report.notes);
  const limitations = texts(report.limitations);
  const commands = reportCommands(report).map(({ entry }) => entry.command);
  const listed = new Set(commands.map(commandId));
  const stated = new Set([...notes, ...limitations].map(limitationId));
  // Cleaned once: the report may hold hundreds of texts.
  const remarks = [...notes, ...limitations].map((text) => clean(text));
  const folded = remarks.map((text) => text.toLocaleLowerCase("en-US"));
  const meanings = new Map<string, Set<string>>();
  const means = (entry: RefusedReportEntry): void => {
    for (const text of quotable(entry)) {
      const ids = meanings.get(text) ?? new Set<string>();
      meanings.set(text, ids.add(entry.id));
    }
  };
  remembered.forEach(means);
  for (const command of new Set(commands)) {
    means({
      kind: "command",
      id: commandId(command),
      text: clean(command, FIX_REPORT_ENTRY_LIMITS.textLength),
    });
  }
  return (entry) => {
    if (entry.kind === "overflow") return false;
    const clear = quotable(entry).filter((text) => meanings.get(text)!.size === 1);
    if (entry.kind === "command") {
      return (
        listed.has(entry.id) ||
        clear.some((text) => remarks.some((remark) => explains(remark, text)))
      );
    }
    return (
      stated.has(entry.id) ||
      clear.some((text) => {
        const wanted = text.toLocaleLowerCase("en-US");
        return folded.some(
          (remark, index) =>
            explains(remark, wanted, wanted.replace(/[\s.!]+$/, "")) ||
            (index < notes.length && opensWith(remark, prose(text))),
        );
      })
    );
  };
}

/** Remembered entries the report neither lists nor explains. */
export function droppedEntries(
  report: unknown,
  remembered: readonly RefusedReportEntry[],
): RefusedReportEntry[] {
  if (!record(report) || remembered.length === 0) return [];
  const accounted = accountedFor(report, remembered);
  return remembered.filter((entry) => !accounted(entry));
}

function describe(entry: RefusedReportEntry, limit: number): string {
  if (entry.kind === "limitation") return cut(`limitation: ${entry.text}`, limit);
  const summary = entry.summary ? ` (${entry.summary})` : "";
  const frame = "failed check ``".length;
  // A long command gives way before the sentence that says what failed.
  const room = Math.max(40, limit - frame - summary.length);
  return cut(`failed check \`${cut(entry.text, room)}\`${summary}`, limit);
}

/** The line for entries that are counted and not named; {@link UNNAMED_ENTRIES} reads it. */
function unnamed(count: number, atLeast: boolean): string {
  return `${atLeast ? "at least " : ""}${count} more failed check${count === 1 ? "" : "s"} or limitation${count === 1 ? "" : "s"}`;
}
const UNNAMED_ENTRIES = /^(?:at least )?(\d+) more failed checks? or limitations?$/;

function keptNotes(dropped: readonly RefusedReportEntry[]): string[] {
  const limits = FIX_REPORT_ENTRY_LIMITS;
  const entries = dropped.filter((entry) => entry.kind !== "overflow");
  const overflow = entries.length < dropped.length;
  const named = entries.slice(0, limits.detailed);
  const more = entries.length - named.length + (overflow ? 1 : 0);
  const lines = named.length + (more > 0 ? 1 : 0);
  const perNote = Math.ceil(lines / limits.keptNotes);
  const budget = Math.floor((limits.keptNoteLength - KEPT_ENTRY_NOTE_PREFIX.length) / perNote) - 1;
  const described = named.map((entry) => describe(entry, budget));
  if (more > 0) described.push(unnamed(more, overflow));
  const notes: string[] = [];
  for (let index = 0; index < described.length; index += perNote) {
    const group = described.slice(index, index + perNote);
    notes.push(`${KEPT_ENTRY_NOTE_PREFIX}${group.join(KEPT_ENTRY_SEPARATOR)}`);
  }
  return notes;
}

/** The agent's notes in the slots left over; the last one takes those that do not fit. */
function notesWithin(notes: readonly string[], slots: number): string[] {
  if (notes.length <= slots) return [...notes];
  return [
    ...notes.slice(0, slots - 1),
    cut(notes.slice(slots - 1).join("\n"), MAX_REPORT_NOTE_LENGTH),
  ];
}

const SHORTENED = "… [shortened by Orkestrator]";
/** Texts longer than the first give way for a kept entry, never below the second. */
const SHORTENABLE_LENGTH = 400;
const SHORTENED_LENGTH = 200;

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Shortens the longest texts of `report`, a private copy, until it fits.
 * `kept` notes at the front stay whole. False when it cannot fit: what fills
 * the report is then not prose but file names and command lines.
 */
function shortenToFit(report: Record<string, unknown>, kept: number, maxBytes: number): boolean {
  const holders: Array<[Record<string, unknown> | unknown[], string | number]> = [
    [report, "summary"],
  ];
  for (const key of ["notes", "limitations"]) {
    const list = report[key];
    if (!Array.isArray(list)) continue;
    list.forEach((_text, index) => {
      if (key !== "notes" || index >= kept) holders.push([list, index]);
    });
  }
  for (const { entry } of reportCommands(report)) {
    const command = entry as unknown as Record<string, unknown>;
    holders.push([command, "summary"]);
    if (!Array.isArray(command.excusedFailures)) continue;
    for (const failure of command.excusedFailures) {
      if (record(failure)) holders.push([failure, "failure"], [failure, "evidence"]);
    }
  }
  const textOf = ([holder, key]: (typeof holders)[number]): string => {
    const text = (holder as Record<string | number, unknown>)[key];
    return typeof text === "string" ? text : "";
  };
  for (;;) {
    const excess = jsonBytes(report) - maxBytes;
    if (excess <= 0) return true;
    const longest = holders.reduce((left, right) =>
      textOf(right).length > textOf(left).length ? right : left,
    );
    const text = textOf(longest);
    if (text.length <= SHORTENABLE_LENGTH) return false;
    const length = Math.max(SHORTENED_LENGTH, text.length - excess - SHORTENED.length * 3);
    (longest[0] as Record<string | number, unknown>)[longest[1]] =
      `${text.slice(0, length)}${SHORTENED}`;
  }
}

/**
 * The report with a note per dropped entry ahead of its own notes, so a
 * bounded copy keeps them. Many entries share notes. Returns the same value
 * when nothing was dropped.
 *
 * The agent's own text makes room: past the number of notes a record holds,
 * its last notes are joined into one, and past `maxBytes` its longest texts
 * are shortened and say so. Only a report that no shortening brings under
 * `maxBytes` is returned as it was.
 */
export function keepDroppedEntries<T>(
  report: T,
  remembered: readonly RefusedReportEntry[],
  { maxBytes }: { maxBytes?: number } = {},
): T {
  const dropped = droppedEntries(report, remembered);
  if (dropped.length === 0 || !record(report) || !Array.isArray(report.notes)) return report;
  const kept = keptNotes(dropped);
  const own = notesWithin(report.notes as string[], MAX_REPORT_NOTES - kept.length);
  const result: Record<string, unknown> = { ...report, notes: [...kept, ...own] };
  if (maxBytes === undefined || jsonBytes(result) <= maxBytes) return result as T;
  const copy = structuredClone(result);
  return shortenToFit(copy, kept.length, maxBytes) ? (copy as T) : report;
}

/** Whether a text starts like a note of Orkestrator's, however it is spaced or cased. */
function claimsKeptEntry(text: string): boolean {
  return text
    .replace(/^[\s\p{Cf}]+/u, "")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("en-US")
    .startsWith(KEPT_ENTRY_NOTE_PREFIX.trim().toLocaleLowerCase("en-US"));
}

/**
 * A report as its agent wrote it, with any note or limitation that starts like
 * one of Orkestrator's reworded to name the agent. It never grows, so a report
 * that fits its limits still does. Every path that accepts an
 * agent's report calls it once, before {@link keepDroppedEntries}; a stored
 * report must not pass through it again. Returns the same value when there is
 * nothing to reword.
 */
export function disownKeptEntryNotes<T>(report: T): T {
  if (!record(report)) return report;
  let reworded: Record<string, unknown> | undefined;
  for (const key of ["notes", "limitations"]) {
    const list = report[key];
    if (!Array.isArray(list)) continue;
    if (!list.some((text) => typeof text === "string" && claimsKeptEntry(text))) continue;
    reworded ??= { ...report };
    reworded[key] = list.map((text: unknown) =>
      typeof text === "string" && claimsKeptEntry(text)
        ? text.replace(/orkestrator/iu, "the agent")
        : text,
    );
  }
  return (reworded ?? report) as T;
}

/** Separates the entries Orkestrator kept in `notes` from the agent's own notes. */
export function splitKeptEntryNotes(notes: readonly string[]): {
  /** One line per kept entry; the last may count entries that are not named. */
  kept: string[];
  /** How many entries `kept` stands for. */
  count: number;
  own: string[];
} {
  const kept: string[] = [];
  const own: string[] = [];
  for (const note of notes) {
    if (note.startsWith(KEPT_ENTRY_NOTE_PREFIX)) {
      kept.push(...note.slice(KEPT_ENTRY_NOTE_PREFIX.length).split(KEPT_ENTRY_SEPARATOR));
    } else own.push(note);
  }
  const count = kept.reduce(
    (total, line) => total + Number(UNNAMED_ENTRIES.exec(line)?.[1] ?? 1),
    0,
  );
  return { kept, count, own };
}

/** Validates stored entries against the bounds {@link mergeRefusedEntries} keeps. */
export function isRefusedReportEntries(value: unknown): value is RefusedReportEntry[] {
  return (
    Array.isArray(value) &&
    value.length <= FIX_REPORT_ENTRY_LIMITS.remembered + 1 &&
    value.every(
      (entry) =>
        record(entry) &&
        (entry.kind === "command" || entry.kind === "limitation" || entry.kind === "overflow") &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        entry.id.length <= 64 &&
        typeof entry.text === "string" &&
        entry.text.length <= FIX_REPORT_ENTRY_LIMITS.textLength &&
        (entry.summary === undefined ||
          (typeof entry.summary === "string" &&
            entry.summary.length <= FIX_REPORT_ENTRY_LIMITS.summaryLength)),
    )
  );
}
