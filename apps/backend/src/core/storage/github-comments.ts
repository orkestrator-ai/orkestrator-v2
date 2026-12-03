/**
 * Completion comments still owed to GitHub issues whose build ended
 * (`github-completion-comments.ts`; docs/architecture/tickets.md,
 * "Completion comments on GitHub issues"). One entry per pipeline holding its
 * latest ending, kept until the comment is posted and the pipeline told, so
 * it survives a restart and the removal of the build's environment. Project
 * removal deletes its entries. Nothing here holds a credential.
 */
import type { StorageContext } from "./context.js";
import { isRecord } from "./shared-core.js";

/** How a run ended, as its GitHub comment says it. */
export type GitHubCommentOutcome = "complete" | "failed";

export type GitHubPendingComment = {
  pipelineId: string;
  projectId: string;
  repositoryOwner: string;
  repositoryName: string;
  issueNumber: number;
  outcome: GitHubCommentOutcome;
  body: string;
  attempts: number;
  createdAt: string;
  nextAttemptAt: string;
  lastError?: string;
};

export type GitHubPendingCommentInput = Pick<
  GitHubPendingComment,
  | "pipelineId"
  | "projectId"
  | "repositoryOwner"
  | "repositoryName"
  | "issueNumber"
  | "outcome"
  | "body"
>;

/** Comments waiting to be posted; a further one is refused, never an older one dropped. */
export const MAX_GITHUB_PENDING_COMMENTS = 500;
/** The longest queued comment; a longer one is cut (GitHub's own limit is 65,536). */
export const MAX_GITHUB_COMMENT_BODY = 20_000;
/** The longest stored failure reason. */
const MAX_GITHUB_WRITE_ERROR = 400;
const MAX_FIELD_LENGTH = 400;

function boundedString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH
    ? value
    : undefined;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function parseGitHubPendingComment(value: unknown): GitHubPendingComment | null {
  if (!isRecord(value)) return null;
  const pipelineId = boundedString(value.pipelineId);
  const projectId = boundedString(value.projectId);
  const repositoryOwner = boundedString(value.repositoryOwner);
  const repositoryName = boundedString(value.repositoryName);
  if (!pipelineId || !projectId || !repositoryOwner || !repositoryName) return null;
  const issueNumber = value.issueNumber;
  if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    return null;
  }
  if (value.outcome !== "complete" && value.outcome !== "failed") return null;
  if (typeof value.body !== "string" || !value.body.trim()) return null;
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.nextAttemptAt)) return null;
  const record: GitHubPendingComment = {
    pipelineId,
    projectId,
    repositoryOwner,
    repositoryName,
    issueNumber,
    outcome: value.outcome,
    body: value.body.slice(0, MAX_GITHUB_COMMENT_BODY),
    attempts:
      typeof value.attempts === "number" && Number.isInteger(value.attempts) && value.attempts >= 0
        ? value.attempts
        : 0,
    createdAt: value.createdAt,
    nextAttemptAt: value.nextAttemptAt,
  };
  const lastError = boundedString(value.lastError);
  if (lastError) record.lastError = lastError;
  return record;
}

export class GitHubCommentsRepository {
  constructor(private readonly context: StorageContext) {}

  private pendingCommentsFile(): string {
    return this.context.file("github-pending-comments.json");
  }

  /** Completion comments still to be posted. */
  async listGitHubPendingComments(): Promise<GitHubPendingComment[]> {
    const records = await this.context.loadJson<unknown[]>(this.pendingCommentsFile(), () => []);
    return (Array.isArray(records) ? records : [])
      .map(parseGitHubPendingComment)
      .filter((record): record is GitHubPendingComment => record !== null);
  }

  /**
   * Queues a build's ending, due at `nextAttemptAt`. A completion replaces a
   * queued failure; a failure never replaces a queued completion. The same
   * ending again keeps its attempts but takes the new text and due time when
   * `reschedule` is set (a direct attempt is about to run). Answers the entry
   * now queued for the pipeline, or `full`.
   */
  enqueueGitHubPendingComment(
    input: GitHubPendingCommentInput,
    nextAttemptAt: Date,
    now: Date = new Date(),
    reschedule = true,
  ): GitHubPendingComment | "full" {
    const record = parseGitHubPendingComment({
      ...input,
      attempts: 0,
      createdAt: now.toISOString(),
      nextAttemptAt: nextAttemptAt.toISOString(),
    });
    if (!record) throw new Error("Expected a GitHub issue, pipeline, project and comment.");
    return this.context.updateStore(
      this.pendingCommentsFile(),
      (): unknown[] => [],
      (records) => {
        const index = records.findIndex(
          (entry) => isRecord(entry) && entry.pipelineId === record.pipelineId,
        );
        const previous = index >= 0 ? parseGitHubPendingComment(records[index]) : null;
        if (previous && previous.outcome === "complete" && record.outcome === "failed") {
          return previous;
        }
        if (previous && previous.outcome === record.outcome) {
          if (!reschedule) return previous;
          previous.body = record.body;
          previous.nextAttemptAt = record.nextAttemptAt;
          records[index] = previous;
          return previous;
        }
        if (index >= 0) {
          records[index] = record;
        } else {
          if (records.length >= MAX_GITHUB_PENDING_COMMENTS) return "full";
          records.push(record);
        }
        return record;
      },
    );
  }

  /** A failed attempt: counted, with its reason and the next due time. */
  deferGitHubPendingComment(
    pipelineId: string,
    outcome: GitHubCommentOutcome,
    failure: { error: string; nextAttemptAt: Date },
  ): boolean {
    return this.updatePendingComment(pipelineId, outcome, (record) => {
      record.attempts += 1;
      record.lastError = failure.error.slice(0, MAX_GITHUB_WRITE_ERROR) || "GitHub failed";
      record.nextAttemptAt = failure.nextAttemptAt.toISOString();
      return true;
    });
  }

  /** The comment is on the issue and the pipeline was told: the entry is done. */
  finishGitHubPendingComment(pipelineId: string, outcome: GitHubCommentOutcome): boolean {
    return this.updatePendingComment(pipelineId, outcome, () => "remove");
  }

  private updatePendingComment(
    pipelineId: string,
    outcome: GitHubCommentOutcome,
    change: (record: GitHubPendingComment) => boolean | "remove",
  ): boolean {
    return this.context.updateStore(
      this.pendingCommentsFile(),
      (): unknown[] => [],
      (records) => {
        const index = records.findIndex(
          (entry) =>
            isRecord(entry) && entry.pipelineId === pipelineId && entry.outcome === outcome,
        );
        const record = index >= 0 ? parseGitHubPendingComment(records[index]) : null;
        if (!record) return false;
        const changed = change(record);
        if (changed === "remove") records.splice(index, 1);
        else if (changed) records[index] = record;
        return Boolean(changed);
      },
    );
  }

  /** A removed project's comments are never posted: their text goes with it. */
  async deleteGitHubPendingCommentsForProject(projectId: string): Promise<number> {
    // A read first, so a project with none writes nothing.
    const pending = await this.listGitHubPendingComments();
    if (!pending.some((record) => record.projectId === projectId)) return 0;
    const removed = this.context.updateStore(
      this.pendingCommentsFile(),
      (): unknown[] => [],
      (records) => {
        const kept = records.filter((entry) => !(isRecord(entry) && entry.projectId === projectId));
        const count = records.length - kept.length;
        if (count > 0) records.splice(0, records.length, ...kept);
        return count;
      },
      { sensitive: true },
    );
    if (removed) this.context.scrubDeletedDatabaseContent();
    return removed;
  }
}

/** The pending GitHub comment queue, reached as `storage.githubComments`. */
export type GitHubCommentsStorage = Pick<
  GitHubCommentsRepository,
  | "listGitHubPendingComments"
  | "enqueueGitHubPendingComment"
  | "deferGitHubPendingComment"
  | "finishGitHubPendingComment"
  | "deleteGitHubPendingCommentsForProject"
>;
