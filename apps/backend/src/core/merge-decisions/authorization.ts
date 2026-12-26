/**
 * Whether the request a merge check runs for still stands. A check may run for
 * a long time, and merging the target branch in writes to the pull request, so
 * it asks this again before every such write.
 */
import type { Environment } from "../models.js";
import type { StorageService } from "../storage/index.js";
import type { MergeOrigin } from "./record.js";

/** How long another machine's request stands without that machine asking again. */
export const REMOTE_REQUEST_MS = 15 * 60_000;

export type MergeAuthorizationStorage = Pick<
  StorageService,
  "coordinators" | "getEnvironment" | "getRepositoryConfig" | "loadConfig"
>;

/** Why nobody wants this merge any more, or null while the request stands. */
export async function withdrawnRequest(
  storage: MergeAuthorizationStorage,
  origin: MergeOrigin,
  environment: Pick<Environment, "id" | "prUrl">,
  now: number,
): Promise<string | null> {
  if ((await storage.loadConfig()).global.autoMergeRequireChecks !== false)
    return "“Require checks to pass” was turned on.";
  const current = await storage.getEnvironment(environment.id);
  if (
    !current ||
    current.deletionRequestedAt ||
    current.prUrl !== environment.prUrl ||
    current.prState !== "open"
  )
    return "The pull request is no longer open.";
  switch (origin.kind) {
    case "auto-merge":
      return current.autoMerge === true &&
        current.autoMergeEnabledAt === origin.enabledAt &&
        current.autoMergePrUrl === current.prUrl
        ? null
        : "Auto-merge was turned off.";
    case "coordinator": {
      const { authorizedMerge } = await storage.getRepositoryConfig(origin.projectId);
      const workspace = await storage.coordinators.getCoordinatorWorkspaceById(
        origin.coordinatorId,
      );
      return authorizedMerge === origin.mode &&
        workspace?.projectId === origin.projectId &&
        workspace.lifecycleState === "ready"
        ? null
        : "The coordinator may not merge here any more.";
    }
    case "remote-coordinator":
      return now - Date.parse(origin.at) <= REMOTE_REQUEST_MS
        ? null
        : "The coordinator on another machine has not asked for this merge again.";
  }
}
