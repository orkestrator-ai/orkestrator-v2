import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  hasProjectNotes,
  projectNotesFilePrompt,
  projectNotesPromptSection,
} from "@orkestrator/protocol/project-notes";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import type { StorageService } from "./storage/index.js";

const log = createLogger("terminal");

/**
 * The project's notes for an agent whose first prompt is typed into a terminal
 * (docs/architecture/backend-operations.md, "Project notes"). Native tabs are
 * `native-agent/project-notes-delivery.ts`.
 *
 * A shell command starts most of them, and it is typed into an interactive
 * shell, where a tab or a `!` in the user's text would act. Their notes go
 * into a file and the prompt names it. Its path is fixed, so a retried launch
 * types the same command. A tmux tab's prompts are pasted, so they carry the
 * notes themselves.
 */

/** In the workspace, under the Git-excluded `.orkestrator`. */
export const PROJECT_NOTES_FILE = ".orkestrator/project-notes.md";

type NotesStorage = Pick<StorageService, "getEnvironment"> & {
  kanban: Pick<StorageService["kanban"], "getProjectNotes">;
};

async function environmentNotes(storage: NotesStorage, environmentId: string) {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) return undefined;
  const { content, revision } = await storage.kanban.getProjectNotes(environment.projectId);
  return hasProjectNotes(content) ? { content, revision: revision ?? 0 } : undefined;
}

function withFrame(prompt: string, section: string): string {
  return `${prompt}\n\n${wrapSystemInstructions(section)}`;
}

/** An agent started without a prompt has nothing to carry them. */
export async function withShellLaunchNotes<Prompt extends string | undefined>(
  storage: NotesStorage,
  environmentId: string,
  prompt: Prompt,
): Promise<Prompt | string> {
  if (!prompt?.trim() || !(await environmentNotes(storage, environmentId))) return prompt;
  return withFrame(prompt, projectNotesFilePrompt(PROJECT_NOTES_FILE));
}

/**
 * Puts the current notes where {@link withShellLaunchNotes} says they are. A
 * failure is logged and does not stop the launch.
 */
export async function writeShellLaunchNotes(
  storage: NotesStorage,
  environmentId: string,
  write: (path: string, contents: Buffer) => Promise<void>,
): Promise<void> {
  try {
    const notes = await environmentNotes(storage, environmentId);
    if (notes) await write(PROJECT_NOTES_FILE, Buffer.from(notes.content, "utf8"));
  } catch (error) {
    log.warn("project-notes.file-failed", {
      environmentId,
      error: formatLogError(error, { message: false }),
    });
  }
}

export async function withPastedNotes(
  storage: NotesStorage,
  environmentId: string,
  prompt: string,
): Promise<string> {
  const notes = await environmentNotes(storage, environmentId);
  return notes ? withFrame(prompt, projectNotesPromptSection(notes)) : prompt;
}
