/**
 * The backend command registry (`createCommandRegistry`).
 *
 * New commands are defined with `defineCommand` in `packages/protocol` and
 * registered as `register(def, handler)`; the number of string-registered
 * commands only falls (`mise run contract:check`). Rules for domains,
 * versions, critical fields and the manifest:
 * docs/architecture/version-compatibility.md#domain-contracts.
 */
import { registerChangeCommands } from "./registry-changes.js";
import { registerDiffBaseCommands } from "./registry-diff-base.js";
import { registerGraphTemplateCommands } from "./registry-graphs.js";
import { registerGraphLaunchCommands } from "./registry-graph-launch.js";
import { registerSuborkCommands } from "./registry-suborks.js";
import { registerGraphRunCommands, registerGraphRunRewindCommands } from "./registry-graph-runs.js";
import { registerGraphDescribeCommands } from "./registry-graph-describe.js";
import { registerClientStateCommands } from "./registry-client-state.js";
import { registerTranscriptMediaCommands } from "./registry-transcript-media.js";
import { registerGraphMockCommands } from "./registry-graph-mock.js";
import { registerDesignCommands } from "./registry-design.js";
import { registerMcpManagementCommands } from "./registry-mcp.js";
import { registerCapabilityCommands } from "./registry-capabilities.js";
import { registerPreviewCommands } from "./registry-previews.js";
import { registerWebAnnotationCommands } from "./registry-web-annotations.js";
import {
  registerTranscriptArtifactCommands,
  registerTranscriptArtifactPdfCommands,
} from "../transcript-artifacts/index.js";
import type { AwaitBridgeReadyResult } from "@orkestrator/protocol/bridge-readiness";
import type { ClaudeModelCatalogSnapshot } from "../models.js";
import type {
  ConditionalResourceSnapshot,
  ResourceManifestKind,
} from "@orkestrator/protocol/resource-events";
import type { StorageService } from "../storage/index.js";
import { createExtensionDiscoveryCache } from "../extension-discovery.js";
import {
  isResourceGeneration,
  isResourceSnapshotRevision,
} from "@orkestrator/protocol/resource-events";
import { runCommand } from "../shell.js";
import {
  assertDockerContainerOwned,
  enqueueEnvironmentLifecycleOperation,
  renameEnvironmentFromPrompt,
} from "./helpers.js";
import { isGeneratedEnvironmentName } from "../environments/index.js";
import {
  PendingRenameFailureLog,
  pendingRenameRetryDelayMs,
} from "../pending-rename-failure-log.js";
import { assertRuntimeGeneration } from "../containers/lifecycle-service.js";
import type { CommandContext, CommandHandler } from "./context.js";
import type { CommandRegistryOptions, RegistryDependencies } from "./registry-types.js";
import {
  CommandRegistry,
  contractResultValidationDefault,
  createRegistryRegistrar,
} from "./registry-contracts.js";
import { registerPermissionRuleCommands } from "./registry-permission-rules.js";
import { registerRichInteractionCommands } from "./registry-rich-interactions.js";
import { registerCredentialCommands } from "./registry-credentials.js";
import { registerBackendProfileCommands } from "./registry-backend-profile.js";
import { registerNodeCommands } from "./registry-nodes.js";
import { registerTicketSyncCommands } from "./registry-ticket-sync.js";
import { registerBuildPipelineCommands } from "./registry-build.js";
import { registerControlCommands } from "./registry-control.js";
import { registerCoordinatorCommands } from "./registry-coordinator.js";
import { registerControllerWorkflowCommands } from "./registry-controller-workflows.js";
import { registerCoordinatorNodeCommands } from "./registry-coordinator-nodes.js";
import { registerCoordinatorForkWorker } from "../coordinator/fork-worker.js";
import { registerMailAttachmentCommands } from "../coordinator/mail-attachments.js";
import { registerCoordinatorCommandNodeMail } from "../coordinator/node-coordinator-mail.js";
import { registerCoordinatorNodeTicketCommands } from "../coordinator/index.js";
import { registerCoordinatorWorkerChanges } from "../coordinator/worker-changes.js";
import { registerDockerCommands } from "./registry-docker.js";
import { registerEnvironmentCommands } from "./registry-environments.js";
import { registerGitHubCommands } from "./registry-github.js";
import { registerGitHubPullRequestCommands } from "./registry-github-pull-requests.js";
import { registerGitHubRepositoryCommands } from "./registry-github-repository.js";
import { registerKanbanCommands } from "./registry-kanban.js";
import { registerProjectNotesCommands } from "./registry-project-notes.js";
import { registerCoordinatorStandingInstructionCommands } from "./registry-coordinator-standing.js";
import { registerAgentMailCommands } from "./registry-mail.js";
import { registerShownImageCommands } from "./registry-shown-images.js";
import { registerScheduledJobCommands } from "./registry-scheduled-jobs.js";
import { registerSelfImprovementCommands } from "./registry-self-improvement.js";
import { registerDiskUsageCommands } from "./registry-disk-usage.js";
import { registerUsageCommands } from "./registry-usage.js";
import {
  registerAgentAccountCommands,
  registerOpenCodeProviderLoginCommands,
} from "./registry-accounts.js";
import { registerWorkflowResultCommands } from "./registry-workflow-results.js";
import { registerLinearCommands } from "./registry-linear.js";
import { registerLinearSyncCommands } from "./registry-linear-sync.js";
import { registerNativeAgentCommands } from "./registry-native.js";
import { registerPullRequestCommands } from "./registry-pr.js";
import { registerProjectCommands } from "./registry-projects.js";
import { registerProjectCopyCommands } from "./registry-project-copy.js";
import { registerProjectMoveCommands } from "./registry-project-move.js";
import { registerPromptCommands } from "./registry-prompts.js";
import { registerReviewWorkflowCommands } from "./registry-reviews.js";
import { registerServerCommands } from "./registry-servers.js";
import { registerSessionCommands } from "./registry-sessions.js";
import { registerSystemCommands } from "./registry-system.js";
import { registerHostFileCommands } from "./host-files.js";
import { registerHostMaintenanceCommands } from "./registry-host.js";
import { registerTeardownCommands } from "./registry-teardown.js";
import { registerPublicApiCommands } from "../public-api/index.js";
import { registerTerminalCommands } from "./registry-terminal.js";
import { registerFilesPanelPoll } from "./files-panel-poll.js";
import { registerUserCommandCommands } from "./registry-user-commands.js";
import { registerToolingCommands } from "./registry-tools.js";
import { registerBugReportCommands } from "./registry-bug-reports.js";
import { refreshHostModelCatalog } from "../host-model-catalog/index.js";
import { commandTimings } from "../command-timing.js";

export type { CommandRegistryOptions } from "./registry-types.js";
export { CommandRegistry } from "./registry-contracts.js";

export function createCommandRegistry(options: CommandRegistryOptions = {}): CommandRegistry {
  const commands = new CommandRegistry();
  // Commands that resolve container ownership themselves because their rule
  // differs from the generic one (adoption accepts a reviewed pre-label
  // container that no environment references yet).
  const selfVerifyingContainerCommands = new Set(["reattach_container"]);
  // Every command is timed, whoever calls it (`command-timing.ts`). A command
  // registered with its definition decodes its arguments before the container
  // guard reads them (`registry-contracts.ts`).
  const register = createRegistryRegistrar(commands, {
    validateResults: options.validateContractResults ?? contractResultValidationDefault(),
    guard: (name, handler) =>
      selfVerifyingContainerCommands.has(name) ? handler : guardContainerCommand(handler),
    time: (name, run) => commandTimings.time(name, run),
  });
  function guardContainerCommand(handler: CommandHandler): CommandHandler {
    return (args, context, invocation) => {
      const containerId = args.containerId;
      const namesContainer = typeof containerId === "string" && containerId.trim().length > 0;
      const bindsGeneration = args.expectedRuntimeGeneration !== undefined;
      // Commands that name no container stay synchronous.
      if (!namesContainer && !bindsGeneration) return handler(args, context, invocation);
      return (async () => {
        // A handle minted for one runtime generation must not be connected to
        // a replacement: callers that bind to a generation send it back and
        // get a `runtime-changed` conflict instead of the new container.
        if (bindsGeneration) await assertRuntimeGeneration(args, context);
        // A supplied container id is not proof of ownership, in any profile.
        // It must be this registry's persisted association (exact id) or carry
        // this registry's labels; strict profiles always verify the labels.
        // Lifecycle mutations verify labels again at their own entry points.
        if (namesContainer) {
          await assertDockerContainerOwned(containerId, context, {
            trustExactAssociation: true,
          });
        }
        return handler(args, context, invocation);
      })();
    };
  }

  const pendingEnvironmentRenameTasks = new Map<string, Promise<void>>();
  const pendingEnvironmentRenameRetryAt = new Map<string, number>();
  const pendingEnvironmentRenameFailures = new PendingRenameFailureLog();
  const claudeModelCatalogRefreshes = new Map<string, Promise<ClaudeModelCatalogSnapshot>>();
  const bridgeReadinessWaits = new Map<
    string,
    {
      deadline: number;
      promise: Promise<AwaitBridgeReadyResult>;
    }
  >();
  const validatedClaudeModelCatalogs = new Set<string>();
  const extensionDiscoveryCache = createExtensionDiscoveryCache();
  const runProjectCreationCommand = options.projectCreation?.runCommand ?? runCommand;
  const runContainerFileCopyCommand = options.containerFileCopy?.runCommand ?? runCommand;
  const containerFileCopyTimeoutMs = options.containerFileCopy?.timeoutMs ?? 120_000;

  const conditionalManifestSnapshot = async <T>(
    args: Record<string, unknown>,
    storage: StorageService,
    resource: ResourceManifestKind,
    load: () => Promise<T> | T,
  ): Promise<T | ConditionalResourceSnapshot<T>> => {
    const hasGeneration = args.knownManifestGeneration !== undefined;
    const hasRevision = args.knownResourceRevision !== undefined;
    if (!hasGeneration && !hasRevision) return await load();
    if (!hasGeneration || !hasRevision) {
      throw new Error(
        "knownManifestGeneration and knownResourceRevision must be provided together",
      );
    }
    const generation = args.knownManifestGeneration;
    if (!isResourceGeneration(generation)) {
      throw new Error("knownManifestGeneration must be an opaque resource generation");
    }
    const revision = args.knownResourceRevision;
    if (!isResourceSnapshotRevision(revision)) {
      throw new Error("knownResourceRevision must be an opaque resource revision");
    }
    return storage.readConditionalResourceSnapshot(resource, generation, revision, load);
  };

  const pendingEnvironmentRenameTask = (
    environmentId: string,
    context: CommandContext,
  ): Promise<void> => {
    const existing = pendingEnvironmentRenameTasks.get(environmentId);
    if (existing) return existing;

    // The intent this attempt read, so repeated failures for it log once.
    let intent = "";
    // Defer admission by one microtask so the task is present in the coalescing
    // map before lifecycle admission can fail synchronously during shutdown.
    // More importantly, callers only ever schedule this task: a caller may
    // already own the same lifecycle queue while completing environment start.
    const task = Promise.resolve()
      .then(() =>
        enqueueEnvironmentLifecycleOperation(environmentId, context, async () => {
          const environment = await context.storage.getEnvironment(environmentId);
          const prompt = environment?.pendingRenamePrompt?.trim();
          // The lifecycle queue may have placed a stop/delete ahead of this task.
          // Keep the intent for the next successful start instead of renaming a
          // branch inside an environment that can no longer accept the prompt.
          if (!prompt || environment?.status !== "running") return;
          intent = prompt;
          const renamed = await renameEnvironmentFromPrompt(environmentId, prompt, context, prompt);
          await context.runtime.prMonitor.sync(context);
          return renamed;
        }),
      )
      .then((renamed) => {
        pendingEnvironmentRenameRetryAt.delete(environmentId);
        if (renamed) pendingEnvironmentRenameFailures.succeeded(environmentId);
      })
      .catch((error) => {
        // Keep the durable intent and back off automatic retries. A signed-out,
        // missing or offline Codex must not spawn `codex exec` every 30 seconds
        // for as long as the environment runs.
        const failures = pendingEnvironmentRenameFailures.failed(environmentId, intent, error);
        pendingEnvironmentRenameRetryAt.set(
          environmentId,
          Date.now() + pendingRenameRetryDelayMs(failures),
        );
        throw error;
      })
      .finally(() => {
        if (pendingEnvironmentRenameTasks.get(environmentId) === task) {
          pendingEnvironmentRenameTasks.delete(environmentId);
        }
      });

    pendingEnvironmentRenameTasks.set(environmentId, task);
    return task;
  };

  // The task logged the failure itself, without its message.
  const ignorePendingEnvironmentRenameFailure = (): void => undefined;

  const schedulePendingEnvironmentRename = (
    environmentId: string,
    context: CommandContext,
  ): void => {
    if (pendingEnvironmentRenameTasks.has(environmentId)) return;
    void pendingEnvironmentRenameTask(environmentId, context).catch(
      ignorePendingEnvironmentRenameFailure,
    );
  };

  const prepareEnvironmentFirstPrompt = async (
    environmentId: string,
    prompt: string,
    context: CommandContext,
  ): Promise<void> => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) return;
    let environment = await context.storage.getEnvironment(environmentId);
    if (!environment) throw new Error(`Environment not found: ${environmentId}`);
    if (environment.deletionRequestedAt) return;
    if (!isGeneratedEnvironmentName(environment.name)) return;

    if (!environment.pendingRenamePrompt?.trim()) {
      await context.storage.updateEnvironment(environmentId, {
        pendingRenamePrompt: trimmedPrompt,
      });
      environment = await context.storage.getEnvironment(environmentId);
      // A concurrent manual rename clears the intent. Re-check the name after
      // persisting so stale prompt preparation cannot overwrite that choice.
      if (!environment || !isGeneratedEnvironmentName(environment.name)) {
        if (environment?.pendingRenamePrompt?.trim() === trimmedPrompt) {
          await context.storage.updateEnvironment(environmentId, {
            pendingRenamePrompt: undefined,
          });
        }
        return;
      }
    }

    // An explicit first prompt is an immediate retry signal even if a previous
    // background attempt is in backoff. Coalescing still ensures one generator
    // and one branch mutation per environment.
    pendingEnvironmentRenameRetryAt.delete(environmentId);
    schedulePendingEnvironmentRename(environmentId, context);
  };

  const reconcilePendingEnvironmentRenames = async (context: CommandContext): Promise<number> => {
    const now = Date.now();
    // Read only; every 2 s while an intent is pending (BG-5).
    const environments = await context.storage.readEnvironmentsSnapshot();
    const tasks: Promise<void>[] = [];
    let pending = 0;
    const withIntent = new Set(
      environments
        .filter((environment) => environment.pendingRenamePrompt?.trim())
        .map((environment) => environment.id),
    );
    // A cleared intent restarts its backoff, so its retry time goes with its count.
    pendingEnvironmentRenameFailures.retainOnly(withIntent);
    for (const environmentId of Array.from(pendingEnvironmentRenameRetryAt.keys())) {
      if (!withIntent.has(environmentId)) pendingEnvironmentRenameRetryAt.delete(environmentId);
    }
    for (const environment of environments) {
      if (environment.status !== "running" || !environment.pendingRenamePrompt?.trim()) continue;
      pending += 1;
      if ((pendingEnvironmentRenameRetryAt.get(environment.id) ?? 0) > now) {
        continue;
      }
      tasks.push(
        pendingEnvironmentRenameTask(environment.id, context).catch(
          ignorePendingEnvironmentRenameFailure,
        ),
      );
    }
    await Promise.all(tasks);
    return pending;
  };

  const dependencies: RegistryDependencies = {
    commands,
    options,
    pendingEnvironmentRenameTasks,
    claudeModelCatalogRefreshes,
    bridgeReadinessWaits,
    validatedClaudeModelCatalogs,
    extensionDiscoveryCache,
    runProjectCreationCommand,
    runContainerFileCopyCommand,
    containerFileCopyTimeoutMs,
    refreshHostModelCatalog: options.modelCatalogRefresh ?? refreshHostModelCatalog,
    planUsageReader:
      options.planUsageReader ??
      ((context, platform, readOptions) =>
        context.runtime.accounts.readPlanUsage(context, platform, readOptions)),
    conditionalManifestSnapshot,
    schedulePendingEnvironmentRename,
    prepareEnvironmentFirstPrompt,
    reconcilePendingEnvironmentRenames,
  };

  registerDesignCommands(register, dependencies);
  registerPreviewCommands(register);
  registerMcpManagementCommands(register);
  registerCapabilityCommands(register);
  registerWebAnnotationCommands(register);
  registerTranscriptArtifactCommands(register);
  registerTranscriptArtifactPdfCommands(register, (name) => commands.get(name));
  registerTranscriptMediaCommands(register, (name) => commands.get(name));
  registerProjectCommands(register, dependencies);
  registerProjectCopyCommands(register, dependencies);
  registerProjectMoveCommands(register, dependencies);
  registerControlCommands(register, dependencies);
  registerCoordinatorCommands(register, dependencies);
  registerControllerWorkflowCommands(register, dependencies);
  registerCoordinatorNodeCommands(register);
  registerCoordinatorNodeTicketCommands(register);
  registerCoordinatorCommandNodeMail(register);
  registerMailAttachmentCommands(register, dependencies);
  registerShownImageCommands(register, dependencies);
  registerCoordinatorForkWorker(register, dependencies);
  registerCoordinatorWorkerChanges(register, dependencies);
  registerLinearCommands(register, dependencies);
  registerGitHubCommands(register, dependencies);
  registerGitHubPullRequestCommands(register, dependencies);
  registerGitHubRepositoryCommands(register, dependencies);
  registerEnvironmentCommands(register, dependencies);
  registerSystemCommands(register);
  registerBackendProfileCommands(register);
  registerPermissionRuleCommands(register);
  registerRichInteractionCommands(register);
  registerCredentialCommands(register);
  registerNodeCommands(register);
  registerTicketSyncCommands(register);
  registerLinearSyncCommands(register);
  registerHostFileCommands(register);
  registerHostMaintenanceCommands(register);
  registerDockerCommands(register, dependencies);
  registerServerCommands(register, dependencies);
  registerToolingCommands(register);
  registerBugReportCommands(register);
  registerSessionCommands(register, dependencies);
  registerNativeAgentCommands(register, dependencies);
  registerReviewWorkflowCommands(register, dependencies);
  registerBuildPipelineCommands(register, dependencies);
  registerPromptCommands(register, dependencies);
  registerTerminalCommands(register, dependencies);
  registerFilesPanelPoll(register);
  registerUserCommandCommands(register);
  registerChangeCommands(register);
  registerDiffBaseCommands(register);
  registerPullRequestCommands(register, dependencies);
  registerKanbanCommands(register, dependencies);
  registerProjectNotesCommands(register);
  registerCoordinatorStandingInstructionCommands(register);
  registerAgentMailCommands(register);
  registerScheduledJobCommands(register);
  registerSelfImprovementCommands(register);
  registerDiskUsageCommands(register);
  registerUsageCommands(register);
  registerAgentAccountCommands(register, dependencies);
  registerOpenCodeProviderLoginCommands(register);
  registerWorkflowResultCommands(register);
  registerGraphTemplateCommands(register);
  registerGraphRunCommands(register);
  registerSuborkCommands(register);
  registerGraphLaunchCommands(register);
  registerGraphRunRewindCommands(register);
  registerGraphDescribeCommands(register);
  registerClientStateCommands(register);
  registerGraphMockCommands(register);
  registerTeardownCommands(register, dependencies);
  // Last: the public contract composes the commands registered above.
  registerPublicApiCommands(register, dependencies);

  return commands;
}
