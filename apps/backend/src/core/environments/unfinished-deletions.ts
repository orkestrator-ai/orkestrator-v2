import path from "node:path";

import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { listUnfinishedDeletionsCommand } from "@orkestrator/protocol/contract/domains/environments";
import type { CommandFailureReason } from "@orkestrator/protocol/log-vocabulary";

import type { CommandContext } from "../commands/index.js";
import { APP_VERSION } from "../constants.js";
import {
  ENVIRONMENT_CLEANUP_STEPS,
  environmentCleanupLedger,
  isEnvironmentCleanupExhausted,
  isEnvironmentCleanupRetryableByVersion,
  type EnvironmentCleanupEntry,
} from "./cleanup-ledger.js";

/**
 * Deletions the reconciler has stopped retrying, for telling the user. The
 * environment's own record is gone by then, so its sidebar row and its failed
 * deletion alert are too; the cleanup ledger is what still knows about it.
 */

export type UnfinishedDeletion = ResultOf<typeof listUnfinishedDeletionsCommand>[number];

const MAX_UNFINISHED_DELETIONS = 100;
const MAX_NAME_CHARS = 120;

/** Only what a removal or its Docker and git commands can really answer. */
const REASON_TEXT: Partial<Record<CommandFailureReason, string>> = {
  "permission-denied": "Permission denied",
  "path-in-use": "Still in use",
  "read-only-filesystem": "Read-only disk",
  "directory-not-empty": "Files are still being added",
  "path-replaced": "The folder was replaced",
  "io-error": "Disk error",
  "disk-full": "Disk full",
  "timed-out": "Took too long",
  killed: "Stopped before it finished",
  "daemon-unavailable": "Docker is unavailable",
  "volume-in-use": "Its storage is still in use",
  "network-in-use": "Its network is still in use",
};

/**
 * Why it failed. Steps run in order and later ones wait for earlier ones, so
 * the first pending step that failed is the cause.
 */
export function unfinishedDeletionReason(
  entry: Pick<EnvironmentCleanupEntry, "pending" | "failures">,
): string {
  const step = ENVIRONMENT_CLEANUP_STEPS.find(
    (candidate) => entry.pending.includes(candidate) && entry.failures?.[candidate],
  );
  const failure = step && entry.failures?.[step];
  if (!failure) return "Unknown reason";
  const text = REASON_TEXT[failure.reason];
  if (text) return text;
  // A refusal's fixed sentence reads as it is; a code or exit status does not.
  return /^[a-z]+(?: [a-z]+)+$/.test(failure.summary)
    ? failure.summary[0]!.toUpperCase() + failure.summary.slice(1)
    : `Unknown reason (${failure.summary})`;
}

function displayName(entry: EnvironmentCleanupEntry): string {
  // Entries from before names were recorded: the branch or folder carries it.
  const name =
    entry.environmentName ??
    entry.branch ??
    (entry.worktreePath ? path.basename(entry.worktreePath) : "Deleted environment");
  return Array.from(name).slice(0, MAX_NAME_CHARS).join("");
}

/** Newest first. An entry this version is about to try again is not listed. */
export async function listUnfinishedDeletions(
  context: Pick<CommandContext, "storage">,
  backendVersion: string = APP_VERSION,
): Promise<UnfinishedDeletion[]> {
  const { storage } = context;
  const entries = (await environmentCleanupLedger(storage.getDataDir()).list()).filter(
    (entry) =>
      isEnvironmentCleanupExhausted(entry) &&
      !isEnvironmentCleanupRetryableByVersion(entry, backendVersion),
  );
  if (entries.length === 0) return [];
  const [environments, projects] = await Promise.all([
    storage.loadEnvironments(),
    storage.loadProjects(),
  ]);
  // While its record exists, the deletion itself is retried and shows its own failure.
  const live = new Set(environments.map((environment) => environment.id));
  return entries
    .filter((entry) => !live.has(entry.environmentId))
    .map((entry) => {
      const project = projects.find((candidate) =>
        entry.projectId
          ? candidate.id === entry.projectId
          : !!entry.projectPath && candidate.localPath === entry.projectPath,
      );
      return {
        environmentId: entry.environmentId,
        name: displayName(entry),
        projectId: project?.id ?? null,
        projectName: project?.name ?? null,
        reason: unfinishedDeletionReason(entry),
        bytesLeft: entry.remaining?.bytes ?? null,
        bytesLeftPartial: entry.remaining?.partial ?? false,
        failedAt: entry.lastAttemptAt ?? entry.recordedAt,
      };
    })
    .sort((left, right) => right.failedAt.localeCompare(left.failedAt))
    .slice(0, MAX_UNFINISHED_DELETIONS);
}
