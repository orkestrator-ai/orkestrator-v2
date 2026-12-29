/**
 * The project notes an agent gets again after its context is compacted, also
 * in the middle of a turn (docs/architecture/backend-operations.md, "Project
 * notes").
 *
 * The backend writes the text and gives it to whatever runs the session ahead
 * of time: a bridge through `POST /session/:id/project-notes`, OpenCode's
 * provider directly. Holding it changes nothing the agent sees. When a
 * compaction happens the holder of the text adds it in the provider's own way
 * and records the revision and the context generation it was added to, which
 * the backend reads before the next prompt (`GET`) so that prompt does not
 * carry the same notes a second time.
 *
 * In memory only: a restarted bridge starts a new context generation, holds
 * nothing, and is given the text again with the next prompt.
 */
import { parseContextGeneration } from "./context-generation.js";
import {
  hasProjectNotes,
  projectNotesPromptSection,
  type ProjectNotesPromptInput,
} from "./project-notes.js";
import {
  SYSTEM_INSTRUCTIONS_FRAME_CLOSE,
  SYSTEM_INSTRUCTIONS_FRAME_OPEN,
  wrapSystemInstructions,
} from "./review-evidence-frames.js";

/** The last part of `/session/:id/project-notes`. */
export const COMPACTION_NOTES_ACTION = "project-notes";

export const COMPACTION_NOTES_LIMITS = {
  /**
   * UTF-8 bytes of one held text. A prompt section holds at most 32 KiB of
   * notes; quoting can add two characters to every line, so notes made of
   * very short lines come out at about twice that.
   */
  maxTextBytes: 160 * 1024,
  /** Sessions one bridge holds a text for; the one given its text longest ago goes first. */
  maxSessions: 256,
} as const;

/** The text one session is given after its next compaction. */
export interface CompactionNotes {
  revision: number;
  text: string;
}

/** The notes a session was last given after a compaction. */
export interface CompactionNotesGiven {
  revision: number;
  /** The context they were added to (`context-generation.ts`). */
  contextGeneration: string;
}

/** How the text of every one of them begins, and what it is recognised by. */
const NOTES_LEAD = "Your context was compacted. These are the current project notes";

/**
 * The text for notes given after a compaction, or null for a project without
 * notes. Framed as system instructions, so no transcript shows it as the
 * user's words, and worded so that an agent that was already done does not
 * answer it.
 */
export function compactionNotes(input: ProjectNotesPromptInput): CompactionNotes | null {
  if (!hasProjectNotes(input.content)) return null;
  return {
    revision: input.revision,
    text: wrapSystemInstructions(
      `${NOTES_LEAD}, given to you by Orkestrator. This is not a message from the user: do not answer it or mention it. Go on with what you were doing.\n\n${projectNotesPromptSection(input)}`,
    ),
  };
}

/**
 * A text without the notes {@link compactionNotes} framed in it, for whatever
 * writes provider traffic to disk. A frame cut off before its end goes to the
 * end: the notes' own text cannot hold the closing marker.
 */
export function withoutCompactionNotes(text: string): string {
  const open = `${SYSTEM_INSTRUCTIONS_FRAME_OPEN}\n${NOTES_LEAD}`;
  let kept = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf(open, from);
    if (at < 0) return from === 0 ? text : kept + text.slice(from);
    kept += text.slice(from, at);
    const close = text.indexOf(SYSTEM_INSTRUCTIONS_FRAME_CLOSE, at);
    if (close < 0) return kept;
    from = close + SYSTEM_INSTRUCTIONS_FRAME_CLOSE.length;
  }
}

/**
 * What Claude Code takes from its hooks: of a longer text it keeps a 2 KB
 * preview and the name of a file. The limit is one hook's, so a longer text
 * goes out in parts, one hook each. Observed on 2.1.354, for hooks in the SDK
 * and in a settings file.
 */
export const CLAUDE_HOOK_LIMITS = {
  maxChars: 10_000,
  /** Enough for the longest section notes can come to, however short their lines. */
  maxParts: 8,
} as const;

/** A line longer than this is cut to fill a part rather than moved to the next one. */
const LONG_LINE_CHARS = 1_000;

/**
 * Notes text as the parts Claude's hooks add. Hooks run side by side and
 * their texts arrive in the order they finish, so each part says which it is.
 * Never more than {@link CLAUDE_HOOK_LIMITS}.maxParts; undefined for a text
 * that does not fit them.
 */
export function claudeHookParts(notes: CompactionNotes): string[] | undefined {
  const { maxChars, maxParts } = CLAUDE_HOOK_LIMITS;
  if (notes.text.length <= maxChars) return [notes.text];
  const header = (part: number, of: number) =>
    `Orkestrator project notes (revision ${notes.revision}), part ${part} of ${of}:\n`;
  const room = maxChars - header(maxParts, maxParts).length;
  const parts: string[] = [];
  let current = "";
  for (const line of notes.text.split("\n")) {
    let rest = line;
    for (;;) {
      const free = room - current.length;
      if (rest.length + 1 <= free) {
        current += `${rest}\n`;
        break;
      }
      if (rest.length > LONG_LINE_CHARS && free > LONG_LINE_CHARS) {
        // Never inside a surrogate pair.
        const last = rest.charCodeAt(free - 2);
        const at = last >= 0xd800 && last <= 0xdbff ? free - 2 : free - 1;
        current += `${rest.slice(0, at)}\n`;
        // The rest of a quoted line stays quoted: it must not pass for ours.
        rest = `${line.startsWith("|") ? "| " : ""}${rest.slice(at)}`;
      }
      parts.push(current);
      current = "";
    }
  }
  if (current) parts.push(current);
  if (parts.length > maxParts) return undefined;
  return parts.map((part, index) => `${header(index + 1, parts.length)}${part.trimEnd()}`);
}

const encoder = new TextEncoder();

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Leniently read what a bridge says it gave: anything malformed is nothing. */
export function parseCompactionNotesGiven(value: unknown): CompactionNotesGiven | undefined {
  if (!isRecord(value) || !isRevision(value.revision)) return undefined;
  const contextGeneration = parseContextGeneration(value.contextGeneration);
  return contextGeneration ? { revision: value.revision, contextGeneration } : undefined;
}

function parseCompactionNotes(value: unknown): CompactionNotes | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isRevision(value.revision)) return undefined;
  const { revision, text } = value;
  if (
    typeof text !== "string" ||
    !text ||
    text.length > COMPACTION_NOTES_LIMITS.maxTextBytes ||
    encoder.encode(text).byteLength > COMPACTION_NOTES_LIMITS.maxTextBytes
  ) {
    return undefined;
  }
  return { revision, text };
}

/** The texts one bridge (or OpenCode provider) holds, by session. */
export class CompactionNotesHolder {
  /** Null: the session was told that its project has none. */
  private readonly held = new Map<string, CompactionNotes | null>();
  private readonly lastGiven = new Map<string, CompactionNotesGiven>();

  constructor(private readonly maxSessions: number = COMPACTION_NOTES_LIMITS.maxSessions) {}

  /** Replace what a session gets after its next compaction; null: nothing. */
  hold(sessionId: string, notes: CompactionNotes | null): void {
    // Re-inserted, so the map stays in the order the texts were last given.
    this.held.delete(sessionId);
    this.held.set(sessionId, notes);
    this.trim(this.held);
  }

  /** What to add after a compaction of this session; undefined: nothing. */
  heldFor(sessionId: string): CompactionNotes | undefined {
    return this.held.get(sessionId) ?? undefined;
  }

  /** The same, with null for a session told there are none; undefined: never told. */
  toldFor(sessionId: string): CompactionNotes | null | undefined {
    return this.held.get(sessionId);
  }

  /** The provider took the notes into the context `contextGeneration` names. */
  recordGiven(sessionId: string, given: CompactionNotesGiven): void {
    this.lastGiven.delete(sessionId);
    this.lastGiven.set(sessionId, given);
    this.trim(this.lastGiven);
  }

  /** Notes recorded as given turned out not to have reached the agent. */
  withdrawGiven(sessionId: string): void {
    this.lastGiven.delete(sessionId);
  }

  given(sessionId: string): CompactionNotesGiven | undefined {
    return this.lastGiven.get(sessionId);
  }

  /** The session was closed. */
  forget(sessionId: string): void {
    this.held.delete(sessionId);
    this.lastGiven.delete(sessionId);
  }

  private trim(map: Map<string, unknown>): void {
    while (map.size > this.maxSessions) map.delete(map.keys().next().value!);
  }
}

/**
 * The one answer every bridge's `/session/:id/project-notes` gives. `POST
 * { projectNotes: { revision, text } | null }` replaces what the session gets
 * after its next compaction; `GET` answers `{ given? }`. Neither looks the
 * session up, touches it or attaches an agent, and an unknown one is held for
 * like any other: 404 and 405 only ever mean a bridge without the route.
 */
export function answerCompactionNotes(
  holder: CompactionNotesHolder,
  sessionId: string,
  request: { method: "GET" } | { method: "POST"; body: unknown },
): { status: 200 | 400; body: Record<string, unknown> } {
  if (request.method === "GET") {
    const given = holder.given(sessionId);
    return { status: 200, body: given ? { given } : {} };
  }
  const notes = parseCompactionNotes(
    isRecord(request.body) ? request.body.projectNotes : undefined,
  );
  if (notes === undefined) {
    return { status: 400, body: { error: "projectNotes must be { revision, text } or null" } };
  }
  holder.hold(sessionId, notes);
  return { status: 200, body: { held: notes !== null } };
}
