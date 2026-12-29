import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { hasProjectNotes, projectNotesFilePrompt } from "@orkestrator/protocol/project-notes";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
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

export type NotesStorage = Pick<StorageService, "getEnvironment"> & {
  kanban: Pick<StorageService["kanban"], "getProjectNotes">;
};

export interface EnvironmentNotes {
  /** Empty for a project without notes. */
  content: string;
  revision: number;
}

/** The notes of an environment's project; undefined when the environment is gone. */
export async function environmentNotes(
  storage: NotesStorage,
  environmentId: string,
): Promise<EnvironmentNotes | undefined> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) return undefined;
  const { content, revision } = await storage.kanban.getProjectNotes(environment.projectId);
  return { content, revision: revision ?? 0 };
}

/** The notes a launch has to give; undefined without any. */
async function launchNotes(storage: NotesStorage, environmentId: string) {
  const notes = await environmentNotes(storage, environmentId);
  return notes && hasProjectNotes(notes.content) ? notes : undefined;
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

/** An agent started without a prompt has nothing to carry them. */
export async function withShellLaunchNotes<Prompt extends string | undefined>(
  storage: NotesStorage,
  environmentId: string,
  prompt: Prompt,
): Promise<Prompt | string> {
  if (!prompt?.trim() || !(await launchNotes(storage, environmentId))) return prompt;
  return prompt + FILE_REFERENCE;
}

/** A launch line without its reference to the notes file; the same line when it has none. */
export function withoutNotesReference(data: string): string {
  // The last one: the user's own prompt comes before it.
  const at = data.lastIndexOf(FILE_REFERENCE);
  return at < 0 ? data : data.slice(0, at) + data.slice(at + FILE_REFERENCE.length);
}

/**
 * Puts the current notes where {@link withShellLaunchNotes} says they are and
 * returns the line to type. Notes that were removed since, or a file that
 * could not be written, do not stop the launch: its line then no longer names
 * the file, which may still hold an earlier text.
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
  try {
    const notes = await launchNotes(storage, environmentId);
    if (notes) {
      await put(notes.content);
      return data;
    }
  } catch (error) {
    log.warn("project-notes.file-failed", {
      environmentId,
      error: formatLogError(error, { message: false }),
    });
  }
  // Best effort: nothing points this agent at the file any more.
  await put(NO_NOTES).catch(() => undefined);
  return withoutNotes;
}
