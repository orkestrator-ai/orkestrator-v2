import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { StorageService } from "./storage/index.js";

const log = createLogger("storage");

export type ProjectNotesStorage = {
  kanban: Pick<StorageService["kanban"], "getProjectNotes">;
};

/**
 * What `read` finds, or undefined when it fails: notes that cannot be read
 * never stop a prompt (docs/architecture/backend-operations.md, "When the
 * notes cannot be read"). A caller must not take undefined for a project
 * without notes, or it would tell an agent that they were removed.
 */
export async function notesUnlessUnreadable<T>(
  subject: { projectId: string } | { environmentId: string },
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    log.warn("project-notes.read-failed", {
      ...subject,
      error: formatLogError(error, { message: false }),
    });
    return undefined;
  }
}

/** A project's notes for a prompt; undefined when they cannot be read. */
export function readPromptNotes(storage: ProjectNotesStorage, projectId: string) {
  return notesUnlessUnreadable({ projectId }, async () =>
    storage.kanban.getProjectNotes(projectId, { unreadable: "throw" }),
  );
}

/**
 * The text for a prompt that is written whole every time (a pipeline's stages,
 * a graph's agents): empty without notes, and when they cannot be read.
 */
export async function promptNotesText(
  storage: ProjectNotesStorage,
  projectId: string,
): Promise<string> {
  return (await readPromptNotes(storage, projectId))?.content ?? "";
}
