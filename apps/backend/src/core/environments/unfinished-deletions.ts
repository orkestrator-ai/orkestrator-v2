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
  type EnvironmentCleanupFailure,
  type EnvironmentCleanupStep,
} from "./cleanup-ledger.js";

/**
 * Deletions the reconciler has stopped retrying, for telling the user. The
 * environment's own record is gone by then, so its sidebar row and its failed
 * deletion alert are too; the cleanup ledger is what still knows about it.
 */

export type UnfinishedDeletion = ResultOf<typeof listUnfinishedDeletionsCommand>[number];

const MAX_NAME_CHARS = 120;

/** Only what a removal or its Docker and git commands can really answer. */
const REASON_TEXT: Partial<Record<CommandFailureReason, string>> = {
  "permission-denied": "Permission denied",
  "path-in-use": "Still in use",
  "read-only-filesystem": "Read-only disk",
  "directory-not-empty": "The folder was not empty",
  "path-replaced": "The folder was replaced",
  "not-a-directory": "The folder was replaced",
  "path-too-long": "The path is too long",
  "operation-invalid": "The system rejected the request",
  "too-many-open-files": "Too many files are open",
  "out-of-memory": "Out of memory",
  "io-error": "Disk error",
  "disk-full": "Disk full",
  "timed-out": "Took too long",
  killed: "Stopped before it finished",
  "daemon-unavailable": "Docker is unavailable",
  "volume-in-use": "Its storage is still in use",
  "network-in-use": "Its network is still in use",
};

/** Steps that wait for another one, whose failure is then theirs too. */
const WAITS_FOR: Partial<Record<EnvironmentCleanupStep, EnvironmentCleanupStep>> = {
  volumes: "container",
  network: "container",
  "graph-runs": "worktree",
  branch: "worktree",
};

function reasonText(failure: EnvironmentCleanupFailure): string {
  // The network step refuses in its own words when Docker does not answer.
  const text =
    REASON_TEXT[failure.summary === "docker unreachable" ? "daemon-unavailable" : failure.reason];
  if (text) return text;
  // A refusal's fixed sentence reads as it is; a code or exit status does not.
  return /^[a-z]+(?: [a-z]+)+$/.test(failure.summary)
    ? failure.summary[0]!.toUpperCase() + failure.summary.slice(1)
    : `Unknown reason (${failure.summary})`;
}

/**
 * Why it failed: each cause once, in step order. A step that only waits for
 * another pending one is not a cause of its own.
 */
export function unfinishedDeletionReason(
  entry: Pick<EnvironmentCleanupEntry, "pending" | "failures">,
): string {
  const causes = new Set<string>();
  for (const step of ENVIRONMENT_CLEANUP_STEPS) {
    const failure = entry.failures?.[step];
    const awaited = WAITS_FOR[step];
    if (!failure || !entry.pending.includes(step)) continue;
    if (awaited && entry.pending.includes(awaited)) continue;
    causes.add(reasonText(failure));
  }
  return causes.size > 0 ? [...causes].join("; ") : "Unknown reason";
}

function displayName(entry: EnvironmentCleanupEntry): string {
  // Entries from before names were recorded: the branch or folder carries it.
  const name =
    entry.environmentName ??
    entry.branch ??
    (entry.worktreePath ? path.basename(entry.worktreePath) : "Deleted environment");
  return Array.from(name).slice(0, MAX_NAME_CHARS).join("");
}

/**
 * Newest first, all of them: the ledger's own bound is the limit. An entry on
 * its last attempt, or that this version is about to try again, is not listed.
 */
export async function listUnfinishedDeletions(
  context: Pick<CommandContext, "storage">,
  backendVersion: string = APP_VERSION,
): Promise<UnfinishedDeletion[]> {
  const { storage } = context;
  const ledger = environmentCleanupLedger(storage.getDataDir());
  const entries = (await ledger.list()).filter(
    (entry) =>
      isEnvironmentCleanupExhausted(entry) &&
      !ledger.isOnLastAttempt(entry.environmentId) &&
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
    .sort((left, right) => right.failedAt.localeCompare(left.failedAt));
}
