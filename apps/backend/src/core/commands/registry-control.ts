import {
  createControlMcpCredentialCommand,
  getControlMcpSettingsCommand,
  launchControlJobCommand,
  launchNativeAgentJobCommand,
  revokeControlMcpCredentialCommand,
  rotateControlMcpCredentialCommand,
  rotateControlMcpTokenCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import { COORDINATOR_MAIL_ORIGIN_NOTE } from "@orkestrator/protocol/agent-mail";
import {
  isTransientDispatchRefusal,
  nativeAgentSessionStorageKey,
} from "../native-agent/service-shared.js";
import { controlJobId as jobIdFor, savedControlJobAgent } from "../control-job-identity.js";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import { normalizeAgentPlatforms, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { resolveAgentPlatformSettings } from "@orkestrator/protocol/agent-settings";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar, RegistryDependencies } from "./registry-types.js";
import { BUILD_PIPELINE_AGENTS } from "@orkestrator/protocol/build-pipeline";
import { asNonBlankString, asOptionalString } from "./helpers.js";
import {
  type TrustedUserPromptPresentation,
  isTrustedUserPromptPresentation,
  parseCoordinatorDelegatedPrompt,
} from "@orkestrator/protocol/review-evidence-frames";
import { isReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import {
  carryCoordinatorDelegationPresentation,
  coordinatorDelegationPresentationFrom,
  restoreCoordinatorDelegationPresentation,
} from "../coordinator/index.js";
import { createAgentModelCatalogReader, resolveFastMode } from "../build-pipeline/index.js";
import { resolveFollowUp } from "../git/index.js";
import type { PrResolveIdentity } from "../storage/index.js";
import { assertValidPromptAttachments } from "../prompt-attachments.js";
import {
  isNativeAgentJobTabReuse,
  jobTurnOptions,
  resendToOpenJobTab,
  jobPromptFingerprint,
} from "../native-agent/job-tab-reuse.js";
import { adoptPipelineResolveSessionIntoTab } from "../native-agent/job-pipeline-resolve.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

function validatedJobPresentation(
  args: Record<string, unknown>,
): TrustedUserPromptPresentation | undefined {
  const presentation = coordinatorDelegationPresentationFrom(args);
  if (presentation === undefined) return undefined;
  if (
    !isTrustedUserPromptPresentation(presentation) ||
    typeof args.prompt !== "string" ||
    parseCoordinatorDelegatedPrompt(args.prompt)?.frame !== presentation.frame
  ) {
    throw new Error("initialPromptPresentation does not match the prompt");
  }
  return presentation;
}

async function launchNativeAgentJob(
  args: Record<string, unknown>,
  context: CommandContext,
  dependencies: RegistryDependencies,
  options: {
    validateModelCatalog: boolean;
    allowCompletionAction: boolean;
  },
): Promise<Record<string, unknown>> {
  if (
    (!options.allowCompletionAction && validatedJobPresentation(args)) ||
    (args.tabReuse && options.allowCompletionAction)
  ) {
    const environmentId = asNonBlankString(args.environmentId, "environmentId");
    return context.storage.withNativeAgentJobLaunch(environmentId, () =>
      launchNativeAgentJobInternal(args, context, dependencies, options),
    );
  }
  return launchNativeAgentJobInternal(args, context, dependencies, options);
}

async function launchNativeAgentJobInternal(
  args: Record<string, unknown>,
  context: CommandContext,
  dependencies: RegistryDependencies,
  options: { validateModelCatalog: boolean; allowCompletionAction: boolean },
): Promise<Record<string, unknown>> {
  if (!context.nativeAgents) throw new Error("Native agent service is unavailable");
  const environmentId = asNonBlankString(args.environmentId, "environmentId");
  let requestId = asNonBlankString(args.requestId, "requestId");
  const autoMergePrUrl = options.allowCompletionAction
    ? asOptionalString(args.autoMergePrUrl)
    : undefined;
  const autoMergeEnabledAt = asOptionalString(args.autoMergeEnabledAt);
  if (requestId.length > 256) throw new Error("requestId must be at most 256 characters");
  let prompt = asNonBlankString(args.prompt, "prompt");
  if (prompt.length > 100_000) throw new Error("prompt must be at most 100000 characters");
  let initialPromptPresentation = validatedJobPresentation(args);
  const title = asOptionalString(args.title)?.trim();
  if (title && title.length > 200) throw new Error("title must be at most 200 characters");
  let agent = args.agent;
  if (args.agentDefaulted === true) {
    agent =
      savedControlJobAgent(
        await context.storage.getPaneLayout(environmentId),
        environmentId,
        requestId,
      ) ?? agent;
  }
  if (!isAgentPlatform(agent) || !BUILD_PIPELINE_AGENTS.includes(agent)) {
    throw new Error("Agent platform is invalid");
  }
  const conversationMode = args.conversationMode ?? "build";
  if (conversationMode !== "plan" && conversationMode !== "build") {
    throw new Error("conversationMode must be plan or build");
  }
  const completionAction = options.allowCompletionAction ? args.completionAction : undefined;
  if (completionAction !== undefined && completionAction !== "refresh-pr-after-agent-completion") {
    throw new Error("completionAction is invalid");
  }
  // Only explicit literal intent is accepted for a first prompt: a new tab has
  // no catalogue a selection could have been made from.
  if (args.literal !== undefined && args.literal !== true) {
    throw new Error("literal must be true when given");
  }
  const literal = args.literal === true;
  // Marks the tab the way the Review button does, so it offers Address all.
  if (args.reviewTab !== undefined && args.reviewTab !== true) {
    throw new Error("reviewTab must be true when given");
  }
  const reviewTab = args.reviewTab === true;
  const reviewTestCoverage = args.reviewTestCoverage;
  if (
    reviewTestCoverage !== undefined &&
    (!reviewTab || !isReviewTestCoverageMode(reviewTestCoverage))
  ) {
    throw new Error("reviewTestCoverage must be strict or lenient, on a reviewTab launch");
  }
  const tabReuse = options.allowCompletionAction ? args.tabReuse : undefined;
  if (tabReuse !== undefined && !isNativeAgentJobTabReuse(tabReuse)) {
    throw new Error("tabReuse is invalid");
  }
  // The marker that finds the tab is the completion action; the resend carries
  // the prompt alone, so a launch asking for more than that is refused.
  if (tabReuse && (!completionAction || literal || args.attachments !== undefined)) {
    throw new Error("tabReuse needs a completionAction and a plain prompt");
  }
  // Already staged in the workspace by the caller; validated, never written here.
  const attachments =
    args.attachments === undefined
      ? undefined
      : Array.isArray(args.attachments)
        ? assertValidPromptAttachments(args.attachments)
        : (() => {
            throw new Error("attachments must be an array");
          })();

  const requestedTabId = options.allowCompletionAction
    ? asOptionalString(args.tabId)?.trim() || undefined
    : undefined;
  if (requestedTabId && requestedTabId.length > 256) {
    throw new Error("tabId must be at most 256 characters");
  }

  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (environment.deletionRequestedAt || environment.lifecycleOperation === "deleting") {
    throw new Error("Environment is being deleted");
  }
  if (!isEnvironmentReadyForAgents(environment)) {
    throw new Error("Environment is not running with setup complete");
  }

  const config = await context.storage.loadConfig();
  const enabled = normalizeAgentPlatforms(config.global.enabledAgentPlatforms);
  if (!enabled.includes(agent)) throw new Error(`Agent platform is disabled: ${agent}`);

  const repository = config.repositories?.[environment.projectId];
  const defaults = resolveAgentPlatformSettings(
    {
      environment: environment.agentSettings,
      repository: repository?.agentSettings,
      global: config.global.agentSettings,
    },
    agent,
  );
  const explicitModel = asOptionalString(args.modelId)?.trim();
  const explicitReasoningEffort = asOptionalString(args.reasoningId)?.trim();
  const model = explicitModel || defaults.model;
  let reasoningEffort = explicitReasoningEffort || defaults.reasoningEffort;
  if (explicitReasoningEffort && !explicitModel && options.validateModelCatalog) {
    throw new Error("reasoningId requires modelId");
  }
  const requestedFastMode = args.fastMode ?? defaults.fastMode;
  if (requestedFastMode !== undefined && typeof requestedFastMode !== "boolean") {
    throw new Error("fastMode must be boolean");
  }

  const catalogCommand = dependencies.commands.get("get_native_agent_model_catalog");
  let catalogRead: Promise<AgentModel[]> | undefined;
  const loadCatalog = (): Promise<AgentModel[]> => {
    catalogRead ??= (async () => {
      if (!catalogCommand) throw new Error("Agent model catalogue is unavailable");
      const raw = await catalogCommand({ environmentId }, context);
      return Array.isArray(raw) ? (raw as AgentModel[]) : [];
    })();
    return catalogRead;
  };

  if (explicitModel && options.validateModelCatalog) {
    // A validation read has to fail loudly. An unreadable catalogue is not
    // evidence that the requested model exists.
    const models = await loadCatalog();
    const selected = models.find(
      (candidate) =>
        candidate.platform === agent &&
        (candidate.id === explicitModel || candidate.aliases?.includes(explicitModel) === true),
    );
    if (!selected) throw new Error(`Model is not available for ${agent}: ${explicitModel}`);
    const offersReasoning = (option: string): boolean =>
      (selected.reasoning ?? []).some((candidate) => candidate.id === option);
    if (explicitReasoningEffort && !offersReasoning(explicitReasoningEffort)) {
      throw new Error(
        `Reasoning option is not available for ${explicitModel}: ${explicitReasoningEffort}`,
      );
    }
    // An inherited effort belongs to whichever model its tier was configured
    // for. When the caller pinned a different model that has no such option,
    // drop the inherited value rather than rejecting a launch that never asked
    // for it.
    if (!explicitReasoningEffort && reasoningEffort && !offersReasoning(reasoningEffort)) {
      reasoningEffort = undefined;
    }
  }

  // The catalogue can only ever narrow a Fast choice, so a read that fails or
  // is unavailable leaves the provider as the authority instead of failing the
  // launch. This also keeps the read off the path entirely when no Fast choice
  // is in play.
  const fastMode = await resolveFastMode(
    agent,
    requestedFastMode as boolean | undefined,
    model,
    createAgentModelCatalogReader(loadCatalog),
  );

  let armedAt: string | null = null;
  let previousArmedAt: string | undefined;
  let previousResolve: PrResolveIdentity | undefined;
  const rollBackCompletionAction = async (): Promise<void> => {
    if (!armedAt) return;
    try {
      await context.storage.disarmPrRecheckAfterAgentCompletion(
        environmentId,
        armedAt,
        previousArmedAt,
        previousResolve,
      );
    } catch (error) {
      log.warn("job.pr-refresh-rollback-failed", { environmentId, error: formatLogError(error) });
    }
  };

  // A retry's short prompt relies on the conversation that ran the previous
  // attempt; any other conversation gets the full instructions.
  let continuation: { prompt: string; afterRequestId: string } | undefined;
  if (autoMergePrUrl && !context.prAutoMerge?.isActive()) return { status: "skipped" };
  if (completionAction === "refresh-pr-after-agent-completion") {
    const armed = await context.storage.armPrRecheckAfterAgentCompletion(environmentId, {
      onlyIfUnarmed: !!autoMergePrUrl,
      requestId,
      ...(autoMergePrUrl ? { autoMergePrUrl, autoMergeEnabledAt } : {}),
    });
    armedAt = armed.armedAt;
    previousArmedAt = armed.previousArmedAt;
    previousResolve = armed.previousResolve;
    if (!armedAt && autoMergePrUrl) return { status: "skipped" };
    const env = armed.environment;
    const target = env.prBaseBranch || env.autoMergeBaseRef || env.autoMergeTargetBranch;
    const followUp = autoMergePrUrl && target ? resolveFollowUp(env, target) : undefined;
    if (followUp && env.autoMergeResolveLastRequestId)
      continuation = { prompt: followUp, afterRequestId: env.autoMergeResolveLastRequestId };
    if (autoMergePrUrl && armed.environment.autoMergeResolveRequestId)
      requestId = armed.environment.autoMergeResolveRequestId;
  }

  const authorized = async (): Promise<boolean> => {
    if (!autoMergePrUrl) return true;
    const current = await context.storage.getEnvironment(environmentId);
    return (
      context.prAutoMerge?.isActive() === true &&
      current?.autoMerge === true &&
      current.autoMergePrUrl === autoMergePrUrl &&
      current.prUrl === autoMergePrUrl &&
      (autoMergeEnabledAt === undefined || current.autoMergeEnabledAt === autoMergeEnabledAt) &&
      current.prState === "open" &&
      current.hasMergeConflicts === true &&
      current.prRecheckAfterAgentCompletionArmedAt === armedAt &&
      !current.lifecycleOperation &&
      !current.deletionRequestedAt &&
      isEnvironmentReadyForAgents(current)
    );
  };
  let dispatchStarted = false;
  const jobId = jobIdFor(environmentId, requestId);
  const tabId = requestedTabId ?? `agent-job-${jobId}`;
  const logicalSessionKey = `env-${environmentId}:${tabId}`;

  const completionActionResult = completionAction
    ? {
        completionActionArmed: armedAt !== null,
        ...(!armedAt
          ? {
              warning: "Conflict resolution started, but automatic PR refresh was not scheduled.",
            }
          : {}),
      }
    : {};

  try {
    if (!(await authorized())) {
      await rollBackCompletionAction();
      return { status: "skipped" };
    }
    let adoptedResolveTab: string | null = null;
    if (tabReuse && completionAction) {
      // A Resolve with no Resolve tab open first reopens the conversation a
      // build pipeline's own Resolve Conflicts step had, so the resend below
      // continues that session instead of starting another.
      if (completionAction === "refresh-pr-after-agent-completion") {
        adoptedResolveTab = await adoptPipelineResolveSessionIntoTab(context, {
          environmentId,
          agent,
          enabledAgents: enabled,
          tabReuse,
          title: title || "Resolve",
          authorized,
        });
      }
      const resent = await resendToOpenJobTab(context, {
        authorized,
        onDispatchStarted: () => {
          dispatchStarted = true;
        },
        coalesce: !autoMergePrUrl,
        environmentId,
        requestId,
        completionAction,
        tabReuse,
        agent,
        enabledAgents: enabled,
        prompt,
        ...(continuation ? { continuation } : {}),
        mode: conversationMode,
        selection: {
          ...(explicitModel ? { model: explicitModel } : {}),
          ...(explicitReasoningEffort ? { reasoningEffort: explicitReasoningEffort } : {}),
          ...(typeof args.fastMode === "boolean" && typeof fastMode === "boolean"
            ? { fastMode }
            : {}),
        },
      });
      if (resent) {
        if (resent.status === "skipped") {
          await rollBackCompletionAction();
          return { status: "skipped" };
        }
        // A submission can join an identical earlier dispatch. Only the
        // dispatch it follows will have a turn outcome to read.
        if (armedAt && resent.dispatchRequestId) {
          await context.storage.updateEnvironment(
            environmentId,
            { resolveOutcomeRequestId: resent.dispatchRequestId },
            (current) =>
              current.prRecheckAfterAgentCompletionArmedAt === armedAt &&
              current.resolveOutcomeRequestId === requestId,
          );
        }
        return { jobId, environmentId, ...resent, ...completionActionResult };
      }
    }
    if (adoptedResolveTab) {
      await rollBackCompletionAction();
      return {
        status: "rejected",
        tabId: adoptedResolveTab,
        error:
          "The adopted Resolve conversation cannot take a prompt. Inspect the Resolve tab and retry.",
      };
    }
    // A renderer chooses the id up front so the tab it shows at once is this
    // tab. Control MCP callers keep the id derived from their retry key.
    // A retry belongs to the first attempt's provenance, even if a later
    // coordinator turn has a different origin. Keep both the wire prompt and
    // presentation aligned; all other frame changes still fail validation.
    if (initialPromptPresentation && !options.allowCompletionAction) {
      const existing = await context.storage.getNativeAgentSession(
        nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
      );
      const saved = existing?.initialPromptPresentation;
      const withoutOrigin = (frame: string) =>
        frame.replace(`\n${COORDINATOR_MAIL_ORIGIN_NOTE}`, "");
      if (saved && withoutOrigin(saved.frame) === withoutOrigin(initialPromptPresentation.frame)) {
        const parsed = parseCoordinatorDelegatedPrompt(prompt)!;
        prompt = saved.frame + "\n\n" + parsed.source;
        initialPromptPresentation = saved;
      }
    }
    await context.storage.ensureNativeAgentJobTab({
      environmentId,
      tabId,
      agent,
      title,
      activate: args.activateTab === true,
      ...(reviewTab ? { isReviewTab: true } : {}),
      ...(reviewTestCoverage ? { reviewTestCoverage } : {}),
      ...(completionAction ? { completionAction } : {}),
    });
    const session = await context.nativeAgents.ensureSession({
      environmentId,
      agent,
      logicalSessionKey,
      origin: "interactive-native",
      title,
      model,
      modelSource: explicitModel ? "explicit" : "default",
      reasoningEffort,
      sessionMode: conversationMode,
      ...(initialPromptPresentation ? { initialPromptPresentation } : {}),
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    });
    await context.storage.ensureNativeAgentJobTab({
      environmentId,
      tabId,
      agent,
      providerSessionId: session.providerSessionId,
      title,
    });
    const jobQueueKey = `${agent}\0${logicalSessionKey}`;
    if (tabReuse) {
      await context.storage.reserveNativeAgentJobRequest(jobQueueKey, environmentId, {
        requestId,
        fingerprint: jobPromptFingerprint(
          prompt,
          conversationMode,
          tabReuse === "same-agent"
            ? {
                ...(explicitModel ? { model: explicitModel } : {}),
                ...(explicitReasoningEffort ? { reasoningEffort: explicitReasoningEffort } : {}),
                ...(typeof args.fastMode === "boolean" && typeof fastMode === "boolean"
                  ? { fastMode }
                  : {}),
              }
            : {},
        ),
        status: "unknown",
      });
    }
    if (!(await authorized())) {
      if (tabReuse)
        await context.storage.settleNativeAgentJobRequest(jobQueueKey, requestId, "rejected");
      await rollBackCompletionAction();
      return { status: "skipped" };
    }
    dispatchStarted = true;
    const outcome = await context.nativeAgents.dispatchIntent({
      environmentId,
      agent,
      logicalSessionKey,
      origin: "interactive-native",
      title,
      model,
      modelSource: explicitModel ? "explicit" : "default",
      reasoningEffort,
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
      prompt,
      requestId,
      ...jobTurnOptions(conversationMode, completionAction),
      ...(literal ? { command: { kind: "literal" as const } } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(initialPromptPresentation ? { initialPromptPresentation } : {}),
    });
    if (tabReuse)
      await context.storage.settleNativeAgentJobRequest(jobQueueKey, requestId, outcome.outcome);
    if (outcome.outcome === "rejected") await rollBackCompletionAction();
    return {
      jobId,
      environmentId,
      tabId,
      agent,
      logicalSessionKey,
      status:
        outcome.outcome === "accepted"
          ? "accepted"
          : outcome.outcome === "unknown"
            ? "unknown"
            : "rejected",
      ...(outcome.outcome === "rejected" ? { error: outcome.error } : {}),
      ...(outcome.outcome === "rejected" && outcome.transient ? { transient: true } : {}),
      ...(outcome.outcome === "unknown" && outcome.error ? { error: outcome.error } : {}),
      ...completionActionResult,
    };
  } catch (error) {
    // A thrown dispatch can have reached the provider. Retain ownership; never duplicate it.
    if (!dispatchStarted) {
      await rollBackCompletionAction();
      // Only creation failures with no existing conversation are known-safe
      // here. Existing sessions can still own a parked dispatch or steer.
      if (
        isTransientDispatchRefusal(error) &&
        !(await context.storage.getNativeAgentSession(
          nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
        ))
      ) {
        return {
          jobId,
          environmentId,
          tabId,
          agent,
          logicalSessionKey,
          status: "rejected",
          transient: true,
          error: error instanceof Error ? error.message : "Session creation failed",
          ...completionActionResult,
        };
      }
    }
    throw error;
  }
}

export function registerControlCommands(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
): void {
  register(getControlMcpSettingsCommand, (_args, context) => {
    if (!context.controlMcp) throw new Error("Orkestrator control MCP is unavailable");
    return context.controlMcp.getSettings();
  });

  register(rotateControlMcpTokenCommand, async (_args, context) => {
    if (!context.controlMcp) throw new Error("Orkestrator control MCP is unavailable");
    return context.controlMcp.rotateToken();
  });

  // Named operator credentials (Settings → MCP). Tokens are returned to the
  // renderer so Copy setup works, exactly as the single token always was.
  register(createControlMcpCredentialCommand, async (args, context) => {
    if (!context.controlMcp) throw new Error("Orkestrator control MCP is unavailable");
    return context.controlMcp.createCredential({
      label: args.label,
      profile: args.profile,
      ...(args.capabilities !== undefined ? { capabilities: args.capabilities } : {}),
      ...(args.deniedActions !== undefined ? { deniedActions: args.deniedActions } : {}),
    });
  });

  register(rotateControlMcpCredentialCommand, async (args, context) => {
    if (!context.controlMcp) throw new Error("Orkestrator control MCP is unavailable");
    if (typeof args.credentialId !== "string") throw new Error("credentialId is required");
    return context.controlMcp.rotateCredential(args.credentialId);
  });

  register(revokeControlMcpCredentialCommand, async (args, context) => {
    if (!context.controlMcp) throw new Error("Orkestrator control MCP is unavailable");
    if (typeof args.credentialId !== "string") throw new Error("credentialId is required");
    return context.controlMcp.revokeCredential(args.credentialId);
  });

  // A coordinator's delegated prompt carries its trusted presentation in a
  // symbol key, which argument decoding would drop: it rides on the invocation.
  register(
    launchControlJobCommand,
    (args, context, invocation) =>
      launchNativeAgentJob(
        restoreCoordinatorDelegationPresentation(args, invocation),
        context,
        dependencies,
        { validateModelCatalog: true, allowCompletionAction: false },
      ) as Promise<ResultOf<typeof launchControlJobCommand>>,
    { beforeDecode: carryCoordinatorDelegationPresentation },
  );

  // Renderer actions use the same durable job machinery as Control MCP jobs.
  // The backend creates the pane tab, attaches the provider session and sends
  // the prompt before returning; mounting the tab is only a projection step.
  register(
    launchNativeAgentJobCommand,
    (args, context, invocation) =>
      launchNativeAgentJob(
        restoreCoordinatorDelegationPresentation(args, invocation),
        context,
        dependencies,
        {
          // UI launchers already choose from the authoritative model catalogue.
          // Settings may hold a provider's resolved model id rather than its picker
          // alias, so validating against the picker key here would reject a valid
          // configured default.
          validateModelCatalog: false,
          allowCompletionAction: true,
        },
      ) as Promise<ResultOf<typeof launchNativeAgentJobCommand>>,
    { beforeDecode: carryCoordinatorDelegationPresentation },
  );
}
