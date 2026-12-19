import { homedir } from "node:os";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import type { StorageService } from "../storage/service.js";

/** Only coordinator runtimes can resolve the reserved owner. Never register
 * home as a project, a Git root or a disposable worktree. */
export async function coordinatorLocation(
  storage: Pick<StorageService, "getProject">,
  projectId: string,
): Promise<{ localPath: string | null } | null> {
  return projectId === ORKESTRATOR_WORKSPACE_ID
    ? { localPath: homedir() }
    : storage.getProject(projectId);
}
