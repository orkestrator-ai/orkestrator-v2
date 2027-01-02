/**
 * A coordinator's GitHub tools (docs/architecture/coordinator.md, "GitHub"):
 * `github_read` reads any repository the GitHub credential in Settings can
 * see, and `github_write` makes small changes to the project's own
 * repository. Two tools with a `kind` rather than one per operation, because
 * every tool's schema is sent with every turn
 * (`coordinator-schema-size.test.ts`).
 *
 * `github_write` has no repository argument and its commands resolve the
 * repository from the project's stored URL, so it cannot reach another one.
 * Merges require project authorization. Repository settings and deletions are excluded.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import { describe, int, list, str, toolInput } from "../tool-schema.js";
import { isRecord, readAnnotations, toolResult } from "./tool-support.js";
import type { ControlMcpToolContext } from "./tools-shared.js";

export const GITHUB_TOOL_NAMES = ["github_read", "github_write"] as const;

const READ_KINDS = ["issues", "issue", "pulls", "pull", "runs", "run", "api"] as const;
const WRITE_KINDS = ["comment", "update", "reviewers", "rerun", "merge", "cancel-merge"] as const;

const READ_COMMANDS: Record<(typeof READ_KINDS)[number], string> = {
  issues: "list_github_repository_issues",
  issue: "get_github_repository_issue",
  pulls: "list_github_repository_pull_requests",
  pull: "get_github_repository_pull_request",
  runs: "list_github_workflow_runs",
  run: "get_github_workflow_run",
  api: "read_github_api",
};

const WRITE_COMMANDS: Record<(typeof WRITE_KINDS)[number], string> = {
  merge: "merge_coordinator_pr",
  "cancel-merge": "cancel_coordinator_merge",
  comment: "add_github_project_comment",
  update: "update_github_project_issue",
  reviewers: "request_github_project_reviewers",
  rerun: "rerun_github_project_workflow_run",
};

const names = (what: string) =>
  Schema.optionalKey(describe(list(str({ trim: true, min: 1, max: 100 }), { max: 50 }), what));
const number = Schema.optionalKey(describe(int({ min: 1 }), "Issue or pull request number."));
const actionsRun = Schema.optionalKey(describe(int({ min: 1 }), "GitHub Actions run id."));

/** Arguments a kind needs, so a missing one is refused here with the kind's name. */
function requireField(kind: string, value: unknown, field: string): void {
  if (value === undefined || value === "") {
    throw new Error(`github ${kind} needs ${field}.`);
  }
}

function dropUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

export function registerGitHubTools(server: McpServer, context: ControlMcpToolContext): void {
  const { invoke, coordinatorScope } = context;
  if (!coordinatorScope) return;
  const projectId = coordinatorScope.projectId;

  server.registerTool(
    "github_read",
    {
      title: "Read GitHub",
      description:
        "Read GitHub with the GitHub credential from Settings. kind: issues | pulls (list; state, labels, query in GitHub search syntax), issue | pull (number; pull adds checks, reviews, files), runs (Actions; branch, status), run (actionsRun; failedLogs adds unsuccessful jobs' log tails and annotations), api (JSON REST GET path or GraphQL queries). repository is owner/name, default the project's.",
      inputSchema: toolInput(
        Schema.Struct({
          kind: Schema.Literals(READ_KINDS),
          repository: Schema.optionalKey(str({ trim: true, min: 3, max: 140 })),
          number,
          actionsRun,
          state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
          labels: names("Labels to filter on."),
          query: Schema.optionalKey(str({ trim: true, min: 1, max: 500 })),
          branch: Schema.optionalKey(str({ trim: true, min: 1, max: 255 })),
          status: Schema.optionalKey(
            describe(str({ trim: true, min: 1, max: 40 }), "A run status or conclusion."),
          ),
          limit: Schema.optionalKey(int({ min: 1, max: 100 })),
          failedLogs: Schema.optionalKey(Schema.Boolean),
          path: Schema.optionalKey(
            describe(
              str({ trim: true, min: 1, max: 2_000 }),
              "REST path, e.g. /repos/o/n/releases; in the own repository also /repos/o/n/compare/a...b.",
            ),
          ),
          graphql: Schema.optionalKey(str({ trim: true, min: 1, max: 20_000 })),
          variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
      annotations: { ...readAnnotations(), openWorldHint: true },
    },
    async ({ kind, ...input }) => {
      if (kind === "issue" || kind === "pull") requireField(kind, input.number, "number");
      if (kind === "run") requireField(kind, input.actionsRun, "actionsRun");
      if (kind === "api" && !input.path && !input.graphql) {
        throw new Error("github api needs path (REST GET) or graphql (a query).");
      }
      const args =
        kind === "api"
          ? { projectId, path: input.path, graphql: input.graphql, variables: input.variables }
          : {
              projectId,
              repository: input.repository,
              number: input.number,
              runId: input.actionsRun,
              state: input.state,
              labels: input.labels ? [...input.labels] : undefined,
              query: input.query,
              branch: input.branch,
              status: input.status,
              limit: input.limit,
              failedLogs: input.failedLogs,
            };
      const result = await invoke<unknown>(READ_COMMANDS[kind], dropUndefined(args));
      if (!isRecord(result)) throw new Error("GitHub returned no answer");
      return toolResult(result);
    },
  );

  server.registerTool(
    "github_write",
    {
      title: "Change the project's GitHub repository",
      description:
        "Change the project's own GitHub repository as the Settings GitHub user. kind: merge (number, needs Authorized merge), cancel-merge (number), comment (number, body), update (number; title, body, state open|closed with optional stateReason, add/remove labels and assignees), reviewers (number; addReviewers, removeReviewers: logins or org/team), rerun (actionsRun; failedJobsOnly, default true). A partial result lists completed and failed steps. A retry repeats the change.",
      inputSchema: toolInput(
        Schema.Struct({
          kind: Schema.Literals(WRITE_KINDS),
          number,
          actionsRun,
          body: Schema.optionalKey(str({ max: 65_536 })),
          title: Schema.optionalKey(str({ trim: true, min: 1, max: 1_024 })),
          state: Schema.optionalKey(Schema.Literals(["open", "closed"])),
          stateReason: Schema.optionalKey(
            Schema.Literals(["completed", "not_planned", "reopened"]),
          ),
          addLabels: names("Labels to add."),
          removeLabels: names("Labels to remove."),
          addAssignees: names("Logins to assign."),
          removeAssignees: names("Logins to unassign."),
          addReviewers: names("Reviewers to request."),
          removeReviewers: names("Review requests to withdraw."),
          failedJobsOnly: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ kind, ...input }) => {
      const copy = (value: readonly string[] | undefined) => (value ? [...value] : undefined);
      let args: Record<string, unknown>;
      if (kind === "rerun") {
        requireField(kind, input.actionsRun, "actionsRun");
        args = { projectId, runId: input.actionsRun, failedJobsOnly: input.failedJobsOnly };
      } else {
        requireField(kind, input.number, "number");
        if (kind === "merge" || kind === "cancel-merge") {
          if (kind === "merge" && coordinatorScope.turnOrigin)
            throw new Error("Scheduled actions cannot merge pull requests.");
          const { coordinatorId, conversationId, statusTurn } = coordinatorScope;
          args = {
            scope: {
              projectId,
              coordinatorId,
              conversationId,
              // There, only what the user asked for in this turn is permitted.
              ...(statusTurn ? { statusTurn } : {}),
            },
            number: input.number,
          };
        } else if (kind === "comment") {
          requireField(kind, input.body?.trim(), "body");
          args = { projectId, number: input.number, body: input.body };
        } else if (kind === "reviewers") {
          args = {
            projectId,
            number: input.number,
            add: copy(input.addReviewers),
            remove: copy(input.removeReviewers),
          };
        } else {
          args = {
            projectId,
            number: input.number,
            title: input.title,
            body: input.body,
            state: input.state,
            stateReason: input.stateReason,
            addLabels: copy(input.addLabels),
            removeLabels: copy(input.removeLabels),
            addAssignees: copy(input.addAssignees),
            removeAssignees: copy(input.removeAssignees),
          };
        }
      }
      const result = await invoke<unknown>(WRITE_COMMANDS[kind], dropUndefined(args));
      if (!isRecord(result)) throw new Error("GitHub returned no answer");
      return toolResult(result);
    },
  );
}
