import {
  CLAUDE_HOOK_LIMITS,
  claudeHookParts,
  compactionNotes,
} from "@orkestrator/protocol/compaction-notes";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  hasProjectNotes,
  projectNotesPromptSection,
  projectNotesRemovedPrompt,
} from "@orkestrator/protocol/project-notes";
import {
  environmentNotes,
  promptEnvironmentNotes,
  type EnvironmentNotes,
  type NotesStorage,
} from "../terminal-project-notes.js";
import type { TmuxBackend } from "./backend.js";

const log = createLogger("tmux");

/**
 * What one Claude tmux conversation holds of its project's notes
 * (docs/architecture/backend-operations.md, "Project notes").
 *
 * Files in the session's hook directory, so neither a backend restart nor a
 * compaction nobody watched loses anything:
 *
 * - `project-notes`: what the hooks give Claude right after a compaction, in
 *   the middle of a turn too. The revision, then one hook answer per line.
 * - `project-notes.pinned`: the copy one compaction gives, made by the hook
 *   script when it begins (`PreCompact`), because the parts are given by
 *   hooks of their own and the file above can be replaced between them. An id
 *   that names the compaction and the revision, then the same answers.
 * - `project-notes.done`: the parts of it that were given so far.
 * - `project-notes.given`: written by the hook script on every compaction: its
 *   id, and the revision it gave once every part was ("-" until then, or for
 *   none).
 * - `project-notes.held`: written here once a prompt went out: the revision
 *   the conversation holds, and the last compaction it accounts for.
 *
 * A failure in any of them costs at most notes sent once too often.
 */
export const PROJECT_NOTES_HOOK_FILES = {
  staged: "project-notes",
  pinned: "project-notes.pinned",
  done: "project-notes.done",
  given: "project-notes.given",
  held: "project-notes.held",
} as const;

/** The hook script's word for a compaction that was given no notes. */
export const NO_NOTES_GIVEN = "-";

interface HeldNotes {
  /** Undefined: none, or the user's removal of them was told. */
  revision?: number;
  /** The last compaction this accounts for. */
  compaction?: string;
  /**
   * The revision a compaction took away without giving any: the user's removal
   * of them is still to be told, though the context holds none.
   */
  dropped?: number;
}

/** What a prompt says of the notes, and what to call once it is sent. */
export interface TmuxNotesPlan {
  section?: string;
  sent(): Promise<void>;
}

function parseHeld(text: string | undefined): HeldNotes {
  try {
    const { revision, compaction, dropped } = JSON.parse(text ?? "{}") as Record<string, unknown>;
    return {
      ...(Number.isSafeInteger(revision) ? { revision: revision as number } : {}),
      ...(typeof compaction === "string" ? { compaction } : {}),
      ...(Number.isSafeInteger(dropped) ? { dropped: dropped as number } : {}),
    };
  } catch {
    return {};
  }
}

function parseGiven(text: string | undefined): HeldNotes | undefined {
  const match = /^(\S{1,200}) (\d{1,15}|-)\s*$/.exec(text ?? "");
  if (!match) return undefined;
  return {
    compaction: match[1]!,
    ...(match[2] === NO_NOTES_GIVEN ? {} : { revision: Number(match[2]) }),
  };
}

/** What a conversation holds once it was compacted and `given` what that says. */
function afterCompaction(held: HeldNotes, given: HeldNotes): HeldNotes {
  const dropped = held.revision ?? held.dropped;
  return given.revision === undefined && dropped !== undefined ? { ...given, dropped } : given;
}

/** The file the hooks answer from; undefined for notes they cannot give. */
export function stagedHookNotes(notes: EnvironmentNotes): string | undefined {
  const text = compactionNotes(notes);
  const parts = text && claudeHookParts(text);
  if (!parts) return undefined;
  return [
    String(notes.revision),
    ...parts.map((additionalContext) =>
      JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }),
    ),
    "",
  ].join("\n");
}

/** The hook arguments of the parts, one hook each (`hooks.ts`). */
export const PROJECT_NOTES_HOOK_PARTS = Array.from(
  { length: CLAUDE_HOOK_LIMITS.maxParts },
  (_, index) => index + 1,
);

export class TmuxProjectNotes {
  private held: HeldNotes | undefined;
  /** The revision in the staged file; null: no file; undefined: not known. */
  private staged: number | null | undefined;
  /** One write at a time, each of the newest text. */
  private staging: Promise<void> = Promise.resolve();

  constructor(
    private readonly backend: TmuxBackend,
    private readonly sessionDir: string,
    private readonly environmentId: string,
  ) {}

  /** Puts the current notes where the compaction hooks find them. */
  stage(storage: NotesStorage): Promise<void> {
    this.staging = this.staging.then(async () => {
      try {
        const notes = await environmentNotes(storage, this.environmentId);
        const text = notes && stagedHookNotes(notes);
        const revision = text ? notes!.revision : null;
        if (this.staged === revision) return;
        if (text) await this.backend.writePrivateFile(this.file("staged"), text);
        else if (!(await this.backend.tryRemoveFile(this.file("staged")))) return;
        this.staged = revision;
      } catch (error) {
        log.warn("project-notes.stage-failed", {
          environmentId: this.environmentId,
          error: formatLogError(error, { message: false }),
        });
      }
    });
    return this.staging;
  }

  /**
   * What the next prompt says of the notes. Call with the pane's input lock
   * held, so the prompt after this one finds what was sent.
   */
  async plan(storage: NotesStorage): Promise<TmuxNotesPlan> {
    const notes = await promptEnvironmentNotes(storage, this.environmentId);
    // Nothing is said or remembered, so the next prompt decides afresh.
    if (!notes) return { sent: async () => {} };
    const present = hasProjectNotes(notes.content);
    const held = await this.current(present);
    const told = held.revision ?? held.dropped;
    // Before the prompt goes out: its own turn may be the one that is compacted.
    if (present || held.revision !== undefined || typeof this.staged === "number") {
      await this.stage(storage);
    }
    const section = present
      ? held.revision === notes.revision
        ? undefined
        : projectNotesPromptSection(notes)
      : told === undefined
        ? undefined
        : projectNotesRemovedPrompt(notes.revision);
    return {
      section,
      sent: async () => {
        if (section) await this.remember(held, present ? notes.revision : undefined);
      },
    };
  }

  /** The conversation was emptied (`/clear`): it holds nothing any more. */
  async cleared(): Promise<void> {
    await this.remember(this.held ?? (await this.current(true)), undefined);
  }

  /** What the conversation holds, with a compaction since the last look counted in. */
  private async current(present: boolean): Promise<HeldNotes> {
    // Nothing was ever given, so no compaction can have changed that.
    if (this.held && this.held.revision === undefined && !present && !this.staged) {
      return this.held;
    }
    try {
      const [held, given] = await Promise.all([
        this.held ?? this.backend.readFile(this.file("held")).then(parseHeld),
        this.backend.readFile(this.file("given")).then(parseGiven),
      ]);
      this.held =
        given && given.compaction !== held.compaction ? afterCompaction(held, given) : held;
      return this.held;
    } catch (error) {
      this.stateFailed(error);
      return this.held ?? {};
    }
  }

  /** The conversation now holds this revision, or none and knows it. */
  private async remember({ compaction }: HeldNotes, revision?: number): Promise<void> {
    const held: HeldNotes = { compaction, revision };
    this.held = held;
    await this.backend
      .writePrivateFile(this.file("held"), JSON.stringify(held))
      .catch((error: unknown) => this.stateFailed(error));
  }

  private stateFailed(error: unknown): void {
    log.warn("project-notes.state-failed", {
      environmentId: this.environmentId,
      error: formatLogError(error, { message: false }),
    });
  }

  private file(name: keyof typeof PROJECT_NOTES_HOOK_FILES): string {
    return `${this.sessionDir}/${PROJECT_NOTES_HOOK_FILES[name]}`;
  }
}
