/** Builds the backend's merge decision service from its live collaborators. */
import { requiredChecksMessage, readUnmetRequiredChecks } from "../git/index.js";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import {
  createContainerGhRunner,
  createGitEnvironmentCommandRunner,
  createLocalGhRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
import { readGitHubChecks } from "../commands/merge-checks.js";
import { type CommandContext, normalizeConfiguredProjectFiles } from "../commands/index.js";
import { type SetupProject, unchangedSetupFiles } from "../setup-files.js";
import type { Environment } from "../models.js";
import type { WorkspaceWriters } from "../workspace-writers.js";
import { MergeDecisionService, type MergeDecisionDependencies } from "./service.js";
import { readTargetChanges } from "./target-changes.js";
import { MergeWorkspace } from "./workspace.js";

export function createMergeDecisionService(
  context: CommandContext,
  options: {
    invoke: MergeDecisionDependencies["invoke"];
    shell: ConstructorParameters<typeof MergeWorkspace>[0];
    writers: Pick<WorkspaceWriters, "ready" | "holders">;
    /** Whether an agent turn may still write to the environment's checkout. */
    agentWorking(environmentId: string): Promise<boolean>;
    /** GitHub's answer now, past every cache. */
    readPullRequest: MergeDecisionDependencies["readPullRequest"];
    onCheckEnded(environmentId: string): void;
  },
): MergeDecisionService {
  const { prMonitor } = context.runtime;
  const setupProject = async (environment: Environment): Promise<SetupProject | null> => {
    const { projectId } = environment;
    const localPath = (await context.storage.getProject(projectId))?.localPath;
    if (!localPath) return null;
    const { filesToCopy } = await context.storage.getRepositoryConfig(projectId);
    return { localPath, filesToCopy: normalizeConfiguredProjectFiles(filesToCopy) };
  };
  return new MergeDecisionService({
    storage: context.storage,
    invoke: options.invoke,
    writeArtifact: async (environmentId, filePath, contents) => {
      const environment = await context.storage.getEnvironment(environmentId);
      if (!environment) throw new Error("The workspace to test is unavailable");
      await writeEnvironmentReviewArtifact(
        environment,
        createGitEnvironmentCommandRunner(environment, context.runtime.environments.fence),
        filePath,
        contents,
      );
    },
    workspace: new MergeWorkspace(options.shell, (environment) =>
      unchangedSetupFiles(environment, {
        git: (target, args) => options.shell.git(target, args),
        project: setupProject,
      }),
    ),
    targetChanges: (environment, input) => readTargetChanges(environment, input, context),
    // Fail closed: an unread projection counts as busy, and the check waits.
    workspaceBusy: async (environmentId) =>
      !(await options.writers.ready()) ||
      options.writers.holders(environmentId).length > 0 ||
      (await options.agentWorking(environmentId)),
    readPullRequest: options.readPullRequest,
    readChecks: async (environment, headSha) => {
      const { prUrl, environmentType, worktreePath, containerId } = environment;
      const runGh =
        environmentType === "local"
          ? worktreePath &&
            createLocalGhRunner(worktreePath, context.storage, context.runtime.gitHubCli)
          : containerId && createContainerGhRunner(containerId);
      if (!prUrl || !runGh) throw new Error("The pull request's checks cannot be read.");
      return readGitHubChecks(prUrl, runGh, headSha);
    },
    monitoredChecksPassed: (environmentId, headSha) => {
      const reading = prMonitor.announcedStates().get(environmentId);
      const checks = reading?.checkSummary;
      return (
        reading?.headSha === headSha &&
        !!checks &&
        checks.total > 0 &&
        checks.passed === checks.total
      );
    },
    monitoredHead: (environmentId) => {
      const reading = prMonitor.announcedStates().get(environmentId);
      return reading?.detectedHeadSha ?? reading?.headSha ?? null;
    },
    onMonitorChange: (listener) => prMonitor.onEvent((event) => listener(event.environmentId)),
    onCheckEnded: options.onCheckEnded,
  });
}

/**
 * Names the checks branch protection requires that failed or never ran, or
 * null. A pending one is not named: it may still pass.
 */
export async function unmetRequiredChecksMessage(
  prUrl: string,
  resolveToken: () => Promise<string | null | undefined>,
): Promise<string | null> {
  const ref = parseGitHubPullRequestLink(prUrl);
  const token = await resolveToken();
  if (!ref || !token) return null;
  // Never log a GitHub error here: it can echo the credential.
  const unmet = await readUnmetRequiredChecks(token, ref, { cache: null }).catch(() => null);
  return unmet && requiredChecksMessage({ ...unmet, pending: [] });
}
