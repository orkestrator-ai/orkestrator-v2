/**
 * `pull-requests` commands for reading any GitHub repository the Settings
 * credential can see, and for small writes to a project's own repository
 * (docs/architecture/coordinator.md, "GitHub"). The project Coordinator's
 * GitHub tools are built on them.
 *
 * - **Reads** name the project and, optionally, `repository` as
 *   `owner/name`; without it they read the project's repository.
 * - **Writes** take no repository at all: the handler resolves the project's
 *   own repository from its stored URL, so a write cannot be pointed at
 *   another one.
 *
 * Results are bounded (lists, bodies, comments, log tails, the general read)
 * and say when they were cut short. Every command reads the GitHub
 * credential from Settings on the node that runs it; no test reaches GitHub.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { mutableArray, openRecord } from "../../model-schema.js";
import { pullRequestsDomain } from "./domain.js";

const optionalString = Schema.optionalKey(Schema.String);
const optionalStrings = Schema.optionalKey(mutableArray(Schema.String));
const optionalNumber = Schema.optionalKey(Schema.Finite);
const optionalBoolean = Schema.optionalKey(Schema.Boolean);

function oneOf<const L extends readonly [string, ...string[]]>(name: string, literals: L) {
  return Schema.Literals(literals).annotate({
    message: `Expected ${name} to be one of ${literals.join(", ")}`,
  });
}

/** A read: the project it is made for, and the repository when not the project's. */
const readTarget = {
  projectId: Schema.String,
  /** `owner/name`; the project's own repository when absent. */
  repository: optionalString,
};

const listState = Schema.optionalKey(oneOf("state", ["open", "closed", "all"]));

// --- Result shapes -------------------------------------------------------------

const UserLogin = Schema.NullOr(Schema.String);

export const GitHubRepositoryItemSummarySchema = openRecord({
  number: Schema.Finite,
  title: Schema.String,
  state: Schema.String,
  htmlUrl: Schema.String,
  author: UserLogin,
  labels: mutableArray(Schema.String),
  updatedAt: Schema.String,
});

export const GitHubRepositoryItemListSchema = openRecord({
  repository: Schema.String,
  items: mutableArray(GitHubRepositoryItemSummarySchema),
  truncated: Schema.Boolean,
});

export const GitHubRepositoryCommentSchema = openRecord({
  id: Schema.Finite,
  author: UserLogin,
  body: Schema.String,
  createdAt: Schema.String,
  htmlUrl: Schema.String,
});

export const GitHubRepositoryIssueReadSchema = openRecord({
  repository: Schema.String,
  issue: openRecord({
    number: Schema.Finite,
    title: Schema.String,
    state: Schema.String,
    htmlUrl: Schema.String,
    body: Schema.String,
    isPullRequest: Schema.Boolean,
  }),
  comments: mutableArray(GitHubRepositoryCommentSchema),
  olderComments: Schema.Finite,
  discussionTruncated: optionalBoolean,
});

const CheckAvailability = Schema.Literals(["complete", "truncated", "unavailable"]);

export const GitHubRepositoryPullRequestReadSchema = openRecord({
  repository: Schema.String,
  pullRequest: openRecord({
    number: Schema.Finite,
    title: Schema.String,
    state: Schema.String,
    htmlUrl: Schema.String,
    body: Schema.String,
    isDraft: Schema.Boolean,
    merged: Schema.Boolean,
    baseRef: Schema.String,
    headRef: Schema.String,
    headSha: Schema.String,
  }),
  checks: mutableArray(
    openRecord({
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
    }),
  ),
  checksComplete: optionalBoolean,
  checksAvailability: Schema.optionalKey(
    Schema.Struct({
      checkRuns: CheckAvailability,
      commitStatuses: CheckAvailability,
    }),
  ),
  reviews: mutableArray(
    openRecord({ author: UserLogin, state: Schema.String, submittedAt: optionalString }),
  ),
  reviewsTruncated: optionalBoolean,
  files: mutableArray(
    openRecord({
      path: Schema.String,
      status: Schema.String,
      additions: Schema.Finite,
      deletions: Schema.Finite,
    }),
  ),
  filesTruncated: Schema.Boolean,
  comments: mutableArray(GitHubRepositoryCommentSchema),
  olderComments: Schema.Finite,
  discussionTruncated: optionalBoolean,
});

export const GitHubWorkflowRunSummarySchema = openRecord({
  id: Schema.Finite,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  branch: Schema.String,
  headSha: Schema.String,
  event: Schema.String,
  htmlUrl: Schema.String,
  createdAt: Schema.String,
});

export const GitHubWorkflowRunListSchema = openRecord({
  repository: Schema.String,
  runs: mutableArray(GitHubWorkflowRunSummarySchema),
  truncated: Schema.Boolean,
});

export const GitHubWorkflowRunReadSchema = openRecord({
  repository: Schema.String,
  run: GitHubWorkflowRunSummarySchema,
  jobs: mutableArray(
    openRecord({
      id: Schema.Finite,
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      failedSteps: mutableArray(Schema.String),
      /** The end of the job's log, for failed jobs when logs were asked for. */
      logTail: Schema.optional(Schema.String),
      /**
       * The job's annotations, errors first, for failed jobs when logs were
       * asked for: why GitHub did not start it, or failures pinned to a line.
       */
      annotations: Schema.optional(
        mutableArray(openRecord({ level: Schema.String, message: Schema.String })),
      ),
      annotationsTruncated: optionalBoolean,
      annotationsUnavailable: optionalString,
    }),
  ),
  jobsTruncated: Schema.Boolean,
});

export const GitHubApiReadSchema = openRecord({
  status: Schema.Finite,
  /** The parsed response, when it fit the bound. */
  data: Schema.optional(Schema.Unknown),
  /** The start of the response as text, when it did not. */
  text: Schema.optional(Schema.String),
  truncated: Schema.Boolean,
});

const writeTarget = {
  repository: Schema.String,
  number: Schema.Finite,
  htmlUrl: Schema.String,
};

export const GitHubProjectWriteResultSchema = openRecord(writeTarget);

const writeStep = { step: Schema.String, fields: optionalStrings, values: optionalStrings };
const GitHubProjectMultiWriteResultSchema = openRecord({
  ...writeTarget,
  outcome: Schema.optionalKey(Schema.Literal("partial")),
  completed: Schema.optionalKey(mutableArray(Schema.Struct(writeStep))),
  failed: Schema.optionalKey(
    Schema.Struct({ ...writeStep, message: Schema.String, code: optionalString }),
  ),
});

export const GitHubProjectRerunResultSchema = openRecord({
  repository: Schema.String,
  runId: Schema.Finite,
  failedJobsOnly: Schema.Boolean,
});

// --- Reads -------------------------------------------------------------------------

export const listGitHubRepositoryIssuesCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "list_github_repository_issues",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    ...readTarget,
    state: listState,
    labels: optionalStrings,
    /** GitHub search syntax, added to `repo:<repository> is:issue`. */
    query: optionalString,
    limit: optionalNumber,
  }),
  result: GitHubRepositoryItemListSchema,
  critical: [],
});

export const listGitHubRepositoryPullRequestsCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "list_github_repository_pull_requests",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    ...readTarget,
    state: listState,
    labels: optionalStrings,
    /** GitHub search syntax, added to `repo:<repository> is:pr`. */
    query: optionalString,
    limit: optionalNumber,
  }),
  result: GitHubRepositoryItemListSchema,
  critical: [],
});

/** An issue or a pull request's conversation, by number, with its latest comments. */
export const getGitHubRepositoryIssueCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "get_github_repository_issue",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({ ...readTarget, number: Schema.Finite }),
  result: GitHubRepositoryIssueReadSchema,
  critical: [],
});

export const getGitHubRepositoryPullRequestCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "get_github_repository_pull_request",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({ ...readTarget, number: Schema.Finite }),
  result: GitHubRepositoryPullRequestReadSchema,
  critical: [],
});

export const listGitHubWorkflowRunsCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "list_github_workflow_runs",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    ...readTarget,
    branch: optionalString,
    /** A run status or conclusion GitHub filters on (`failure`, `in_progress`, …). */
    status: optionalString,
    limit: optionalNumber,
  }),
  result: GitHubWorkflowRunListSchema,
  critical: [],
});

export const getGitHubWorkflowRunCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "get_github_workflow_run",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    ...readTarget,
    runId: Schema.Finite,
    /** Include the end of each failed job's log. */
    failedLogs: Schema.optionalKey(Schema.Boolean),
  }),
  result: GitHubWorkflowRunReadSchema,
  critical: [],
});

/**
 * One read of GitHub's API: a REST `GET` of `path`, or a GraphQL `query`
 * (a mutation or subscription is refused). Anything the other reads do not
 * cover: releases, commits, contents, discussions, search.
 */
export const readGitHubApiCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "read_github_api",
  since: 4,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    /** A REST path on api.github.com, starting with `/`. */
    path: optionalString,
    /** A GraphQL query document. */
    graphql: optionalString,
    variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  result: GitHubApiReadSchema,
  critical: [],
});

// --- Writes, to the project's own repository only -----------------------------------

/** A comment on an issue or pull request of the project's repository. */
export const addGitHubProjectCommentCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "add_github_project_comment",
  since: 4,
  access: "workspace",
  read: false,
  args: Schema.Struct({ projectId: Schema.String, number: Schema.Finite, body: Schema.String }),
  result: GitHubProjectWriteResultSchema,
  critical: [],
});

/**
 * Change named fields of an issue or pull request of the project's
 * repository: title, body, open or closed, labels and assignees.
 */
export const updateGitHubProjectIssueCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "update_github_project_issue",
  since: 4,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    number: Schema.Finite,
    title: optionalString,
    body: optionalString,
    state: Schema.optionalKey(oneOf("state", ["open", "closed"])),
    stateReason: Schema.optionalKey(oneOf("stateReason", ["completed", "not_planned", "reopened"])),
    addLabels: optionalStrings,
    removeLabels: optionalStrings,
    addAssignees: optionalStrings,
    removeAssignees: optionalStrings,
  }),
  result: GitHubProjectMultiWriteResultSchema,
  critical: [],
});

export const requestGitHubProjectReviewersCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "request_github_project_reviewers",
  since: 4,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    number: Schema.Finite,
    add: optionalStrings,
    remove: optionalStrings,
  }),
  result: GitHubProjectMultiWriteResultSchema,
  critical: [],
});

export const rerunGitHubProjectWorkflowRunCommand = defineCommand({
  domain: pullRequestsDomain,
  name: "rerun_github_project_workflow_run",
  since: 4,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    runId: Schema.Finite,
    /** Re-run only the failed jobs (the default), or the whole run. */
    failedJobsOnly: Schema.optionalKey(Schema.Boolean),
  }),
  result: GitHubProjectRerunResultSchema,
  critical: [],
});

export const GITHUB_REPOSITORY_COMMANDS = [
  listGitHubRepositoryIssuesCommand,
  listGitHubRepositoryPullRequestsCommand,
  getGitHubRepositoryIssueCommand,
  getGitHubRepositoryPullRequestCommand,
  listGitHubWorkflowRunsCommand,
  getGitHubWorkflowRunCommand,
  readGitHubApiCommand,
  addGitHubProjectCommentCommand,
  updateGitHubProjectIssueCommand,
  requestGitHubProjectReviewersCommand,
  rerunGitHubProjectWorkflowRunCommand,
] as const;
