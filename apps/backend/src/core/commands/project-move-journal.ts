import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { defaultSessionRelocationHomes, relocateAgentSessionState } from "../environments/move.js";
import type { CommandContext } from "./context.js";
import {
  inspect,
  MAX_PROJECT_MOVE_RECORD_BYTES,
  recoverProjectMoveFiles,
  type ProjectMoveRecord,
} from "./project-move-files.js";

const log = createLogger("environment");

const JOURNAL_DIR = "project-moves";

function journalDir(dataDir: string): string {
  return path.join(dataDir, JOURNAL_DIR);
}

function journalFile(dataDir: string, projectId: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(projectId)) throw new Error("Invalid project ID.");
  return path.join(journalDir(dataDir), `${projectId}.json`);
}

/**
 * The durable record of one project's folder move. Each write is flushed and
 * renamed into place before the destructive step it describes, so a backend
 * that stops mid-move finds where every copy of the checkout is.
 */
export function projectMoveJournal(dataDir: string, projectId: string) {
  const file = journalFile(dataDir, projectId);
  return async (record: ProjectMoveRecord | null): Promise<void> => {
    if (!record) {
      await fs.rm(file, { force: true });
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await fs.open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), "r").catch(() => null);
    await directory?.sync().catch(() => undefined);
    await directory?.close();
  };
}

function parseRecord(text: string): ProjectMoveRecord | null {
  try {
    const value = JSON.parse(text) as Partial<ProjectMoveRecord>;
    if (
      (value?.version !== 1 && value?.version !== 2 && value?.version !== 3) ||
      typeof value.projectId !== "string" ||
      (value.moveId !== undefined && typeof value.moveId !== "string") ||
      typeof value.from !== "string" ||
      typeof value.to !== "string" ||
      !path.isAbsolute(value.from) ||
      !path.isAbsolute(value.to) ||
      (value.mode !== "rename" && value.mode !== "copy") ||
      !Array.isArray(value.trees) ||
      (value.recordNames !== undefined && !Array.isArray(value.recordNames))
    )
      return null;
    return value as ProjectMoveRecord;
  } catch {
    return null;
  }
}

type RecoveryContext = Pick<CommandContext, "storage">;

async function readRecord(file: string): Promise<ProjectMoveRecord> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MAX_PROJECT_MOVE_RECORD_BYTES)
    throw new Error("Unreadable record.");
  const record = parseRecord(await fs.readFile(file, "utf8"));
  if (!record || `${record.projectId}.json` !== path.basename(file))
    throw new Error("Unreadable record.");
  return record;
}

/**
 * Finishes or undoes the move of one record. A committed move (the project already
 * names the destination) keeps its files and finishes the history relocation. Anything
 * else is restored to the original path with its linked worktrees repaired. Throws,
 * and keeps the record, while something is left to do.
 */
async function settleRecord(context: RecoveryContext, name: string): Promise<void> {
  const dataDir = context.storage.getDataDir();
  const file = path.join(journalDir(dataDir), name);
  const record = await readRecord(file);
  const project = await context.storage.getProject(record.projectId);
  if (!project) {
    log.warn("project-move.recovery-orphaned", { projectId: record.projectId });
    await fs.rm(file, { force: true });
    return;
  }
  const atDestination = project.localPath === record.to;
  const committed = atDestination || record.committed === true;
  // The project has since gone elsewhere, and its checkout there no longer exists.
  const abandoned = committed && !atDestination && !(await inspect(record.to));
  let notes: string[] = [];
  let failure: { error: unknown } | undefined;
  if (!abandoned) {
    try {
      const journal = projectMoveJournal(dataDir, record.projectId);
      notes = await recoverProjectMoveFiles(record, committed, journal);
    } catch (error) {
      if (!committed) throw error;
      // The history is needed at the destination, whatever cleanup is left.
      failure = { error };
    }
  }
  if (atDestination) {
    for (const owner of record.sessionOwners ?? []) {
      const homes = await defaultSessionRelocationHomes(owner, context);
      await relocateAgentSessionState([record.expectedPath, record.from], record.to, homes);
    }
  }
  if (failure) throw failure.error;
  await fs.rm(file, { force: true });
  log.info("project-move.recovered", {
    projectId: record.projectId,
    outcome: committed ? "committed" : "restored",
    keptOriginal: notes.length > 0,
  });
}

/**
 * Before another move of the project, which would overwrite the record of an earlier one
 * and with it the only trace of what that one still has to clean up.
 */
export async function settleEarlierProjectMove(
  context: RecoveryContext,
  projectId: string,
): Promise<void> {
  const file = journalFile(context.storage.getDataDir(), projectId);
  if (!(await inspect(file))) return;
  await settleRecord(context, path.basename(file)).catch(earlierMoveNotFinished);
}

function earlierMoveNotFinished(error: unknown): never {
  throw new Error(
    `An earlier move of this project is not finished: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

/**
 * Before the destination of another move is checked: it can be the very folder that an
 * earlier one could not remove yet, because a prune was at work there. Only tidies up
 * after a move that is otherwise done; {@link settleEarlierProjectMove} does the rest.
 */
export async function removeEarlierMoveLeftovers(
  context: RecoveryContext,
  projectId: string,
): Promise<void> {
  const dataDir = context.storage.getDataDir();
  const file = journalFile(dataDir, projectId);
  if (!(await inspect(file))) return;
  try {
    const record = await readRecord(file);
    const project = await context.storage.getProject(projectId);
    const committed = record.committed === true || project?.localPath === record.to;
    if (!committed && !record.undone) return;
    // Gone, with the disk it is on, perhaps.
    if (committed && !(await inspect(record.to))) return;
    await recoverProjectMoveFiles(record, committed, projectMoveJournal(dataDir, projectId));
  } catch (error) {
    earlierMoveNotFinished(error);
  }
}

/**
 * Startup: settle every project folder move a previous backend left behind. A record
 * that cannot be settled stays for the next start and is logged.
 */
export async function recoverInterruptedProjectMoves(context: RecoveryContext): Promise<void> {
  const directory = journalDir(context.storage.getDataDir());
  const names = await fs.readdir(directory).catch(() => [] as string[]);
  for (const name of names) {
    const file = path.join(directory, name);
    if (name.endsWith(".tmp")) {
      await fs.rm(file, { force: true });
      continue;
    }
    if (!name.endsWith(".json")) continue;
    try {
      await settleRecord(context, name);
    } catch (error) {
      log.warn("project-move.recovery-failed", { file: name, error: formatLogError(error) });
    }
  }
}
