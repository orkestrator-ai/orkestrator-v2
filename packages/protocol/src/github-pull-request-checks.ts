/**
 * Failing checks of a GitHub pull request: which ones failed, which belong to
 * GitHub Actions, and why "Fix with agent" may not be available. Shared by the
 * viewer and the backend so both answer the same way. Browser-safe.
 */
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestCheckConclusion,
  GitHubPullRequestChecksState,
  GitHubPullRequestState,
} from "./github-pull-requests.js";
import { parseGitHubRepositoryRemote } from "./github-repository.js";

const FAILING_CONCLUSIONS: ReadonlySet<GitHubPullRequestCheckConclusion> = new Set([
  "failure",
  "timed-out",
  "action-required",
  "cancelled",
]);

export function isFailingCheck(check: Pick<GitHubPullRequestCheck, "conclusion">): boolean {
  return FAILING_CONCLUSIONS.has(check.conclusion);
}

export type GitHubActionsJobLink = {
  owner: string;
  repo: string;
  runId: number;
  /** Absent when the link names only the workflow run. */
  jobId?: number;
};

function positiveId(value: string | undefined): number | undefined {
  const id = value ? Number(value) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** The workflow run and job a GitHub Actions check links to, or null for any other link. */
export function parseGitHubActionsJobLink(href: string | undefined): GitHubActionsJobLink | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host.toLowerCase() !== "github.com") return null;
  if (url.username || url.password) return null;
  const match =
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/jobs?\/(\d+))?\/?$/.exec(
      url.pathname,
    );
  const runId = positiveId(match?.[3]);
  if (!match?.[1] || !match[2] || !runId) return null;
  const jobId = positiveId(match[4]);
  return { owner: match[1], repo: match[2], runId, ...(jobId ? { jobId } : {}) };
}

/**
 * The GitHub Actions job behind a check of this repository. Checks of other CI
 * systems, whatever they link to, and links into another repository answer
 * null: they stay links.
 */
export function gitHubActionsJobOf(
  repository: { owner: string; repo: string },
  check: Pick<GitHubPullRequestCheck, "detailsUrl" | "githubActions">,
): GitHubActionsJobLink | null {
  if (!check.githubActions) return null;
  const link = parseGitHubActionsJobLink(check.detailsUrl);
  return link &&
    link.owner.toLowerCase() === repository.owner.toLowerCase() &&
    link.repo.toLowerCase() === repository.repo.toLowerCase()
    ? link
    : null;
}

/** The projects whose GitHub remote is this repository. */
export function projectsOfGitHubRepository<T extends { gitUrl: string }>(
  repository: { owner: string; repo: string },
  projects: readonly T[],
): T[] {
  const owner = repository.owner.toLowerCase();
  const repo = repository.repo.toLowerCase();
  return projects.filter((project) => {
    const parsed = parseGitHubRepositoryRemote(project.gitUrl);
    return (
      parsed.ok &&
      parsed.repository.owner.toLowerCase() === owner &&
      parsed.repository.name.toLowerCase() === repo
    );
  });
}

export type CheckFixEligibility = {
  state: GitHubPullRequestState;
  checksState: GitHubPullRequestChecksState | undefined;
  /** Undefined when the backend does not say; it then refuses a fork itself. */
  isCrossRepository: boolean | undefined;
  hasProject: boolean;
};

/** Why "Fix with agent" is disabled, or null when it can start. */
export function checkFixBlockedReason(input: CheckFixEligibility): string | null {
  if (input.state !== "open") return "This pull request is not open.";
  if (input.isCrossRepository) {
    return "This pull request comes from a fork, so an agent can't push to its branch.";
  }
  if (!input.hasProject) return "This repository isn't a project in Orkestrator.";
  if (input.checksState !== "failure") return "No checks are failing.";
  return null;
}

export type GitHubCheckAnnotation = {
  level: string;
  message: string;
  title?: string;
  path?: string;
  line?: number;
};

/** The failed part of one GitHub Actions job (`get_github_failed_check_log`). */
export type GitHubFailedCheckLog = {
  jobId: number;
  /** Empty when the job itself could not be read. */
  jobName: string;
  workflowName?: string;
  /** The job's page on GitHub, which has the full log. */
  htmlUrl: string;
  failedSteps: string[];
  annotations: GitHubCheckAnnotation[];
  /** Plain text ending at the failure; absent when it could not be read. */
  log?: string;
  /** `log` leaves out earlier lines of the failed steps. Steps that passed don't count. */
  truncated: boolean;
  /** Why there is no `log`. */
  unavailableReason?: string;
};

export type GitHubFailedChecksRerun = {
  /** Workflow runs whose failed jobs GitHub accepted for another attempt. */
  runIds: number[];
  /** The links of those runs' failed checks: the attempts the re-run replaces. */
  attempts: string[];
  failures: { runId: number; message: string }[];
};

export type GitHubCheckFixOutcome =
  /** A new environment was created and is starting. */
  | "started"
  /** This pull request commit already has a fix environment. */
  | "existing"
  /** The latest commit has no failing checks any more. */
  | "not-failing";

export type GitHubCheckFixEnvironment = { id: string; name: string };

export type GitHubCheckFixResult = {
  outcome: GitHubCheckFixOutcome;
  headSha: string;
  projectId: string;
  /** Set for `started` and `existing`. */
  environment?: GitHubCheckFixEnvironment;
  /** Other environments already working on the pull request's branch. */
  otherEnvironments: GitHubCheckFixEnvironment[];
};
