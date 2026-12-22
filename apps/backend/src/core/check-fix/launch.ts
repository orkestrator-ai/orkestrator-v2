/**
 * "Fix with agent": starts an environment at a pull request's current commit
 * whose agent is told what failed (docs/architecture/github-pull-requests.md,
 * "Failing checks"). The backend owns the whole launch, so a repeated click, a
 * second window or a closed tab cannot start two for the same commit.
 *
 * The environment is linked to the pull request but keeps its own branch. That
 * branch name is what every branch delete is checked against, so the pull
 * request's branch is never one Orkestrator may delete.
 */
import { randomUUID } from "node:crypto";
import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import {
  checkFixBlockedReason,
  isFailingCheck,
  projectsOfGitHubRepository,
  type GitHubCheckFixEnvironment,
  type GitHubCheckFixResult,
} from "@orkestrator/protocol/github-pull-request-checks";
import {
  gitHubPullRequestKey,
  gitHubPullRequestUrl,
  isPullRequestBranchName,
  parseGitHubPullRequestLink,
  type GitHubPullRequestDetail,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import type { createEnvironmentCommand } from "@orkestrator/protocol/contract/domains/environments";
import type { CommandContext } from "../commands/index.js";
import { gitRefExists, resolveRemoteWorktreeStartPoint } from "../commands/files.js";
import { environmentIsDeleting } from "../commands/pr-monitor.js";
import { defaultLaunchAgent, launchEnvironmentCreateInput } from "../control-shared-actions.js";
import { getGitHubPullRequest, readFailedChecks, sanitizeGitHubError } from "../git/index.js";
import type { Environment, Project } from "../models.js";
import { buildCheckFixPrompt } from "./prompt.js";

/** Reads of a pull request whose branch keeps moving before giving up. */
const MAX_HEAD_READS = 4;

export type CheckFixHost = {
  /** The GitHub credential from Settings; throws when there is none. */
  gitHubToken: (context: CommandContext) => Promise<string>;
  createEnvironment: (
    args: ArgsOf<typeof createEnvironmentCommand>,
    context: CommandContext,
    prepare: (environment: Environment) => Promise<void>,
  ) => Promise<{ id: string; name: string; status: string }>;
  startEnvironment: (environmentId: string, context: CommandContext) => Promise<unknown>;
};

export type CheckFixRequest = { ref: GitHubPullRequestRef; projectId?: string };

const named = ({ id, name }: { id: string; name: string }): GitHubCheckFixEnvironment => ({
  id,
  name,
});

function isLinkedTo(environment: Environment, key: string): boolean {
  const linked = environment.prUrl ? parseGitHubPullRequestLink(environment.prUrl) : null;
  return linked !== null && gitHubPullRequestKey(linked) === key;
}

/** The commit the environment starts from must exist in the checkout its worktree is added to. */
async function fetchHeadCommit(
  context: CommandContext,
  localPath: string,
  detail: GitHubPullRequestDetail,
): Promise<boolean> {
  await resolveRemoteWorktreeStartPoint(localPath, detail.headRef, {
    github: { storage: context.storage, gitHubCli: context.runtime.gitHubCli },
  });
  return gitRefExists(localPath, detail.headSha);
}

async function launchSettings(context: CommandContext, project: Project) {
  const config = await context.storage.loadConfig();
  const repository = config.repositories[project.id];
  const agent = defaultLaunchAgent(
    { repository: repository?.agentSettings, global: config.global.agentSettings },
    normalizeAgentPlatforms(config.global.enabledAgentPlatforms),
  );
  if (!agent) throw new Error("No agent platform is enabled; enable one in Settings first");
  const environmentType = project.localPath
    ? (repository?.lastEnvironmentType ?? "local")
    : "containerized";
  return { agent, environmentType };
}

export async function launchCheckFix(
  { ref, projectId }: CheckFixRequest,
  context: CommandContext,
  host: CheckFixHost,
): Promise<GitHubCheckFixResult> {
  const { storage } = context;
  const projects = projectsOfGitHubRepository(ref, await storage.loadProjects());
  const project = projects.find((candidate) => candidate.id === projectId) ?? projects[0];
  const token = await host.gitHubToken(context);
  const readPullRequest = () =>
    getGitHubPullRequest(token, ref).catch((error: unknown) => {
      throw new Error(sanitizeGitHubError(error, token));
    });

  const key = gitHubPullRequestKey(ref);
  let detail = await readPullRequest();
  for (let read = 1; ; read++) {
    // `failure` stands in for the checks, which get their own outcome below.
    const blocked = checkFixBlockedReason({
      state: detail.state,
      checksState: "failure",
      isCrossRepository: detail.isCrossRepository,
      hasProject: project !== undefined,
    });
    if (blocked || !project) throw new Error(blocked ?? "Project not found");
    if (!isPullRequestBranchName(detail.headRef)) {
      throw new Error("The pull request's branch name can't be used here");
    }
    const { headSha, headRef } = detail;

    const trackedProjects = new Set(projects.map((candidate) => candidate.id));
    const environments = (await storage.loadEnvironments()).filter(
      (environment) =>
        trackedProjects.has(environment.projectId) && !environmentIsDeleting(environment),
    );
    const requestId = `pr-check-fix:${key}:${headSha}`;
    const existing = environments.find(
      ({ controlRequestId }) =>
        controlRequestId === requestId || controlRequestId?.startsWith(`${requestId}:`),
    );
    const otherEnvironments = environments
      .filter(
        (environment) =>
          environment.id !== existing?.id &&
          (environment.branch === headRef || isLinkedTo(environment, key)),
      )
      .map(named);
    if (existing) {
      // Created, but the backend stopped before its start was accepted.
      if (existing.status === "stopped" && existing.pendingAgentLaunch) {
        await host.startEnvironment(existing.id, context);
      }
      return {
        outcome: "existing",
        headSha,
        projectId: existing.projectId,
        environment: named(existing),
        otherEnvironments,
      };
    }
    if (!detail.checks.some(isFailingCheck)) {
      return { outcome: "not-failing", headSha, projectId: project.id, otherEnvironments };
    }

    const { agent, environmentType } = await launchSettings(context, project);
    const [reports, commitAvailable] = await Promise.all([
      readFailedChecks(token, ref, detail.checks),
      project.localPath && environmentType === "local"
        ? fetchHeadCommit(context, project.localPath, detail)
        : true,
    ]);

    const latest = await readPullRequest();
    if (latest.headSha !== headSha || latest.state !== "open") {
      if (read >= MAX_HEAD_READS) {
        throw new Error("The pull request keeps getting new commits. Try again in a moment.");
      }
      detail = latest;
      continue;
    }
    if (!commitAvailable) {
      throw new Error(
        "The pull request's latest commit isn't on its branch in this project's origin remote.",
      );
    }

    const input = launchEnvironmentCreateInput({
      projectId: project.id,
      name: `fix-checks-pr-${ref.number}`,
      prompt: buildCheckFixPrompt({ detail: latest, reports, otherEnvironments }),
      environmentType,
      agent,
      conversationMode: "build",
    }) as ArgsOf<typeof createEnvironmentCommand>;
    const heldByDeletion = (await storage.loadEnvironments()).some(
      ({ controlRequestId }) => controlRequestId === requestId,
    );
    const created = await host.createEnvironment(
      {
        ...input,
        controlRequestId: heldByDeletion ? `${requestId}:${randomUUID()}` : requestId,
        ...(environmentType === "local"
          ? { worktreeBaseBranch: headRef, worktreeBaseCommit: headSha }
          : { delegationBaseBranch: headRef, delegationBaseCommit: headSha }),
      },
      context,
      async (environment) => {
        environment.prUrl = gitHubPullRequestUrl(latest.ref);
        environment.prState = "open";
        environment.prBaseBranch = latest.baseRef;
        environment.hasMergeConflicts = latest.mergeability === "dirty" ? true : null;
      },
    );
    await host.startEnvironment(created.id, context);
    return {
      outcome: "started",
      headSha,
      projectId: project.id,
      environment: named(created),
      otherEnvironments,
    };
  }
}

/** {@link launchCheckFix}, with callers for the same pull request sharing one launch. */
export function createCheckFixLauncher(host: CheckFixHost) {
  const launches = new Map<string, Promise<GitHubCheckFixResult>>();
  return (request: CheckFixRequest, context: CommandContext): Promise<GitHubCheckFixResult> => {
    const key = gitHubPullRequestKey(request.ref);
    const running = launches.get(key);
    if (running) return running;
    const launch = launchCheckFix(request, context, host).finally(() => launches.delete(key));
    launches.set(key, launch);
    return launch;
  };
}
