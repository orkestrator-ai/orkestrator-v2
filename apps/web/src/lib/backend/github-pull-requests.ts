import type {
  GitHubPullRequestComment,
  GitHubPullRequestDetail,
  GitHubPullRequestFilePatch,
  GitHubPullRequestFilePatchInput,
  GitHubPullRequestFiles,
  GitHubPullRequestInlineCommentInput,
  GitHubPullRequestLabel,
  GitHubPullRequestListFilter,
  GitHubPullRequestListResult,
  GitHubPullRequestMergeMethod,
  GitHubPullRequestMergeResult,
  GitHubPullRequestRef,
  GitHubPullRequestReviewEvent,
  GitHubPullRequestReviewThreadComment,
  GitHubPullRequestTimeline,
  GitHubPullRequestViewedState,
  GitHubRepositoryMemberOption,
} from "@orkestrator/protocol/github-pull-requests";
import type {
  GitHubCheckFixResult,
  GitHubFailedCheckLog,
  GitHubFailedChecksRerun,
} from "@orkestrator/protocol/github-pull-request-checks";
import { pullRequests } from "@/lib/node-scope/domains/pull-requests";
import { commandBackendClient, type BackendClient } from "./client";

function refArgs(ref: GitHubPullRequestRef) {
  return { owner: ref.owner, repo: ref.repo, number: ref.number };
}

/**
 * A fingerprinted pull request read (plan item 2005, PL-6a): `unchanged` when
 * the caller's copy is current, otherwise the record and, from a backend that
 * fingerprints, its fingerprint to send next time.
 */
export type GitHubPullRequestConditionalRead<T> =
  { unchanged: true; fingerprint: string } | { unchanged: false; fingerprint?: string; value: T };

type ConditionalAnswer<T> = T | { unchanged: boolean; fingerprint: string; value?: T };

function isConditionalAnswer<T>(
  answer: ConditionalAnswer<T>,
): answer is { unchanged: boolean; fingerprint: string; value?: T } {
  return (
    typeof answer === "object" &&
    answer !== null &&
    typeof (answer as { unchanged?: unknown }).unchanged === "boolean" &&
    typeof (answer as { fingerprint?: unknown }).fingerprint === "string"
  );
}

/** A backend that predates `knownFingerprint` answers the bare record. */
function conditionalRead<T>(answer: ConditionalAnswer<T>): GitHubPullRequestConditionalRead<T> {
  if (!isConditionalAnswer(answer)) return { unchanged: false, value: answer };
  if (answer.unchanged) return { unchanged: true, fingerprint: answer.fingerprint };
  if (answer.value === undefined) throw new Error("GitHub returned no pull request data.");
  return { unchanged: false, fingerprint: answer.fingerprint, value: answer.value };
}

/** A read sent without `knownFingerprint` is answered with the bare record. */
function bareRead<T>(answer: ConditionalAnswer<T>): T {
  const read = conditionalRead(answer);
  if (read.unchanged) throw new Error("GitHub returned no pull request data.");
  return read.value;
}

export type GitHubPullRequestStateAction =
  "close" | "reopen" | "ready-for-review" | "convert-to-draft";

/**
 * This file's commands on `client`'s node (plan item 3002). A scoped store or
 * service passes its own node's client; the named exports below are this
 * over the window's command scope.
 *
 * The commands are the `pull-requests` domain's (plan item 7006): each call
 * goes through the domain client (`@/lib/node-scope/domains/pull-requests`),
 * which picks the node's adapter. Version 1 decodes results with the
 * protocol schemas, whose types are the `github-pull-requests` types used
 * here; without negotiation the call is today's, answered as sent.
 */
export function createGithubPullRequestsApi(client: BackendClient) {
  const api = () => pullRequests(client);

  async function listGitHubPullRequests(
    projectId: string,
    filter: GitHubPullRequestListFilter,
    query?: string,
  ): Promise<GitHubPullRequestListResult> {
    return bareRead(
      await api().list_github_pull_requests({
        projectId,
        filter,
        ...(query?.trim() ? { query: query.trim() } : {}),
      }),
    );
  }

  /** The list, or `unchanged` when `knownFingerprint` (`""`: none held) is current. */
  async function readGitHubPullRequestList(
    projectId: string,
    filter: GitHubPullRequestListFilter,
    query: string | undefined,
    knownFingerprint: string,
  ): Promise<GitHubPullRequestConditionalRead<GitHubPullRequestListResult>> {
    return conditionalRead(
      await api().list_github_pull_requests({
        projectId,
        filter,
        ...(query?.trim() ? { query: query.trim() } : {}),
        knownFingerprint,
      }),
    );
  }

  async function getGitHubPullRequest(ref: GitHubPullRequestRef): Promise<GitHubPullRequestDetail> {
    return bareRead(await api().get_github_pull_request(refArgs(ref)));
  }

  /** The detail, or `unchanged` when `knownFingerprint` (`""`: none held) is current. */
  async function readGitHubPullRequest(
    ref: GitHubPullRequestRef,
    knownFingerprint: string,
  ): Promise<GitHubPullRequestConditionalRead<GitHubPullRequestDetail>> {
    return conditionalRead(
      await api().get_github_pull_request({ ...refArgs(ref), knownFingerprint }),
    );
  }

  async function getGitHubPullRequestTimeline(
    ref: GitHubPullRequestRef,
  ): Promise<GitHubPullRequestTimeline> {
    return api().get_github_pull_request_timeline(refArgs(ref));
  }

  async function getGitHubPullRequestFiles(
    ref: GitHubPullRequestRef,
  ): Promise<GitHubPullRequestFiles> {
    return api().get_github_pull_request_files(refArgs(ref));
  }

  /**
   * One deferred file's patch at the comparison returned by the file list.
   */
  async function getGitHubPullRequestFilePatch(
    ref: GitHubPullRequestRef,
    file: GitHubPullRequestFilePatchInput,
  ): Promise<GitHubPullRequestFilePatch> {
    return api().get_github_pull_request_file_patch({ ...refArgs(ref), ...file });
  }

  async function mergeGitHubPullRequest(
    ref: GitHubPullRequestRef,
    options: {
      method: GitHubPullRequestMergeMethod;
      deleteBranch: boolean;
      expectedHeadSha?: string;
      expectedBaseRef?: string;
      expectedTargetBranch?: string | null;
      projectId?: string;
    },
  ): Promise<GitHubPullRequestMergeResult> {
    return api().merge_github_pull_request({
      ...refArgs(ref),
      ...options,
    });
  }

  async function listGitHubRepositoryBranches({ owner, repo }: { owner: string; repo: string }) {
    return api().list_github_repository_branches({ owner, repo });
  }

  async function changeGitHubPullRequestBase(
    ref: GitHubPullRequestRef,
    expectedBaseRef: string,
    baseRef: string,
  ) {
    return api().change_github_pull_request_base({ ...refArgs(ref), expectedBaseRef, baseRef });
  }

  async function updateGitHubPullRequestState(
    ref: GitHubPullRequestRef,
    action: GitHubPullRequestStateAction,
  ): Promise<GitHubPullRequestDetail> {
    return api().update_github_pull_request_state({
      ...refArgs(ref),
      action,
    });
  }

  async function addGitHubPullRequestComment(
    ref: GitHubPullRequestRef,
    body: string,
  ): Promise<GitHubPullRequestComment> {
    return api().add_github_pull_request_comment({
      ...refArgs(ref),
      body,
    });
  }

  async function updateGitHubPullRequestComment(
    ref: GitHubPullRequestRef,
    commentId: number,
    body: string,
  ): Promise<GitHubPullRequestComment> {
    return api().update_github_pull_request_comment({
      ...refArgs(ref),
      commentId,
      body,
    });
  }

  async function submitGitHubPullRequestReview(
    ref: GitHubPullRequestRef,
    review: {
      event: GitHubPullRequestReviewEvent;
      body: string;
      commitId?: string;
      comments?: GitHubPullRequestInlineCommentInput[];
    },
  ): Promise<{ reviewId: number }> {
    return api().submit_github_pull_request_review({
      ...refArgs(ref),
      ...review,
    });
  }

  async function addGitHubPullRequestReviewComment(
    ref: GitHubPullRequestRef,
    commitId: string,
    comment: GitHubPullRequestInlineCommentInput,
  ): Promise<GitHubPullRequestReviewThreadComment> {
    return api().add_github_pull_request_review_comment({
      ...refArgs(ref),
      commitId,
      comment,
    });
  }

  async function replyGitHubPullRequestReviewThread(
    ref: GitHubPullRequestRef,
    threadId: string,
    body: string,
  ): Promise<GitHubPullRequestReviewThreadComment> {
    return api().reply_github_pull_request_review_thread({
      ...refArgs(ref),
      threadId,
      body,
    });
  }

  async function setGitHubPullRequestThreadResolved(
    ref: GitHubPullRequestRef,
    threadId: string,
    resolved: boolean,
  ): Promise<{ isResolved: boolean }> {
    return api().set_github_pull_request_thread_resolved({
      ...refArgs(ref),
      threadId,
      resolved,
    });
  }

  async function setGitHubPullRequestFileViewed(
    ref: GitHubPullRequestRef,
    path: string,
    viewed: boolean,
  ): Promise<{ viewedState: GitHubPullRequestViewedState }> {
    return api().set_github_pull_request_file_viewed({ ...refArgs(ref), path, viewed });
  }

  async function setGitHubPullRequestReviewers(
    ref: GitHubPullRequestRef,
    changes: { add: string[]; remove: string[] },
  ): Promise<GitHubPullRequestDetail> {
    return api().set_github_pull_request_reviewers({
      ...refArgs(ref),
      ...changes,
    });
  }

  async function setGitHubPullRequestLabels(
    ref: GitHubPullRequestRef,
    labels: string[],
  ): Promise<GitHubPullRequestLabel[]> {
    return api().set_github_pull_request_labels({
      ...refArgs(ref),
      labels,
    });
  }

  async function listGitHubRepositoryAssignableUsers(repository: {
    owner: string;
    repo: string;
  }): Promise<GitHubRepositoryMemberOption[]> {
    return api().list_github_repository_assignable_users({
      owner: repository.owner,
      repo: repository.repo,
    });
  }

  async function listGitHubRepositoryLabels(repository: {
    owner: string;
    repo: string;
  }): Promise<GitHubPullRequestLabel[]> {
    return api().list_github_repository_labels({
      owner: repository.owner,
      repo: repository.repo,
    });
  }

  async function changeGitHubPullRequestLabel(
    ref: GitHubPullRequestRef,
    name: string,
    present: boolean,
  ): Promise<GitHubPullRequestLabel[]> {
    return api().change_github_pull_request_label({
      ...refArgs(ref),
      name,
      present,
    });
  }

  /** The failed part of one GitHub Actions job's log, if it ran for that commit. */
  async function getGitHubFailedCheckLog(
    repository: { owner: string; repo: string },
    job: { jobId: number; runId: number; headSha: string },
  ): Promise<GitHubFailedCheckLog> {
    return api().get_github_failed_check_log({
      owner: repository.owner,
      repo: repository.repo,
      jobId: job.jobId,
      runId: job.runId,
      headSha: job.headSha,
    });
  }

  async function rerunGitHubPullRequestFailedChecks(
    ref: GitHubPullRequestRef,
  ): Promise<GitHubFailedChecksRerun> {
    return api().rerun_github_pull_request_failed_checks(refArgs(ref));
  }

  /** Starts an environment that fixes the failing checks, or finds the one that exists. */
  async function fixGitHubPullRequestChecks(
    ref: GitHubPullRequestRef,
    projectId?: string,
  ): Promise<GitHubCheckFixResult> {
    return api().fix_github_pull_request_checks({
      ...refArgs(ref),
      ...(projectId ? { projectId } : {}),
    });
  }

  return {
    listGitHubPullRequests,
    readGitHubPullRequestList,
    getGitHubPullRequest,
    readGitHubPullRequest,
    getGitHubPullRequestTimeline,
    getGitHubPullRequestFiles,
    getGitHubPullRequestFilePatch,
    mergeGitHubPullRequest,
    listGitHubRepositoryBranches,
    changeGitHubPullRequestBase,
    updateGitHubPullRequestState,
    addGitHubPullRequestComment,
    updateGitHubPullRequestComment,
    submitGitHubPullRequestReview,
    addGitHubPullRequestReviewComment,
    replyGitHubPullRequestReviewThread,
    setGitHubPullRequestThreadResolved,
    setGitHubPullRequestFileViewed,
    setGitHubPullRequestReviewers,
    setGitHubPullRequestLabels,
    listGitHubRepositoryAssignableUsers,
    listGitHubRepositoryLabels,
    changeGitHubPullRequestLabel,
    getGitHubFailedCheckLog,
    rerunGitHubPullRequestFailedChecks,
    fixGitHubPullRequestChecks,
  };
}

export type GithubPullRequestsApi = ReturnType<typeof createGithubPullRequestsApi>;

/** The window's command-scope binding (the counted shim, plan item 3002). */
export const {
  listGitHubPullRequests,
  readGitHubPullRequestList,
  getGitHubPullRequest,
  readGitHubPullRequest,
  getGitHubPullRequestTimeline,
  getGitHubPullRequestFiles,
  getGitHubPullRequestFilePatch,
  mergeGitHubPullRequest,
  listGitHubRepositoryBranches,
  changeGitHubPullRequestBase,
  updateGitHubPullRequestState,
  addGitHubPullRequestComment,
  updateGitHubPullRequestComment,
  submitGitHubPullRequestReview,
  addGitHubPullRequestReviewComment,
  replyGitHubPullRequestReviewThread,
  setGitHubPullRequestThreadResolved,
  setGitHubPullRequestFileViewed,
  setGitHubPullRequestReviewers,
  setGitHubPullRequestLabels,
  listGitHubRepositoryAssignableUsers,
  listGitHubRepositoryLabels,
  changeGitHubPullRequestLabel,
  getGitHubFailedCheckLog,
  rerunGitHubPullRequestFailedChecks,
  fixGitHubPullRequestChecks,
} = createGithubPullRequestsApi(commandBackendClient);
