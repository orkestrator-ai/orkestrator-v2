/**
 * Reads of any GitHub repository and small writes to a project's own
 * (`commands-github-repository.ts` in the `pull-requests` domain; the
 * project Coordinator's GitHub tools, docs/architecture/coordinator.md,
 * "GitHub").
 *
 * A read names its project and, optionally, another repository. A write
 * resolves the repository from the project's stored URL and accepts no
 * other, so no argument can point it elsewhere.
 */
import type { AnyCommandDef, ArgsOf } from "@orkestrator/protocol/contract/command";
import {
  addGitHubProjectCommentCommand,
  getGitHubRepositoryIssueCommand,
  getGitHubRepositoryPullRequestCommand,
  getGitHubWorkflowRunCommand,
  listGitHubRepositoryIssuesCommand,
  listGitHubRepositoryPullRequestsCommand,
  listGitHubWorkflowRunsCommand,
  readGitHubApiCommand,
  requestGitHubProjectReviewersCommand,
  rerunGitHubProjectWorkflowRunCommand,
  updateGitHubProjectIssueCommand,
} from "@orkestrator/protocol/contract/domains/pull-requests";
import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import type { CommandContext } from "./context.js";
import { requireGitHubProject, requireGitHubToken } from "./helpers.js";
import { ASYNC_HANDLER } from "./registry-async-decode.js";
import type {
  CommandRegistrar,
  DefinedCommandHandler,
  RegistryDependencies,
} from "./registry-types.js";
import {
  addRepositoryComment,
  getRepositoryIssue,
  getRepositoryPullRequest,
  getWorkflowRun,
  GitHubApiError,
  listRepositoryIssues,
  listRepositoryPullRequests,
  listWorkflowRuns,
  parseGitHubRepositoryName,
  readGitHubApi,
  requestRepositoryReviewers,
  rerunWorkflowRun,
  sanitizeGitHubError,
  updateRepositoryIssue,
  type GitHubRepositoryRef,
} from "../git/index.js";

type Target = { token: string; repository: GitHubRepositoryRef };

/** GitHub's own short reason is kept: it is what says which label or user was refused. */
function gitHubFailure(error: unknown, token: string): Error {
  const message = sanitizeGitHubError(error, token);
  const detail =
    error instanceof GitHubApiError && error.detail
      ? sanitizeGitHubError(new Error(error.detail), token)
      : "";
  return new Error(detail && !message.includes(detail) ? `${message} GitHub: ${detail}` : message);
}

async function run<T>(target: Target, work: (target: Target) => Promise<T>): Promise<T> {
  try {
    return await work(target);
  } catch (error) {
    throw gitHubFailure(error, target.token);
  }
}

/** A read: the named repository, else the project's own. */
async function readTarget(
  context: CommandContext,
  projectId: string,
  repository: string | undefined,
): Promise<Target> {
  if (!repository?.trim()) return requireGitHubProject(context, projectId);
  if (!(await context.storage.getProject(projectId))) {
    throw new Error(`Project not found: ${projectId}`);
  }
  const ref = parseGitHubRepositoryName(repository);
  return { token: await requireGitHubToken(context), repository: ref };
}

/** A write: always the project's own repository. */
function writeTarget(context: CommandContext, projectId: string): Promise<Target> {
  return requireGitHubProject(context, projectId);
}

export function registerGitHubRepositoryCommands(
  registerCommand: CommandRegistrar,
  _dependencies: RegistryDependencies,
): void {
  // The access functions build open records as plain JSON (they carry more
  // keys than the schemas declare); every result is checked against its
  // command's schema in `registry-github-repository.test.ts`.
  const register = <C extends AnyCommandDef>(
    def: C,
    handler: (args: ArgsOf<C>, context: CommandContext) => Promise<unknown>,
  ) => registerCommand(def, handler as unknown as DefinedCommandHandler<C>, ASYNC_HANDLER);

  register(listGitHubRepositoryIssuesCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      listRepositoryIssues(token, repository, args),
    ),
  );
  register(listGitHubRepositoryPullRequestsCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      listRepositoryPullRequests(token, repository, args),
    ),
  );
  register(getGitHubRepositoryIssueCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      getRepositoryIssue(token, repository, args.number),
    ),
  );
  register(getGitHubRepositoryPullRequestCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      getRepositoryPullRequest(token, repository, args.number),
    ),
  );
  register(listGitHubWorkflowRunsCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      listWorkflowRuns(token, repository, args),
    ),
  );
  register(getGitHubWorkflowRunCommand, async (args, context) =>
    run(await readTarget(context, args.projectId, args.repository), ({ token, repository }) =>
      getWorkflowRun(token, repository, args.runId, args.failedLogs === true),
    ),
  );
  // Not about one repository, so a project without a GitHub remote may use it.
  // Only a comparison of commits is held to the project's own.
  register(readGitHubApiCommand, async (args, context) => {
    const project = await context.storage.getProject(args.projectId);
    if (!project) throw new Error(`Project not found: ${args.projectId}`);
    const token = await requireGitHubToken(context);
    const own = parseGitHubRepositoryRemote(project.gitUrl);
    try {
      return await readGitHubApi(token, args, undefined, own.ok ? [own.repository] : []);
    } catch (error) {
      throw gitHubFailure(error, token);
    }
  });

  register(addGitHubProjectCommentCommand, async (args, context) =>
    run(await writeTarget(context, args.projectId), ({ token, repository }) =>
      addRepositoryComment(token, repository, args.number, args.body),
    ),
  );
  register(updateGitHubProjectIssueCommand, async ({ projectId, number, ...update }, context) =>
    run(await writeTarget(context, projectId), ({ token, repository }) =>
      updateRepositoryIssue(token, repository, number, update),
    ),
  );
  register(requestGitHubProjectReviewersCommand, async (args, context) =>
    run(await writeTarget(context, args.projectId), ({ token, repository }) =>
      requestRepositoryReviewers(token, repository, args.number, args),
    ),
  );
  register(rerunGitHubProjectWorkflowRunCommand, async (args, context) =>
    run(await writeTarget(context, args.projectId), ({ token, repository }) =>
      rerunWorkflowRun(token, repository, args.runId, args.failedJobsOnly !== false),
    ),
  );
}
