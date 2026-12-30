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
  environmentDeletionFailure,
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
  unavailable: "deleting" | "delete-failed" | "offline" | null;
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

/**
 * This machine's own deletion state. A failed delete keeps its tombstone, so
 * the failure is read before it, unless this window is deleting again.
 */
function ownDeletionState(
  environment: Environment,
  deletingHere: boolean,
): "deleting" | "delete-failed" | null {
  if (deletingHere) return "deleting";
  if (environmentDeletionFailure(environment)) return "delete-failed";
  return environmentHasDeletionTombstone(environment) ? "deleting" : null;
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
      unavailable: ownDeletionState(environment, own.deletingEnvironments.has(environment.id)),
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
        unavailable: !node.available
          ? "offline"
          : environment.deleteFailure
            ? "delete-failed"
            : environment.deleting
              ? "deleting"
              : null,
      });
    }
  }
  return found.sort(
    (a, b) =>
      compareActivityTimestampsDesc(a.lastActivityAt, b.lastActivityAt) ||
      a.key.localeCompare(b.key),
  );
}

/** The unavailable states in a word or two, beside the name. */
export const UNAVAILABLE_LABELS = {
  deleting: "deleting",
  "delete-failed": "delete failed",
  offline: "offline",
} as const satisfies Record<NonNullable<PullRequestEnvironment["unavailable"]>, string>;

/**
 * What to say about an environment that is on show or cannot be opened, as
 * sentences; null for one that a click opens. One on show can be unavailable
 * too, and then says both.
 */
export function closedReason(
  { unavailable, machine }: PullRequestEnvironment,
  shown: boolean,
): string | null {
  const state =
    unavailable === "deleting"
      ? "It is being deleted"
      : unavailable === "delete-failed"
        ? "Its deletion failed"
        : unavailable === "offline"
          ? `${machine} is not connected`
          : null;
  if (shown) return `You are in this environment.${state ? ` ${state}.` : ""}`;
  return state && `${state}, so it cannot be opened.`;
}
