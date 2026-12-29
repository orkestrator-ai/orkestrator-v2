/**
 * Project notes: the user's own text about a project, kept in Orkestrator and
 * given to the agents that work on it (docs/architecture/backend-operations.md,
 * "Project notes").
 *
 * This module holds the limits, the record shapes and the one place that
 * writes notes into a prompt, so the coordinator block and a worker's first
 * prompt quote them the same way. Browser-safe.
 */

export const PROJECT_NOTES_LIMITS = {
  /** UTF-8 bytes of notes sent whole in a prompt; longer notes are cut here. */
  maxPromptBytes: 32 * 1024,
  /** Earlier versions kept per project, not counting undecided ones. */
  maxVersions: 20,
  /** Undecided versions kept beside those; an older one then counts as an ordinary version. */
  maxUndecidedVersions: 20,
  /** Characters one `get_project_notes` tool answer returns. */
  maxToolChars: 48_000,
  /** Characters the coordinator may save in one call. */
  maxCoordinatorChars: 500_000,
  /**
   * Characters one text may have: what a save accepts and what is sent between
   * machines. Longer notes, saved before there was a limit, stay where they are.
   */
  maxChars: 8 * 1024 * 1024,
} as const;

export const GET_PROJECT_NOTES_TOOL = "get_project_notes";
export const SAVE_PROJECT_NOTES_TOOL = "save_project_notes";

/** Who saved a text. Absent on records written before it was recorded: the user. */
export type ProjectNotesAuthor = "user" | "coordinator";

export function isProjectNotesAuthor(value: unknown): value is ProjectNotesAuthor {
  return value === "user" || value === "coordinator";
}

/** Where a text was saved. Absent: on the machine that holds the record. */
export interface ProjectNotesMachine {
  nodeId: string;
  name: string;
}

/** One earlier text of a project's notes. */
export interface ProjectNotesVersion {
  id: string;
  /** The notes revision it had on this machine; absent when it never was current here. */
  revision?: number;
  content: string;
  /** When this text was saved, not when it was replaced. */
  savedAt: string;
  savedBy?: ProjectNotesAuthor;
  machine?: ProjectNotesMachine;
  /**
   * It was set aside, not replaced on purpose: two machines held different
   * notes, or an older app tried to save over text it had not read. Cleared
   * once the user restores or dismisses it; until then it is kept beside the
   * ordinary versions.
   */
  conflict?: true;
}

/** A version as the list returns it: no text, and its machine by name. */
export interface ProjectNotesVersionSummary {
  id: string;
  revision?: number;
  savedAt: string;
  savedBy: ProjectNotesAuthor;
  /** Always filled in, this machine's own name included. */
  machineName: string;
  /** Characters of text. */
  length: number;
  conflict?: true;
}

export interface ProjectNotesHistory {
  projectId: string;
  current: Omit<ProjectNotesVersionSummary, "id" | "conflict"> & { revision: number };
  /** Newest first. */
  versions: ProjectNotesVersionSummary[];
}

/** What an agent already has of its project's notes, kept with its session. */
export interface ProjectNotesDelivery {
  providerSessionId: string;
  revision: number;
  /** The provider's context generation when they were sent, or the first it reported after. */
  contextGeneration?: string;
  /** Turns since then, counted only while the provider reports no generation. */
  turns?: number;
  /**
   * Only on records of versions that gave an environment session the notes
   * once: its first prompt could not carry them. Read as not given.
   */
  owed?: true;
}

/** Whether there is anything to give an agent. */
export function hasProjectNotes(content: string | null | undefined): content is string {
  return typeof content === "string" && content.trim().length > 0;
}

/**
 * Notes quoted so they cannot act as part of the prompt around them. Every
 * line carries a mark, so no line can pass for one of Orkestrator's own, and
 * a tag of Orkestrator's loses its bracket, so none can open or close a block.
 */
export function quoteProjectNotes(content: string): string {
  return content
    .replace(/<(?=[\s/]*orkestrator)/giu, "‹")
    .split(/\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/u)
    .map((line) => (line ? `| ${line}` : "|"))
    .join("\n");
}

const encoder = new TextEncoder();

/** The longest start of `text` that fits `maxBytes` of UTF-8, never half a character. */
function headWithin(text: string, maxBytes: number): string {
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  // `encodeInto` stops before a character that does not fit.
  const { read } = encoder.encodeInto(text, new Uint8Array(Math.max(0, maxBytes)));
  return text.slice(0, read);
}

export interface ProjectNotesPromptInput {
  content: string;
  revision: number;
}

/** The notes as a prompt section, or "" for a project without notes. */
export function projectNotesPromptSection(input: ProjectNotesPromptInput): string {
  const { content, revision } = input;
  if (!hasProjectNotes(content)) return "";
  const head = headWithin(content, PROJECT_NOTES_LIMITS.maxPromptBytes);
  const cut = head.length < content.length;
  return (
    `Project notes (revision ${revision}): what the user wrote for every agent on this project. Follow them where they apply. Each line of them starts with "|".\n` +
    `${quoteProjectNotes(head)}\n` +
    (cut
      ? `Project notes cut: ${head.length} of ${content.length} characters are shown. Read the rest with ${GET_PROJECT_NOTES_TOOL}, offset ${head.length}.`
      : "End of project notes.")
  );
}

/** What an agent that was given notes is told once they are gone. */
export function projectNotesRemovedPrompt(revision: number): string {
  return `The user removed the project notes (revision ${revision}). The ones you were given no longer apply.`;
}

/** The notes beside a ticket, whole, in the prompts of a pipeline or a graph; "" for none. */
export function projectNotesTicketSection(content: string): string {
  return hasProjectNotes(content)
    ? `**Project Notes** (the user's text, each line after a "|"):\n${quoteProjectNotes(content)}`
    : "";
}

/** The prompt section for an agent that is given the notes as a file. */
export function projectNotesFilePrompt(file: string): string {
  return `Project notes: the user keeps notes for every agent on this project in ${file}. Read that file before you start and follow it where it applies.`;
}

/** One page of the notes for the read tool, never ending inside a surrogate pair. */
export function projectNotesPage(
  content: string,
  offset: number,
): { content: string; offset: number; nextOffset?: number } {
  const start = Math.min(Math.max(0, offset), content.length);
  let end = Math.min(content.length, start + PROJECT_NOTES_LIMITS.maxToolChars);
  const last = content.charCodeAt(end - 1);
  if (end < content.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return {
    content: content.slice(start, end),
    offset: start,
    ...(end < content.length ? { nextOffset: end } : {}),
  };
}
