/**
 * Check the environment's current branch and commit against origin.
 */
import { checkPullRequestMerge } from "../pull-request-merge-preflight.js";
import type { BranchPushState } from "./context.js";
import type { GraphEnvironmentShell } from "../graph/index.js";
import type { Environment } from "../models.js";

export async function readEnvironmentBranchPushState(
  storage: { getEnvironment: (id: string) => Promise<Environment | null> },
  shell: Pick<GraphEnvironmentShell, "git" | "remoteGit">,
  environmentId: string,
): Promise<BranchPushState> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Pipeline environment no longer exists");
  return branchPushState(environment, shell);
}

async function branchPushState(
  environment: Environment,
  shell: Pick<GraphEnvironmentShell, "git" | "remoteGit">,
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
 * GitHub can still show an older PR when the new commit never got pushed.
 * Only accept that PR as published if origin actually has the local head.
 */
export async function readPublicationState(
  storage: { getEnvironment: (id: string) => Promise<Environment | null> },
  shell: Pick<GraphEnvironmentShell, "git" | "remoteGit">,
  environmentId: string,
  target: string,
  matchingPr: boolean,
): Promise<"pushed" | "conflict"> {
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Pipeline environment no longer exists");
  const { branch, head, remoteHead } = await branchPushState(environment, shell);
  if (branch !== environment.branch)
    throw new Error("The workspace branch changed during PR creation");
  if (matchingPr && head === remoteHead) return "pushed";
  const result = await checkPullRequestMerge({ shell, environment }, target, branch, head, false);
  if (result === "conflict") return result;
  if (head !== remoteHead)
    throw new Error("The PR stage ended without pushing the workspace commit. Retry the PR stage.");
  return "pushed";
}
