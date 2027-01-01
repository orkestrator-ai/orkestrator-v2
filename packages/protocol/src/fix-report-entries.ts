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
 * Texts are redacted and bounded before they are stored or shown.
 */
import { redactSecrets } from "./secret-redaction.js";
import type { WorkflowResultValidationIssue } from "./workflow-results.js";

/** One blocking entry of a refused report, redacted and bounded. */
export interface RefusedReportEntry {
  kind: "command" | "limitation";
  /** The command line or the limitation, with whitespace collapsed. */
  text: string;
  /** What the report said about a failed command. */
  summary?: string;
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
  /** Entries remembered for one result slot. */
  remembered: 24,
  textLength: 2_000,
  summaryLength: 200,
  /** Notes the kept entries take up; more entries than this share notes. */
  keptNotes: 6,
  /** Below the pipeline's own limit for a stored note, so none is cut there. */
  keptNoteLength: 590,
});

/** Starts every note Orkestrator adds for an entry the agent left out. */
export const KEPT_ENTRY_NOTE_PREFIX = "Kept by Orkestrator from a refused report: ";

/** Most notes a stored Fix result may hold (`multi-review.ts`). */
const MAX_REPORT_NOTES = 512;
/** Input bound of the redaction and matching passes. */
const MAX_SCANNED_CHARS = 16_384;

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

function clean(value: string, limit: number = MAX_SCANNED_CHARS): string {
  const collapsed = value.slice(0, MAX_SCANNED_CHARS).replace(/\s+/g, " ").trim();
  return redactSecrets(collapsed).slice(0, limit).trim();
}

/** Limitations are prose: case and closing punctuation do not make another remark. */
function prose(value: string): string {
  return clean(value)
    .toLocaleLowerCase("en-US")
    .replace(/[\s.…!]+$/, "");
}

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

/**
 * What blocks a report: each command whose last result is an unexcused
 * failure, then each limitation. Reads any value, since a refused report may
 * be malformed elsewhere.
 */
function blockers(report: unknown): Blocker[] {
  if (!record(report)) return [];
  const last = new Map<string, { entry: ReportCommand; index: number }>();
  for (const command of reportCommands(report)) last.set(command.entry.command.trim(), command);
  const found: Blocker[] = [];
  for (const { entry, index } of last.values()) {
    if (entry.result !== "failed" || entry.excusedFailures) continue;
    const summary =
      typeof entry.summary === "string"
        ? cut(clean(entry.summary), FIX_REPORT_ENTRY_LIMITS.summaryLength)
        : "";
    found.push({
      path: `$.commandsRun[${index}]`,
      entry: {
        kind: "command",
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
          text: clean(limitation, FIX_REPORT_ENTRY_LIMITS.textLength),
        },
      });
    });
  }
  return found;
}

export function hasFixReportBlockers(report: unknown): boolean {
  return blockers(report).length > 0;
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

  constructor(report: unknown, { allowExcuses = false }: { allowExcuses?: boolean } = {}) {
    const limits = FIX_REPORT_ENTRY_LIMITS;
    const found = blockers(report);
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
              `This command's last result is failed: \`${preview(entry)}\`. Run it again and report the new result, or set \`complete\` to false.${allowExcuses ? " A failure this change did not cause can carry its evidence in `excusedFailures`." : ""} If another command replaced it, say so in \`notes\` and quote this command in backticks.`,
            )
          : issue(
              path,
              `This limitation blocks completion: "${preview(entry)}". If it leaves work undone or untested, set \`complete\` to false. If it is a remark that takes nothing away from the finished work, move it to \`notes\`. If you resolved it, quote it in \`notes\` and say how.`,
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

function sameEntry(left: RefusedReportEntry, right: RefusedReportEntry): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "command"
    ? left.text === right.text
    : prose(left.text) === prose(right.text);
}

/** Adds entries not remembered yet. The bound keeps the oldest, which are the likeliest dropped. */
export function mergeRefusedEntries(
  remembered: readonly RefusedReportEntry[],
  added: readonly RefusedReportEntry[],
): RefusedReportEntry[] {
  const merged = [...remembered];
  for (const entry of added) {
    const known = merged.findIndex((candidate) => sameEntry(candidate, entry));
    if (known >= 0) merged[known] = entry;
    else if (merged.length < FIX_REPORT_ENTRY_LIMITS.remembered) merged.push(entry);
  }
  return merged;
}

/**
 * What to remember once `report` was refused: the entries known so far, less
 * any command it reports as run again and passed, plus its own.
 */
export function collectRefusedEntries(
  remembered: readonly RefusedReportEntry[],
  report: unknown,
): RefusedReportEntry[] {
  const settled = new Set<string>();
  if (record(report)) {
    for (const { entry } of reportCommands(report)) {
      const text = clean(entry.command, FIX_REPORT_ENTRY_LIMITS.textLength);
      if (entry.result === "passed" || entry.excusedFailures) settled.add(text);
      else settled.delete(text);
    }
  }
  return mergeRefusedEntries(
    remembered.filter((entry) => entry.kind !== "command" || !settled.has(entry.text)),
    blockers(report).map(({ entry }) => entry),
  );
}

/**
 * Whether the report still accounts for an entry. A command does while it is
 * listed with any result, or a note or limitation quotes it. A limitation does
 * while its text stands in `limitations` or `notes`. Quoting the shortened
 * text a refusal showed is enough in a note.
 */
function accountedFor(report: Record<string, unknown>): (entry: RefusedReportEntry) => boolean {
  // Cleaned once: the report may hold hundreds of texts.
  const notes = texts(report.notes).map((text) => clean(text));
  const remarks = [...notes, ...texts(report.limitations).map((text) => clean(text))];
  const proseNotes = notes.map(prose);
  const proseRemarks = remarks.map(prose);
  const commands = new Set(
    reportCommands(report).map(({ entry }) =>
      clean(entry.command, FIX_REPORT_ENTRY_LIMITS.textLength),
    ),
  );
  return (entry) => {
    const shortened = entry.text.length > FIX_REPORT_ENTRY_LIMITS.previewLength;
    const shown = entry.text.slice(0, FIX_REPORT_ENTRY_LIMITS.previewLength - 1);
    if (entry.kind === "command") {
      return (
        commands.has(entry.text) ||
        remarks.some((text) =>
          ["`", '"', "'"].some((quote) => text.includes(`${quote}${entry.text}${quote}`)),
        ) ||
        (shortened && notes.some((text) => text.includes(`\`${shown}`)))
      );
    }
    const wanted = prose(entry.text);
    return (
      proseRemarks.some((text) => text.includes(wanted)) ||
      (shortened && proseNotes.some((text) => text.includes(prose(shown))))
    );
  };
}

/** Remembered entries the report neither lists nor explains. */
export function droppedEntries(
  report: unknown,
  remembered: readonly RefusedReportEntry[],
): RefusedReportEntry[] {
  if (!record(report) || remembered.length === 0) return [];
  const accounted = accountedFor(report);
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

/**
 * The report with one note per dropped entry ahead of its own notes, so a
 * bounded copy keeps them. Many entries share notes. Returns the same value
 * when nothing was dropped.
 */
export function keepDroppedEntries<T>(report: T, remembered: readonly RefusedReportEntry[]): T {
  const dropped = droppedEntries(report, remembered);
  if (dropped.length === 0 || !record(report) || !Array.isArray(report.notes)) return report;
  const limits = FIX_REPORT_ENTRY_LIMITS;
  const room = Math.min(limits.keptNotes, MAX_REPORT_NOTES - report.notes.length);
  if (room <= 0) return report;
  const perNote = Math.ceil(dropped.length / room);
  const budget = Math.floor((limits.keptNoteLength - KEPT_ENTRY_NOTE_PREFIX.length) / perNote) - 3;
  const kept: string[] = [];
  for (let index = 0; index < dropped.length; index += perNote) {
    const group = dropped.slice(index, index + perNote).map((entry) => describe(entry, budget));
    kept.push(`${KEPT_ENTRY_NOTE_PREFIX}${group.join(" · ")}`);
  }
  return { ...report, notes: [...kept, ...report.notes] } as T;
}

/** Separates the notes Orkestrator added from the agent's own. */
export function splitKeptEntryNotes(notes: readonly string[]): { kept: string[]; own: string[] } {
  const kept: string[] = [];
  const own: string[] = [];
  for (const note of notes) {
    if (note.startsWith(KEPT_ENTRY_NOTE_PREFIX))
      kept.push(note.slice(KEPT_ENTRY_NOTE_PREFIX.length));
    else own.push(note);
  }
  return { kept, own };
}

/** Validates stored entries against the bounds {@link collectRefusedEntries} keeps. */
export function isRefusedReportEntries(value: unknown): value is RefusedReportEntry[] {
  return (
    Array.isArray(value) &&
    value.length <= FIX_REPORT_ENTRY_LIMITS.remembered &&
    value.every(
      (entry) =>
        record(entry) &&
        (entry.kind === "command" || entry.kind === "limitation") &&
        typeof entry.text === "string" &&
        entry.text.length <= FIX_REPORT_ENTRY_LIMITS.textLength &&
        (entry.summary === undefined ||
          (typeof entry.summary === "string" &&
            entry.summary.length <= FIX_REPORT_ENTRY_LIMITS.summaryLength)),
    )
  );
}
