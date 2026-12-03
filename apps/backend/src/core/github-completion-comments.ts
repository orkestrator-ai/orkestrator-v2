/**
 * The completion comment of a GitHub-issue build (docs/architecture/tickets.md,
 * "Completion comments on GitHub issues").
 *
 * The build stages its ending in `github-pending-comments` before posting.
 * The queue survives restart and environment removal, and a comment that
 * could not be posted is retried with backoff until it lands.
 *
 * Posting is safe to repeat: each run's comment carries a hidden marker per
 * ending, every attempt looks for it first, and one pipeline's attempts are
 * serialized in this process and across processes sharing the data directory.
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { GitHubCompletionCommentResult } from "@orkestrator/protocol/contract/domains/pull-requests";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import {
  listGitHubIssueComments,
  postGitHubIssueComment,
  sanitizeGitHubError,
  type GitHubFetch,
  type GitHubRepositoryRef,
} from "./git/index.js";
import type { IntegrationLocks } from "./integration-locks.js";
import {
  LinearDrainLoop,
  linearWriteRetryDelay,
  raceAbort,
  type LinearDrainClock,
} from "./linear-write-drain.js";
import type {
  GitHubCommentOutcome,
  GitHubCommentsStorage,
  GitHubPendingComment,
  KanbanStorage,
} from "./storage/index.js";

const log = createLogger("build-pipeline");

/** A direct attempt gets a head start; the posting lock still serializes later attempts. */
const GITHUB_DIRECT_HOLD_MS = 60_000;
const GITHUB_DRAIN_BATCH_SIZE = 25;

export type GitHubCommentTarget = { token: string; repository: GitHubRepositoryRef };
/** The project's repository and this machine's GitHub credential; throws when either is missing. */
export type GitHubCommentTargetResolver = (projectId: string) => Promise<GitHubCommentTarget>;

type CompletionRecordStorage = {
  kanban: Pick<
    KanbanStorage,
    "getGitHubCompletionComment" | "saveGitHubCompletionComment" | "withGitHubCompletionCommentLock"
  >;
};

export interface GitHubCommentsQueueStorage extends CompletionRecordStorage {
  getProject(projectId: string): Promise<{ id: string } | null>;
  githubComments: Pick<
    GitHubCommentsStorage,
    | "listGitHubPendingComments"
    | "hasGitHubPendingComment"
    | "enqueueGitHubPendingComment"
    | "deferGitHubPendingComment"
    | "finishGitHubPendingComment"
  >;
}

export type GitHubCompletionCommentInput = {
  pipelineId: string;
  projectId: string;
  repositoryOwner: string;
  repositoryName: string;
  issueNumber: number;
  body: string;
  /** Absent from a caller that predates comments per ending: any posted comment counts. */
  outcome?: GitHubCommentOutcome;
};

export type GitHubCommentPosted = {
  pipelineId: string;
  outcome: GitHubCommentOutcome;
  commentId: string;
  postedAt?: string;
};

/**
 * The hidden marker that makes a run's comment findable, so it is posted once.
 * A completed run has its own: a build that failed, was retried and then
 * completed already left a failure comment under the plain marker.
 */
export function githubCompletionMarker(pipelineId: string, outcome?: GitHubCommentOutcome): string {
  return `<!-- orkestrator-github-run:${pipelineId}${outcome === "complete" ? ":complete" : ""} -->`;
}

/** Whether `body` is this ending's comment, including a completion posted before per-ending markers. */
function isEndingComment(
  body: string,
  pipelineId: string,
  outcome: GitHubCommentOutcome | undefined,
): boolean {
  if (body.includes(githubCompletionMarker(pipelineId, "complete"))) {
    return outcome !== "failed";
  }
  if (!body.includes(githubCompletionMarker(pipelineId))) return false;
  if (outcome === undefined) return true;
  const legacyCompletion = body.trimStart().startsWith("✅ Orkestrator build completed");
  return legacyCompletion ? outcome === "complete" : outcome === "failed";
}

/** `fetch` that also stops when `signal` aborts (GitHub requests carry their own timeout too). */
function abortableFetch(signal: AbortSignal | undefined): GitHubFetch | undefined {
  if (!signal) return undefined;
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    globalThis.fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    })) as GitHubFetch;
}

/**
 * Posts a run's comment on its GitHub issue and records it, unless this
 * ending's comment is already recorded or already on the issue. Serialized
 * per pipeline in this process and across processes sharing the data
 * directory. `beforePost` runs just before the comment is created and may
 * refuse it by throwing.
 */
export function postRecordedGitHubCompletionComment(
  storage: CompletionRecordStorage,
  locks: Pick<IntegrationLocks, "withGitHubCompletionComment">,
  resolveTarget: GitHubCommentTargetResolver,
  input: GitHubCompletionCommentInput,
  options: { signal?: AbortSignal; beforePost?: () => Promise<void> } = {},
): Promise<GitHubCompletionCommentResult> {
  const { pipelineId, projectId, issueNumber, outcome } = input;
  const owner = input.repositoryOwner.trim();
  const name = input.repositoryName.trim();
  const commentBody = input.body.trim();
  if (!commentBody) return Promise.reject(new Error("Completion comment cannot be empty"));
  const { signal, beforePost } = options;
  return locks.withGitHubCompletionComment(pipelineId, () =>
    storage.kanban.withGitHubCompletionCommentLock(pipelineId, async () => {
      signal?.throwIfAborted();
      const target = await resolveTarget(projectId);
      if (
        target.repository.owner.toLowerCase() !== owner.toLowerCase() ||
        target.repository.name.toLowerCase() !== name.toLowerCase()
      ) {
        throw new Error(
          `GitHub pipeline repository does not match the selected project (${target.repository.owner}/${target.repository.name}).`,
        );
      }
      const existing = await storage.kanban.getGitHubCompletionComment(pipelineId, outcome);
      // A failed run's comment says nothing about the completion that followed it.
      if (
        existing?.status === "posted" &&
        existing.commentId &&
        (outcome === undefined || existing.outcome === outcome)
      ) {
        return {
          status: "already-posted",
          commentId: existing.commentId,
          postedAt: existing.postedAt,
        };
      }

      const { token, repository } = target;
      const fetchImpl = abortableFetch(signal);
      const ending = outcome ? { outcome } : {};
      const record = {
        pipelineId,
        repositoryOwner: repository.owner,
        repositoryName: repository.name,
        issueNumber,
        ...ending,
      };
      try {
        // Always scan before posting. This recovers the case where GitHub
        // accepted a previous request but the response or local persistence
        // failed, and makes explicit retries safe.
        const comments = await listGitHubIssueComments(token, repository, issueNumber, fetchImpl);
        const matchingComment = comments.find((comment) =>
          isEndingComment(comment.body, pipelineId, outcome),
        );
        if (matchingComment) {
          const commentId = String(matchingComment.id);
          const detectedCompletion =
            matchingComment.body.includes(githubCompletionMarker(pipelineId, "complete")) ||
            matchingComment.body.trimStart().startsWith("✅ Orkestrator build completed");
          await storage.kanban.saveGitHubCompletionComment({
            ...record,
            ...(outcome === undefined && detectedCompletion ? { outcome: "complete" } : {}),
            status: "posted",
            commentId,
            postedAt: matchingComment.createdAt,
          });
          return { status: "already-posted", commentId, postedAt: matchingComment.createdAt };
        }

        if (beforePost) await beforePost();
        signal?.throwIfAborted();
        const comment = await postGitHubIssueComment(
          token,
          repository,
          issueNumber,
          `${commentBody}\n\n${githubCompletionMarker(pipelineId, outcome)}`,
          fetchImpl,
        );
        const commentId = String(comment.id);
        await storage.kanban.saveGitHubCompletionComment({
          ...record,
          status: "posted",
          commentId,
          postedAt: comment.createdAt,
        });
        return { status: "posted", commentId, postedAt: comment.createdAt };
      } catch (error) {
        const message = sanitizeGitHubError(error, token);
        // Keep any posted receipt intact when reporting a failed attempt.
        if (existing?.status !== "posted") {
          await storage.kanban.saveGitHubCompletionComment({
            ...record,
            status: "failed",
            error: message,
          });
        }
        throw new Error(message);
      }
    }),
  );
}

/**
 * One backend's queue of unposted GitHub completion comments and its drain
 * timer. Owned by `BackendRuntime` as `githubCompletionComments`;
 * `shutdown()` stops it.
 */
export class GitHubCompletionComments {
  private storage: GitHubCommentsQueueStorage | null = null;
  private resolveTarget: GitHubCommentTargetResolver | null = null;
  private readonly stop = new AbortController();
  private readonly loop: LinearDrainLoop;
  private posted: ((comment: GitHubCommentPosted) => Promise<void>) | null = null;

  constructor(
    private readonly locks: Pick<IntegrationLocks, "withGitHubCompletionComment">,
    clock: LinearDrainClock = {},
  ) {
    this.loop = new LinearDrainLoop(
      () => this.drain(),
      (error) => log.warn("github-comment.queue-failed", { error: formatLogError(error) }),
      clock,
    );
  }

  /** Restarts the drain for comments an earlier process left queued. */
  start(storage: GitHubCommentsQueueStorage, resolveTarget: GitHubCommentTargetResolver): void {
    this.attach(storage, resolveTarget);
    this.loop.request();
  }

  /** Told of each comment posted from the queue, so the pipeline can show it. */
  onPosted(listener: (comment: GitHubCommentPosted) => Promise<void>): void {
    this.posted = listener;
  }

  /**
   * Queues the ending, then posts it now. On failure the ending stays queued
   * and is retried with backoff. The caller acknowledges success after
   * the pipeline records the delivery.
   */
  async submit(
    storage: GitHubCommentsQueueStorage,
    resolveTarget: GitHubCommentTargetResolver,
    pipeline: Pick<BuildPipeline, "id" | "projectId" | "source" | "backendRevision">,
    ending: { outcome: GitHubCommentOutcome; body: string },
  ): Promise<GitHubCompletionCommentResult & { acknowledge: () => void }> {
    const record = await this.enqueue(
      storage,
      resolveTarget,
      pipeline,
      ending,
      this.loop.now() + GITHUB_DIRECT_HOLD_MS,
      true,
    );
    if (!record) throw new Error("The GitHub completion comment could not be queued");
    try {
      if (record.revision !== pipeline.backendRevision || record.outcome !== ending.outcome) {
        throw new Error("A later ending's completion comment is already queued for this build.");
      }
      try {
        const result = await this.attempt(storage, resolveTarget, record);
        return {
          ...result,
          acknowledge: () => {
            storage.githubComments.finishGitHubPendingComment(record);
          },
        };
      } catch (error) {
        const { reason } = this.defer(storage, record, error);
        throw new Error(
          `${reason.replace(/[.\s]+$/, "")}. The comment is queued and will be retried.`,
        );
      }
    } finally {
      this.loop.request();
    }
  }

  /** Queues a retained ending without resetting backoff for the same outcome. */
  async restore(
    storage: GitHubCommentsQueueStorage,
    resolveTarget: GitHubCommentTargetResolver,
    pipeline: Pick<BuildPipeline, "id" | "projectId" | "source" | "backendRevision">,
    ending: { outcome: GitHubCommentOutcome; body: string },
  ): Promise<void> {
    await this.enqueue(storage, resolveTarget, pipeline, ending, this.loop.now(), false);
    this.loop.request();
  }

  requestDrain(): void {
    if (this.storage) this.loop.request();
  }

  shutdown(): void {
    this.stop.abort(new Error("GitHub completion comment queue stopped"));
    this.loop.stop("GitHub completion comment queue stopped");
  }

  async idle(): Promise<void> {
    while (this.loop.running) await this.loop.running;
  }

  private attach(
    storage: GitHubCommentsQueueStorage,
    resolveTarget: GitHubCommentTargetResolver,
  ): void {
    this.storage = storage;
    this.resolveTarget = resolveTarget;
  }

  private async enqueue(
    storage: GitHubCommentsQueueStorage,
    resolveTarget: GitHubCommentTargetResolver,
    pipeline: Pick<BuildPipeline, "id" | "projectId" | "source" | "backendRevision">,
    ending: { outcome: GitHubCommentOutcome; body: string },
    dueAt: number,
    reschedule: boolean,
  ): Promise<GitHubPendingComment | null> {
    if (this.loop.closed || pipeline.source?.type !== "github") return null;
    const source = pipeline.source;
    if (!(await storage.getProject(pipeline.projectId)) || this.loop.closed) return null;
    this.attach(storage, resolveTarget);
    return storage.githubComments.enqueueGitHubPendingComment(
      {
        pipelineId: pipeline.id,
        revision: pipeline.backendRevision,
        projectId: pipeline.projectId,
        repositoryOwner: source.repositoryOwner,
        repositoryName: source.repositoryName,
        issueNumber: source.issueNumber,
        outcome: ending.outcome,
        body: ending.body,
      },
      new Date(dueAt),
      new Date(this.loop.now()),
      reschedule,
    );
  }

  private async drain(): Promise<number> {
    const storage = this.storage;
    const resolveTarget = this.resolveTarget;
    if (!storage || !resolveTarget) return Number.POSITIVE_INFINITY;
    const now = this.loop.now();
    const pending = await storage.githubComments.listGitHubPendingComments();
    const batch: GitHubPendingComment[] = [];
    let nextDue = Number.POSITIVE_INFINITY;
    for (const entry of pending) {
      const due = Date.parse(entry.nextAttemptAt);
      if (due <= now && batch.length < GITHUB_DRAIN_BATCH_SIZE) batch.push(entry);
      else nextDue = Math.min(nextDue, due);
    }
    for (const record of batch) {
      if (this.loop.closed) return Number.POSITIVE_INFINITY;
      if (!storage.githubComments.hasGitHubPendingComment(record)) continue;
      // A removed project's comment is never posted.
      if (!(await storage.getProject(record.projectId))) {
        storage.githubComments.finishGitHubPendingComment(record);
        continue;
      }
      let result: GitHubCompletionCommentResult;
      try {
        result = await this.attempt(storage, resolveTarget, record);
      } catch (error) {
        if (!this.loop.closed) {
          nextDue = Math.min(nextDue, this.defer(storage, record, error).retryAt);
        }
        continue;
      }
      try {
        await this.posted?.({
          pipelineId: record.pipelineId,
          outcome: record.outcome,
          commentId: result.commentId,
          ...(result.postedAt ? { postedAt: result.postedAt } : {}),
        });
      } catch (error) {
        // Posted; the next attempt finds the comment and tells the pipeline again.
        log.warn("github-comment.status-failed", {
          pipelineId: record.pipelineId,
          error: formatLogError(error),
        });
        if (!this.loop.closed) {
          nextDue = Math.min(nextDue, this.defer(storage, record, error).retryAt);
        }
        continue;
      }
      storage.githubComments.finishGitHubPendingComment(record);
    }
    return nextDue;
  }

  private attempt(
    storage: GitHubCommentsQueueStorage,
    resolveTarget: GitHubCommentTargetResolver,
    record: GitHubPendingComment,
  ): Promise<GitHubCompletionCommentResult> {
    // Each GitHub request has its own deadline. Keep the scan and POST under
    // the same lock, with shutdown cancellation across pages.
    return raceAbort(
      (signal) =>
        postRecordedGitHubCompletionComment(storage, this.locks, resolveTarget, record, {
          signal,
          beforePost: async () => {
            if (!storage.githubComments.hasGitHubPendingComment(record)) {
              throw new Error("The GitHub completion comment is no longer queued.");
            }
          },
        }),
      this.stop.signal,
    );
  }

  private defer(
    storage: GitHubCommentsQueueStorage,
    record: GitHubPendingComment,
    error: unknown,
  ): { reason: string; retryAt: number } {
    const reason = sanitizeGitHubError(error);
    const attempts = record.attempts + 1;
    const delay = linearWriteRetryDelay(attempts);
    const retryAt = this.loop.now() + delay;
    storage.githubComments.deferGitHubPendingComment(record, {
      error: reason,
      nextAttemptAt: new Date(retryAt),
    });
    log.warn("github-comment.failed", {
      pipelineId: record.pipelineId,
      attempts,
      retryInMs: delay,
    });
    return { reason, retryAt };
  }
}
