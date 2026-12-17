/**
 * Check the environment's current branch and commit against origin.
 *
 * These checks run after a pipeline turn and their errors become the
 * pipeline's error, which a Linear or GitHub build posts to its issue. Git's
 * own output (stderr with workspace paths, remote URLs, server diagnostics) is
 * therefore kept to the backend log: every Git call here goes through
 * {@link deliveryShell}, which replaces a failed command with a fixed message.
 * Messages this module and the merge preflight write themselves pass through.
 */
import { createLogger } from "@orkestrator/protocol/logger";
import { checkPullRequestMerge } from "../pull-request-merge-preflight.js";
import type { BranchPushState } from "./context.js";
import type { GraphEnvironmentShell } from "../graph/index.js";
import type { Environment } from "../models.js";
import { trackedChangesDigest } from "./pr-publication.js";

export { trackedChangesDigest } from "./pr-publication.js";

const log = createLogger("build-pipeline");

type DeliveryShell = Pick<GraphEnvironmentShell, "git" | "remoteGit">;
type EnvironmentLookup = { getEnvironment: (id: string) => Promise<Environment | null> };

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What a publication check observed, so the pipeline can tie later evidence to it. */
export interface PublicationEvidence {
  state: "pushed" | "conflict";
  branch: string;
  /** The workspace commit judged. */
  head: string;
  /** Origin's commit for the branch, or null when origin has no such branch. */
  remoteHead: string | null;
}

/** The checkout after a local conflict resolution. */
export interface LocalResolutionState {
  /** A merge, rebase, cherry-pick or revert Git still has in progress. */
  operation: "merge" | "rebase" | "cherry-pick" | "revert" | null;
  /** Index entries still at a conflict stage. */
  unmergedPaths: number;
  /** {@link trackedChangesDigest} of the tracked paths that differ from HEAD. */
  trackedChanges: string;
}

const MAX_LOGGED_ERROR = 300;

/**
 * The first meaningful line of a failed command for the backend log: no URL
 * credentials, no GitHub tokens, bounded. Kept local rather than reusing the
 * graph shell's helper, whose module loads storage and would close an import
 * cycle through this package's index.
 */
export function deliveryGitErrorLine(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error))
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, "[redacted]");
  const line =
    text
      .split("\n")
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0 && !/^command failed/i.test(entry)) ?? "";
  return line.length <= MAX_LOGGED_ERROR ? line : `${line.slice(0, MAX_LOGGED_ERROR - 1)}…`;
}

/**
 * The same shell with each failed Git command replaced by a fixed, content-free
 * error. The sanitized first line goes to the backend log only.
 */
function deliveryShell(shell: DeliveryShell): DeliveryShell {
  const failed = (step: string, error: unknown): never => {
    log.warn("delivery-git.failed", { step, error: deliveryGitErrorLine(error) });
    throw new Error(
      `Git could not ${step} for this environment. The details are in the backend log; check the environment's Git access and retry the stage.`,
    );
  };
  return {
    git: async (environment, args, options) => {
      try {
        return await shell.git(environment, args, options);
      } catch (error) {
        return failed("read the workspace", error);
      }
    },
    remoteGit: async (environment, command, args, options) => {
      try {
        return await shell.remoteGit(environment, command, args, options);
      } catch (error) {
        return failed(command === "fetch" ? "fetch from origin" : "read origin", error);
      }
    },
  };
}

export async function readEnvironmentBranchPushState(
  storage: EnvironmentLookup,
  shell: DeliveryShell,
  environmentId: string,
): Promise<BranchPushState> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Pipeline environment no longer exists");
  return branchPushState(environment, deliveryShell(shell));
}

async function branchPushState(
  environment: Environment,
  shell: DeliveryShell,
): Promise<BranchPushState> {
  const head = (await shell.git(environment, ["rev-parse", "HEAD"])).trim();
  const current = (await shell.git(environment, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  // A detached HEAD names no branch; the environment still records its own.
  const branch = current && current !== "HEAD" ? current : environment.branch;
  const output = await shell.remoteGit(environment, "ls-remote", [
    "origin",
    `refs/heads/${branch}`,
  ]);
  return { branch, head, remoteHead: output.trim().split(/\s+/)[0] || null };
}

/**
 * Whether the workspace commit can be published to `target`.
 *
 * `acceptedHead` is a commit whose publication is already settled: the head
 * GitHub reports for a matching open pull request (GitHub computes its
 * mergeability), or the commit an earlier check of this session proved
 * pushed. When the workspace and origin both still hold that commit the merge
 * check is skipped; anything else (a new local commit, a moved origin, an
 * older pull request head) is checked again from scratch.
 */
export async function readPublicationState(
  storage: EnvironmentLookup,
  shell: DeliveryShell,
  environmentId: string,
  target: string,
  acceptedHead: string | null,
): Promise<PublicationEvidence> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Pipeline environment no longer exists");
  const safe = deliveryShell(shell);
  const { branch, head, remoteHead } = await branchPushState(environment, safe);
  if (branch !== environment.branch)
    throw new Error("The workspace branch changed during PR creation");
  if (!COMMIT.test(head)) throw new Error("Expected the full workspace commit");
  const remote = remoteHead && COMMIT.test(remoteHead) ? remoteHead : null;
  const evidence = { branch, head, remoteHead: remote };
  if (acceptedHead !== null && acceptedHead === head && head === remote) {
    return { state: "pushed", ...evidence };
  }
  const result = await checkPullRequestMerge(
    { shell: safe, environment },
    target,
    branch,
    head,
    false,
  );
  if (result === "conflict") return { state: "conflict", ...evidence };
  if (head !== remote)
    throw new Error("The PR stage ended without pushing the workspace commit. Retry the PR stage.");
  return { state: "pushed", ...evidence };
}

/**
 * Parses `git status --porcelain=v1 -z --untracked-files=no`: tracked paths
 * that differ from HEAD and the number still unmerged. A rename's second
 * field (its source) is part of the same entry.
 */
export function parseTrackedStatus(output: string): { paths: string[]; unmerged: number } {
  const fields = output.split("\0");
  const paths: string[] = [];
  let unmerged = 0;
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (/^(?:DD|AU|UD|UA|DU|AA|UU)$/.test(code)) unmerged += 1;
    if (code[0] === "R" || code[0] === "C") index += 1;
  }
  return { paths, unmerged };
}

/**
 * Whether a local resolution left Git mid-operation, and which tracked paths
 * it left uncommitted. Untracked files are not reported: a resolution only
 * changes tracked content, and validation leaves untracked output behind.
 */
export async function readLocalResolutionState(
  storage: EnvironmentLookup,
  shell: DeliveryShell,
  environmentId: string,
): Promise<LocalResolutionState> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Pipeline environment no longer exists");
  const safe = deliveryShell(shell);
  // `--ignore-missing` prints only the pseudo-refs that exist, so an absent
  // operation is an empty answer rather than a failed command.
  const pending = await Promise.all(
    (
      [
        ["MERGE_HEAD", "merge"],
        ["REBASE_HEAD", "rebase"],
        ["CHERRY_PICK_HEAD", "cherry-pick"],
        ["REVERT_HEAD", "revert"],
      ] as const
    ).map(async ([ref, operation]) => {
      const output = await safe.git(environment, [
        "rev-list",
        "--ignore-missing",
        "-n",
        "1",
        ref,
        "--",
      ]);
      return output.trim() ? operation : null;
    }),
  );
  const status = parseTrackedStatus(
    await safe.git(environment, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]),
  );
  return {
    operation: pending.find((entry) => entry !== null) ?? null,
    unmergedPaths: status.unmerged,
    trackedChanges: trackedChangesDigest(status.paths),
  };
}
