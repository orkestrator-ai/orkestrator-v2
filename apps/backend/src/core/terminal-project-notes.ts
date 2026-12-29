import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { hasProjectNotes, projectNotesFilePrompt } from "@orkestrator/protocol/project-notes";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { notesUnlessUnreadable, type ProjectNotesStorage } from "./prompt-project-notes.js";
import type { StorageService } from "./storage/index.js";

const log = createLogger("terminal");

/**
 * The project's notes for an agent whose prompt is typed into a terminal
 * (docs/architecture/backend-operations.md, "Project notes"). Native tabs are
 * `native-agent/project-notes-delivery.ts`.
 *
 * A shell command starts most of them, and it is typed into an interactive
 * shell, where a tab or a `!` in the user's text would act. Their notes go
 * into a file and the prompt names it. Its path is fixed, so a retried launch
 * types the same command. The command is built before the workspace may be
 * ready, so the launch writes the file and takes the reference out again when
 * the file does not hold the current notes. A tmux tab's prompts are pasted,
 * so they carry the notes themselves (`tmux/project-notes.ts`).
 */

/** In the workspace, under the Git-excluded `.orkestrator`. */
export const PROJECT_NOTES_FILE = ".orkestrator/project-notes.md";

export type NotesStorage = Pick<StorageService, "getEnvironment"> & ProjectNotesStorage;

export interface EnvironmentNotes {
  /** Empty for a project without notes. */
  content: string;
  revision: number;
}

/**
 * The notes of an environment's project; undefined when the environment is
 * gone. Rejects when either cannot be read.
 */
export async function environmentNotes(
  storage: NotesStorage,
  environmentId: string,
): Promise<EnvironmentNotes | undefined> {
  const environment = await storage.getEnvironment(environmentId, { unreadable: "throw" });
  if (!environment) return undefined;
  const { content, revision } = await storage.kanban.getProjectNotes(environment.projectId, {
    unreadable: "throw",
  });
  return { content, revision: revision ?? 0 };
}

/** {@link environmentNotes} for a prompt, which goes out without them when they cannot be read. */
export function promptEnvironmentNotes(
  storage: NotesStorage,
  environmentId: string,
): Promise<EnvironmentNotes | undefined> {
  return notesUnlessUnreadable({ environmentId }, () => environmentNotes(storage, environmentId));
}

/** A section beside a prompt, in a frame no transcript shows. */
export function withNotesFrame(prompt: string, section: string): string {
  return `${prompt}\n\n${wrapSystemInstructions(section)}`;
}

/**
 * What a prompt says of the file. It holds nothing a double-quoted shell
 * argument escapes, so a launch line contains it as it is.
 */
const FILE_REFERENCE = withNotesFrame("", projectNotesFilePrompt(PROJECT_NOTES_FILE));

/** In the file when the notes are gone, so an earlier text there guides nobody. */
const NO_NOTES = "This project has no notes at the moment.\n";

/**
 * An agent started without a prompt has nothing to carry them. When the notes
 * cannot be read now, the prompt names the file all the same:
 * {@link stageShellLaunchNotes} reads them again, and takes the reference out
 * if it cannot either.
 */
export async function withShellLaunchNotes<Prompt extends string | undefined>(
  storage: NotesStorage,
  environmentId: string,
  prompt: Prompt,
): Promise<Prompt | string> {
  if (!prompt?.trim()) return prompt;
  const notes = await promptEnvironmentNotes(storage, environmentId);
  return notes && !hasProjectNotes(notes.content) ? prompt : prompt + FILE_REFERENCE;
}

/** A launch line without its reference to the notes file; the same line when it has none. */
export function withoutNotesReference(data: string): string {
  // The last one: the user's own prompt comes before it.
  const at = data.lastIndexOf(FILE_REFERENCE);
  return at < 0 ? data : data.slice(0, at) + data.slice(at + FILE_REFERENCE.length);
}

/**
 * Puts the current notes where {@link withShellLaunchNotes} says they are and
 * returns the line to type. Notes that were removed since or cannot be read,
 * or a file that could not be written, do not stop the launch: its line then no
 * longer names the file, which may still hold an earlier text.
 */
export async function stageShellLaunchNotes(
  storage: NotesStorage,
  environmentId: string,
  data: string,
  write: (path: string, contents: Buffer) => Promise<void>,
): Promise<string> {
  const withoutNotes = withoutNotesReference(data);
  if (withoutNotes === data) return data;
  const put = (text: string) => write(PROJECT_NOTES_FILE, Buffer.from(text, "utf8"));
  const notes = await promptEnvironmentNotes(storage, environmentId);
  // The file stays as it is: an agent that was sent to it earlier must not read
  // there that the project has no notes.
  if (!notes) return withoutNotes;
  if (hasProjectNotes(notes.content)) {
    try {
      await put(notes.content);
      return data;
    } catch (error) {
      log.warn("project-notes.file-failed", {
        environmentId,
        error: formatLogError(error, { message: false }),
      });
    }
  }
  // Best effort: nothing points this agent at the file any more.
  await put(NO_NOTES).catch(() => undefined);
  return withoutNotes;
}
