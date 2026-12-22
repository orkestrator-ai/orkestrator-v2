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
import {
  getGitHubPullRequest,
  readFailedChecks,
  sanitizeGitHubError,
  unreadableChecksError,
} from "../git/index.js";
import type { Environment, Project } from "../models.js";
import { buildCheckFixPrompt } from "./prompt.js";

/** Reads of a pull request whose commit or checks keep changing before giving up. */
const MAX_READS = 4;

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

/** Which attempts failed. A re-run replaces an attempt's link, a pass removes it. */
function failingAttempts(detail: GitHubPullRequestDetail): string {
  return JSON.stringify(
    detail.checks
      .filter(isFailingCheck)
      .map(({ name, context, conclusion, detailsUrl }) =>
        JSON.stringify([name, context, conclusion, detailsUrl]),
      )
      .sort(),
  );
}

/**
 * Whether the environment's start or setup failed before its agent got the
 * first message. Failing clears the launch, so starting the environment again
 * would leave it without an agent. Any agent session means it was put to use.
 */
async function failedBeforeAgent(
  environment: Environment,
  { storage }: CommandContext,
): Promise<boolean> {
  if (environment.status !== "error" || environment.pendingAgentLaunch) return false;
  const sessions = await storage.listNativeAgentSessions();
  return !sessions.some((session) => session.environmentId === environment.id);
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
  const requested = projects.find((candidate) => candidate.id === projectId) ?? projects[0];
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
      hasProject: requested !== undefined,
    });
    if (blocked || !requested) throw new Error(blocked ?? "Project not found");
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
    const asExisting = (environment: Environment): GitHubCheckFixResult => ({
      outcome: "existing",
      headSha,
      projectId: environment.projectId,
      environment: named(environment),
      otherEnvironments,
    });
    const retried = existing && (await failedBeforeAgent(existing, context)) ? existing : undefined;
    if (existing && !retried) {
      // Created, but the backend stopped before its start was accepted.
      if (
        existing.pendingAgentLaunch &&
        (existing.status === "stopped" || existing.status === "error")
      ) {
        await host.startEnvironment(existing.id, context);
      }
      return asExisting(existing);
    }
    const project = projects.find((candidate) => candidate.id === retried?.projectId) ?? requested;
    if (!detail.checks.some(isFailingCheck)) {
      if (detail.checksUnreadable) throw unreadableChecksError();
      return { outcome: "not-failing", headSha, projectId: project.id, otherEnvironments };
    }

    const settings = await launchSettings(context, project);
    const { agent } = settings;
    const environmentType = retried?.environmentType ?? settings.environmentType;
    const [reports, commitAvailable] = await Promise.all([
      readFailedChecks(token, ref, headSha, detail.checks),
      project.localPath && environmentType === "local"
        ? fetchHeadCommit(context, project.localPath, detail)
        : true,
    ]);

    const latest = await readPullRequest();
    // The reports are only true of the attempts they were read from.
    if (
      latest.headSha !== headSha ||
      latest.state !== "open" ||
      failingAttempts(latest) !== failingAttempts(detail)
    ) {
      if (read >= MAX_READS) {
        throw new Error(
          "The pull request's commits or checks keep changing. Try again in a moment.",
        );
      }
      detail = latest;
      continue;
    }
    if (!commitAvailable) {
      throw new Error(
        "The pull request's latest commit isn't on its branch in this project's origin remote.",
      );
    }

    const prompt = buildCheckFixPrompt({ detail: latest, reports, otherEnvironments });
    if (retried) {
      // One environment per commit: start the failed one again with today's failures.
      const armed = await storage.updateEnvironment(
        retried.id,
        { initialPrompt: prompt, pendingAgentLaunch: true, initialConversationMode: "build" },
        (current) => current.status === "error" && !current.pendingAgentLaunch,
      );
      // Someone started it by hand meanwhile.
      if (!armed.pendingAgentLaunch) return asExisting(armed);
      await host.startEnvironment(armed.id, context);
      return { ...asExisting(armed), outcome: "started" };
    }

    const input = launchEnvironmentCreateInput({
      projectId: project.id,
      name: `fix-checks-pr-${ref.number}`,
      prompt,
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

/**
 * {@link launchCheckFix}, one at a time per pull request. A caller for the same
 * project, or for no particular one, shares the running launch. A caller for
 * another project waits and then asks for itself, so it hears which project has
 * the environment instead of getting an answer to someone else's request.
 */
export function createCheckFixLauncher(host: CheckFixHost) {
  type Launch = { projectId: string | undefined; result: Promise<GitHubCheckFixResult> };
  const launches = new Map<string, Launch>();
  return (request: CheckFixRequest, context: CommandContext): Promise<GitHubCheckFixResult> => {
    const key = gitHubPullRequestKey(request.ref);
    const running = launches.get(key);
    if (running && (!request.projectId || request.projectId === running.projectId)) {
      return running.result;
    }
    const start = () => launchCheckFix(request, context, host);
    const launch: Launch = {
      projectId: request.projectId,
      result: (running ? running.result.then(start, start) : start()).finally(() => {
        if (launches.get(key) === launch) launches.delete(key);
      }),
    };
    launches.set(key, launch);
    return launch.result;
  };
}
