/**
 * The environments an open pull request belongs to: those that recorded it,
 * on this machine (`prUrl`) or another (the summary's checked `prRef`). A
 * branch name or title is never a match, and nothing is asked of GitHub.
 */
import { compareActivityTimestampsDesc } from "@orkestrator/protocol/environment-activity-order";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  boundedGitHubPullRequestRef,
  gitHubPullRequestKey,
  recordedGitHubPullRequestRef,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import {
  boundedText,
  environmentHasDeletionTombstone,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import type { Environment } from "@/types";

export interface PullRequestEnvironment {
  /** Unique across machines. */
  key: string;
  nodeId: BackendId;
  environmentId: string;
  name: string;
  /** Its machine's name, only while the window knows more than one machine. */
  machine: string | null;
  projectHome: boolean;
  lastActivityAt?: string;
  /** Why it cannot be opened now; null when it can. */
  unavailable: "deleting" | "offline" | null;
}

export interface PullRequestEnvironmentSources {
  /** This window's own machine: its full records, and what is being deleted here. */
  own: {
    nodeId: BackendId;
    machine: string | null;
    environments: readonly Environment[];
    /** Projects whose environments were read, not restored from a cache. */
    authoritativeProjectIds: ReadonlySet<string>;
    deletingEnvironments: ReadonlySet<string>;
  };
  /** Every other machine, by its summary. */
  nodes: readonly NodeSummary[];
}

/** Newest activity first; equal times keep a stable order. */
export function pullRequestEnvironments(
  pullRequest: GitHubPullRequestRef,
  { own, nodes }: PullRequestEnvironmentSources,
): PullRequestEnvironment[] {
  const key = gitHubPullRequestKey(pullRequest);
  const matches = (ref: GitHubPullRequestRef | null) =>
    ref !== null && gitHubPullRequestKey(ref) === key;

  const found: PullRequestEnvironment[] = own.environments
    .filter(
      (environment) =>
        // A cached row may name an environment that is gone.
        own.authoritativeProjectIds.has(environment.projectId) &&
        matches(recordedGitHubPullRequestRef(environment.prUrl)),
    )
    .map((environment) => ({
      key: `${own.nodeId}/${environment.id}`,
      nodeId: own.nodeId,
      environmentId: environment.id,
      name: boundedText(environment.name) || "Environment",
      machine: own.machine,
      projectHome: environment.projectHome === true,
      lastActivityAt: environment.lastActivityAt ?? environment.createdAt,
      unavailable:
        own.deletingEnvironments.has(environment.id) || environmentHasDeletionTombstone(environment)
          ? "deleting"
          : null,
    }));
  for (const node of nodes) {
    for (const environment of node.environments) {
      if (!matches(boundedGitHubPullRequestRef(environment.prRef))) continue;
      found.push({
        key: `${node.nodeId}/${environment.ref.environmentId}`,
        nodeId: node.nodeId,
        environmentId: environment.ref.environmentId,
        name: boundedText(environment.name) || "Environment",
        machine: boundedText(node.view.displayName) || "another machine",
        projectHome: environment.isProjectHome,
        lastActivityAt: environment.lastActivityAt ?? environment.createdAt,
        unavailable: !node.available ? "offline" : environment.deleting ? "deleting" : null,
      });
    }
  }
  return found.sort(
    (a, b) =>
      compareActivityTimestampsDesc(a.lastActivityAt, b.lastActivityAt) ||
      a.key.localeCompare(b.key),
  );
}

/** Why it cannot be opened, as a sentence; null when it can. */
export function unavailableReason({ unavailable, machine }: PullRequestEnvironment): string | null {
  if (unavailable === "deleting") return "It is being deleted, so it cannot be opened.";
  if (unavailable === "offline") return `${machine} is not connected, so it cannot be opened.`;
  return null;
}
