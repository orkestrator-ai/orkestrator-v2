import { readClaudeDefaultModel } from "./claude-default-model.js";
import { KeptTestOutputReader } from "./work-history/index.js";
import { readReviewValidationOutput } from "./review/validation-service.js";
import { RemoteAccess } from "./nodes/index.js";
import { PortableWorkerPolicyError, portableWorker } from "./portable-worker.js";
import {
  detectEnvironmentPullRequest,
  environmentToPrMonitorTarget,
} from "./commands/pr-monitor.js";
import {
  createRichInteractionService,
  type RichInteractionService,
} from "./rich-interactions/index.js";
import {
  connectCoordinatorNodeWakes,
  COORDINATOR_STATUS_COALESCE_MS,
  coordinatorDelegationAvailable,
  coordinatorRepairJob,
  CoordinatorService,
  CoordinatorStandingWakes,
  CoordinatorUsageLimitNotices,
  type CoordinatorWaiting,
  defaultCoordinatorHostCapabilities,
  fastForwardBeforeCoordinatorMail,
  syncBeforeCoordinatorMessage,
  findCoordinatorCheckoutTurn,
  lastAssistantText,
  runCoordinatorMaintenance,
  standingWakeHost,
  type StandingWakeSession,
  waitingBlocker,
} from "./coordinator/index.js";
import { usageLimitAccountRouting } from "./coordinator/usage-limit-account-routing.js";
import type { DatabaseUpgradeListener } from "@orkestrator/protocol/backend-startup";
import type { BackendStartupProgress } from "./backend-startup-progress.js";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import type { CommandAccess } from "@orkestrator/protocol/contract/command";
import { isBatchableCommandDef } from "@orkestrator/protocol/invoke-batch";
import { agentTestTerminalSurvival } from "./agent-test-fixtures.js";
import { agentTestDispatchHold, installAgentTestDispatchHold } from "./agent-test-dispatch-hold.js";
import { multiReviewEfficiencyOption } from "./agent-test-fanout-stats.js";
import { CONTAINER_TREE_MAX_AGE_MS } from "./diff-stats-service.js";
import { agentTestTiming, timingValue, type AgentTestTiming } from "./agent-test-timing.js";
import {
  cleanupStaleManifestProbes,
  closeContainerTerminalShell,
  ContainerHostReachabilityService,
  dockerOwnerNamespace,
  probeCreator,
} from "./containers/index.js";
import { ContainerClaudeLoginKeeper } from "./containers/claude-login-keeper.js";
import { ContainerLifecycleReactor } from "./containers/lifecycle-events.js";
import { GitHubDeliveryWorker } from "./github-delivery.js";
import { reconcileContainerOperations } from "./containers/lifecycle-service.js";
import { ContainerLoginFileWatcher } from "./containers/login-file-watcher.js";
import { containerSignInGuidance } from "./containers/sign-in-guidance.js";
import { containerWorktreeSignalInstaller } from "./containers/worktree-signal-install.js";
import { combineWorkerMailPorts } from "./build-pipeline/worker-mail.js";
import { stopProjectGitMirrorRefreshes } from "./project-git-mirror.js";
import type { InstalledApplicationLogging } from "@orkestrator/protocol/node/application-logging";
import { listRunningBridgeTargets } from "./log-policy-bridges.js";
import { startLogPolicyService } from "./log-policy-service.js";
import { isOwnToolchainBinDir } from "@orkestrator/toolchain/layout";
import { AutomaticToolInstaller, automaticToolInstallAllowed } from "./automatic-tool-install.js";
import { repairHostToolchain } from "./host-toolchain-repair.js";
import { goalStatusSummary, sessionGoal } from "@orkestrator/protocol/native-agent-goal";
import { goalWorkspaceFingerprint, runGoalCheck } from "./native-agent/goal-check.js";
import { NativeAgentGoalVerifier } from "./native-agent/goal-verifier.js";
import { NativeAgentSuborkService } from "./native-agent/suborks.js";
import { commandWorkspaceProbe } from "./workspace-read-only-guard.js";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { randomUUID } from "node:crypto";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  cleanupRetiredLoopedReviews,
  RetiredReviewBackoff,
} from "./review/retired-looped-review-cleanup.js";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import {
  bugReportReaperEnvironments,
  updateBugReportBridgeFromEnvironment,
} from "./bug-report-runtime.js";
import {
  type CommandContext,
  type CommandInvocation,
  FleetUpdateCoordinator,
  requireGitHubProject,
  schedulingEnabled,
  withGitHubToken,
} from "./commands/index.js";
import { HomeStatusSender } from "./commands/home-status-sender.js";
import { createSelfImprovementService } from "./commands/registry-self-improvement.js";
import { resolveUserCommandLaunch } from "./commands/registry-user-commands.js";
import { resolveManagedBinary } from "./commands/agent-support.js";
import { checkDockerAvailability } from "./commands/registry-docker.js";
import {
  createMcpRuntimeProbe,
  mcpContainerOptions,
  mcpRolloutLoader,
} from "./commands/registry-mcp.js";
import { createCommandRegistry } from "./commands/registry.js";
import { requestingTurnRuns, requireGitHubToken } from "./commands/index.js";
import {
  scheduleMergeCleanupRecovery,
  tmuxLocalClaudeConfigDirectory,
} from "./commands/servers.js";
import {
  coordinatorBridgeEnvironmentFields,
  coordinatorBridgeIdentityFromEnvironment,
} from "./commands/local-server-lifecycle.js";
import {
  ensureContainerHostServicePorts,
  prepareContainerAgentToolsRoute,
} from "./commands/environment.js";
import { createPipelineEnvironmentGit, verifyEnvironmentReviewPackage } from "./commands/review.js";
import type { SelfImprovementService } from "./self-improvement/index.js";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import { createAutomationEvents } from "./automation-events/index.js";
import { createEventSources } from "./automation-events/sources/index.js";
import { AUTOMATION_TEMPLATES } from "./automation-events/templates/index.js";
import { AgentHumanPromptMonitor } from "./agent-human-prompt-monitor.js";
import { readTaskOutputTail } from "./task-output-tail.js";
import { HumanPromptRegistry } from "./human-prompt-registry.js";
import { UserCommandService } from "./user-commands.js";
import { isPipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import { holdWorkerPlan, readTabPlan } from "./worker-plans.js";
import {
  workerRequestState,
  workerSessionActivity,
  workerSessionGoal,
} from "./worker-session-activity.js";
import {
  defaultOwnerLabel,
  ScheduledJobExecutor,
  ScheduledJobService,
} from "./scheduled-jobs/index.js";
import { publicActionHandlers, stopReconciler } from "./public-api/index.js";
import { createCodexLoginRefresher } from "./codex-host-login-refresh.js";
import {
  bridgeRemoteCoordinatorEvents,
  coordinatorNodeContext,
  createNodeSshFactory,
  errorCode,
  NodeCoordination,
  NodeCoordinatorRemote,
  NodePortal,
  NodeService,
  NodeUsageSync,
  NODE_HEARTBEAT_MS,
  type NodeServiceOptions,
  workerGitHubApplyOptions,
} from "./nodes/index.js";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import { admitTicket } from "./ticket-admission.js";
import { TicketLaunchAdmitter } from "./ticket-launch-relay.js";
import {
  CAPABILITY_LAUNCH_REQUESTED_EVENT,
  CAPABILITY_LEAF_REQUESTED_EVENT,
} from "@orkestrator/protocol/contract/domains/capabilities";
import type { GatewayNodeHooks } from "../gateway-support-core.js";
import { AGENT_ACCOUNT_PLATFORMS } from "@orkestrator/protocol/agent-accounts";
import {
  agentAccountsChangedEvent,
  controlMcpStateChangedEvent,
  nativeAgentAsyncQuestionEvent,
  nativeAgentSessionActivityEvent,
  nodeWorkerTurnChangedEvent,
} from "@orkestrator/protocol/contract/domains/events";
import { createBackendEmit, type BackendEventSink } from "./backend-emit.js";
import {
  BackendPush,
  createWorkflowSummaryReader,
  pushInlineChangesEnabled,
} from "./push/index.js";
import { pickHandedDownSettings } from "@orkestrator/protocol/controller-settings";
import type { NodeMode } from "@orkestrator/protocol/command-nodes";
import { stoppedWorkerMailHook } from "./agent-mail-stopped-worker.js";
import {
  compatibilityPathUsage,
  type CompatibilityPathUsageSink,
} from "./compatibility-path-usage.js";
import { compatibilityPathUsageDatabaseSink } from "./compatibility-path-usage-store.js";
import {
  applyAutomaticAccountSwitch,
  autoSwitchSettings,
  snapshotAgentAccountsForAutoSwitch,
  readAgentAccountUsage,
  recordAgentAccountAutoSwitchKept,
  renewAgentAccountLogin,
  listAgentAccountUsageIdentities,
  readAgentLoginStamp,
} from "./agent-accounts/accounts.js";
import {
  addedClaudeAccountHomes,
  AgentAccountAutoSwitcher,
  centralUsageReadings,
  recordCentralUsageReadings,
  stepSignInReader,
} from "./agent-accounts/index.js";
import { readSessionAgentAccount } from "./agent-accounts/session.js";
import {
  combineProvisionalFindingSinks,
  multiReviewNativeAddressFindingsOptions,
  type ProvisionalFindingSink,
} from "./review/index.js";
import { openRegistryWriter, type RegistryWriter } from "./registry-writer-lease.js";
import { registryWriterStartup } from "./registry-writer-startup.js";
import { sweepOrphanEgressGateways } from "./egress-gateway.js";
import { DesignService } from "./design/index.js";
import { PreviewRuntime } from "./previews/index.js";
import type { RecurringJobKind } from "@orkestrator/protocol/recurring-work";
import { recurringWorkMetrics, recurringDiagnosticsRegistry } from "./recurring/index.js";
import { BackendDiagnostics } from "./backend-diagnostics.js";
import { pauseBackgroundCheckpoints } from "./storage/index.js";
import { createMachineCondition } from "./machine-condition/from-context.js";
import { nativeSessionInvalidationMetrics } from "./native-session-invalidation-metrics.js";
import { WorkAdmissionPool } from "./work-admission.js";
import {
  type ArtifactTurnDispatch,
  gitEnvironmentValidator,
  type KeyedWorkflowOwner,
  WorkflowResultRollout,
  WorkflowResultService,
  type WorkflowWakeReason,
} from "./workflows/index.js";
import { BackendActivityJobs, type BackendActivityJob } from "./backend-activity-jobs.js";
import { HostSuspendDetector } from "./host-suspend-detector.js";
import { MachineLoadSampler } from "./machine-load.js";
import { PlannedStops } from "./planned-stop.js";
import { refreshHostClaudeLogin } from "./claude-host-login-refresh.js";
import { backendClaudeStateSignal, backendTmuxHookSignal } from "./claude-state-signal.js";
import { backendClaudeStateSettler } from "./claude-terminal-settle.js";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
import { Effect } from "effect";
import {
  beginShutdownStep,
  shutdownStep,
  stopStepNow,
  type ShutdownStepFailure,
} from "./shutdown-steps.js";

const log = createLogger("backend");
const capabilityLog = createLogger("capabilities");

/** How long shutdown waits for web annotations to close before going on without them. */
const WEB_ANNOTATIONS_CLOSE_TIMEOUT_MS = 5_000;
const STORAGE_CHECKPOINT_DRAIN_TIMEOUT_MS = 5_000;

const activityLog = createLogger("backend.activity");
const scheduledLog = createLogger("scheduler");
const buildPipelineLog = createLogger("build.pipeline");

/** Former activity-bundle cadence, per named job. */
const ACTIVITY_JOB_MS = 2_000;
/** Elapsed maintenance deadline (coordinator repair, retention, tab cleanup). */
const MAINTENANCE_JOB_MS = 60_000;
/** Retries and deadlines of Orkestrator's status questions, both in tens of seconds. */
const HOME_STATUS_JOB_MS = 10_000;
/** Safety cadence for rename intent when none is pending. */
const RENAME_SAFETY_MS = 30_000;
/**
 * Safety cadence for the tmux queue drain when its last pass found no queue
 * with work; a prompt-queue change wakes it at once (efficiency 2001, L-4).
 */
const TMUX_QUEUE_SAFETY_MS = 30_000;
import {
  compileWebAnnotationBrief,
  composeWebAnnotationDispatchText,
  WebAnnotationDispatchAdapter,
  WebAnnotationRollout,
  WebAnnotationService,
  WEB_ANNOTATION_GC_EVERY_TICKS,
  type WebAnnotationToolHost,
} from "./web-annotations/index.js";
import { McpManagementService } from "./mcp-management/index.js";
import {
  createCapabilityEnvironmentAuthority,
  createCapabilityService,
  remoteScopedEnvironments,
  type CapabilityNodeAccess,
} from "./capabilities/index.js";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { reapOrphanedClaudeTmuxRuntimes, reapOrphanedLocalServers } from "./local-server-reaper.js";
import { claudeTmuxRuntimeRootPrefix } from "./tmux/index.js";
import { StorageService } from "./storage/service.js";
import { BackendRuntime, type BackendRuntimeOptions } from "./backend-runtime.js";
import { AgentToolsServer } from "./agent-tools.js";
import {
  attachTranscriptArtifactRuntime,
  createTranscriptArtifactService,
  type TranscriptArtifactRuntime,
  type TranscriptArtifactService,
  type TranscriptArtifactToolHost,
} from "./transcript-artifacts/index.js";
import { APP_VERSION, BUILD_COMMIT, DOCKER_IMAGE } from "./constants.js";
import { type BackendProfile } from "@orkestrator/protocol/backend-profile";
import { HostMaintenanceService } from "./host-maintenance.js";
import { readImageStatus, readRestartImpact, readToolStatus } from "./host-maintenance-readers.js";
import { readNodeSetup, readRestartFacts } from "./node-setup.js";
import { applyGhChannel, fetchReleasePins } from "./host-maintenance-tasks.js";
import {
  ControlMcpServer,
  controlMcpPortOverride,
  type ControlMcpEndpointState,
  type ControlMcpInfo,
  type ControlMcpSettings,
} from "./control-mcp/index.js";
import { isDefaultDataDir } from "../data-dir.js";
import { installStorageEventFanout } from "./backend-event-fanout.js";
import { InterruptionNotice } from "./interruption-notice.js";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { FRONTEND_AGENT_ACTIVITY_LEASE_MS } from "@orkestrator/protocol/agent-activity";
import { BuildPipelineService } from "./build-pipeline/service.js";
import {
  isAgentTurnEndTransition,
  nativeAgentSessionStorageKey,
  NativeAgentService,
} from "./native-agent/service.js";
import { openCode2EnvironmentServer } from "./opencode2/container-server-lifecycle.js";
import { openCode2WorkerMailbox } from "./opencode2/index.js";
import {
  nativeRegistryPending,
  openCodeWorkflowDependencies,
  storedCompactionNotes,
} from "./native-agent/index.js";
import { detachWorkflowBridges } from "./native-agent/provider.js";
import {
  authenticatePipelineWorkerMailCapability,
  BuildPipelineActivity,
  readEnvironmentBranchPushState,
  readPublicationState,
  readLocalResolutionState,
} from "./build-pipeline/index.js";
import {
  createSessionTitleService,
  sessionTitleGenerationEnabled,
} from "./session-title-service.js";
import {
  createAgentVoiceChatReplier,
  type AgentVoiceChatReplier,
} from "./agent-voice-chat-replies.js";
import {
  dispatchMultiReviewAddressFindingsPrompt,
  recoverMissingMultiReviewAddressFindingsSession,
} from "./review/address-findings-dispatch.js";
import type { AddressFindingsPackageVerifier } from "./review/index.js";
import { MultiReviewService } from "./review/service.js";
import { FeaturePlanningService } from "./features/index.js";
import { PromptQueueDrainer } from "./prompt-queue-drainer.js";
import { AgentRegistry } from "./agent-registry.js";
import { AgentMailService } from "./agent-mail-service.js";
import { ProjectGitService } from "./project-git-service.js";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { Environment, PersistedNativeAgentSession } from "./models.js";
import {
  closeEnvironmentCleanupStorage,
  ENVIRONMENT_LIFECYCLE_DRAIN_TIMEOUT_MS,
  EnvironmentLifecycleTaskTracker,
  PendingUserRequestTracker,
  reconcileInterruptedEnvironmentLifecycleTasks,
  StoredFailureCorrection,
} from "./environments/index.js";
import {
  recoverInterruptedEnvironmentMoves,
  releaseStrandedMoveLocks,
} from "./environments/move.js";
import { recoverInterruptedProjectMoves } from "./commands/project-move-journal.js";
import { sweepRemovedProjectContentAtStartup } from "./removed-project-content-sweep.js";
import { createBackendChangeTracking } from "./change-tracking/index.js";
import {
  cancelScheduledEnvironmentCleanup,
  runStartupEnvironmentCleanup,
} from "./environments/cleanup-reconciler.js";
import { LinearFileService } from "./linear/index.js";
import {
  GraphTemplateService,
  GraphArtifactStore,
  GraphBranchWorktreeJanitor,
  GraphBranchWorktrees,
  createGraphGateExecutor,
  createGraphMergeExecutor,
  createGraphHumanExecutor,
  GraphHumanAnswers,
  GraphRunAttention,
  GraphRunService,
  GraphRunLaunchService,
  GraphNodeSystemExecutor,
  createGraphEnvironmentShell,
  graphPushedCommitOfEffectKey,
  GraphRunEnvironmentProvisioner,
  installGraphAgentExecutor,
  type GraphAgentWiring,
  createGraphRunTranscriptCapture,
  GraphAgentProviders,
  graphAgentBridgeConnection,
  GraphDescribeService,
  GraphMockRuns,
  installGraphMockExecutors,
} from "./graph/index.js";
import { configuredMultiReviewEngine, MultiReviewGraphEngine } from "./review/graph-engine.js";
import { launchSettingsTiers } from "./control-shared-actions.js";
import { STRUCTURED_OUTPUT_PROVIDER_VALUES } from "@orkestrator/protocol/workflow-results";
import {
  assertNoOtherWorkflowWriting,
  withWorkspaceCodeRewindReservation,
} from "./workspace-code-rewind.js";
import { WorkspaceWriters } from "./workspace-writers.js";
import {
  getGitHubPullRequest,
  pullRequestChangesRequested,
  readFailedChecks,
  readMergeTarget,
  resolveGitHubToken,
  resolveGitHubTokenStrict,
  resolveOutcome,
} from "./git/index.js";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import { resolveTabsSettled } from "./git/pr-auto-merge-resolve-settled.js";
import { PrAutoMergeController } from "./git/pr-auto-merge.js";
import {
  createMergeDecisionService,
  unmetRequiredChecksMessage,
  type MergeDecisionService,
} from "./merge-decisions/index.js";
import { autoPipelineToolHost, createAutoPipelineService } from "./auto-pipeline-wiring.js";
import { AutoPipelineService, onAutoPipelineChange } from "./auto-pipeline.js";
import {
  CredentialService,
  credentialVaultPreference,
  openCredentialVault,
} from "./credentials/index.js";
import { createCredentialHost } from "./credentials-host.js";
import path from "node:path";

/**
 * One observed attempt of an activity-sweep step that has no overlap guard of
 * its own. A synchronous throw still escapes exactly as it did unobserved.
 */
function observeSweepStep(kind: RecurringJobKind, run: () => unknown): Promise<unknown> {
  recurringWorkMetrics.requested(kind);
  return recurringWorkMetrics.observe(kind, () => Promise.resolve(run()));
}

export class OrkestratorBackend {
  private readonly logScope = crypto.randomUUID();
  private readonly commands = createCommandRegistry();
  private githubDelivery?: GitHubDeliveryWorker;
  private readonly context: CommandContext;
  private readonly buildPipelines: BuildPipelineService;
  private readonly nativeAgents: NativeAgentService;
  /**
   * The push event layer (docs/architecture/push-events.md): the gateway opens
   * a connection here per event stream; topics observe what clients subscribe.
   */
  readonly push: BackendPush;
  /** The `workflow` topic's `auto-pipeline` reads; built once the context exists. */
  private autoPipelineReadService: AutoPipelineService | null = null;
  private stopAutoPipelineWakes: (() => void) | null = null;
  private readonly stopRemoteCoordinatorEvents: () => void;
  private readonly multiReviews: MultiReviewService;
  private readonly featurePlanning: FeaturePlanningService;
  private readonly coordinators: CoordinatorService;
  private readonly userCommands: UserCommandService;
  private readonly graphTemplates: GraphTemplateService;
  /** Graph runs on the keyed `graph-run` domain (items 202, 203). */
  private readonly graphRuns: GraphRunService;
  private readonly graphSystemExecutor: GraphNodeSystemExecutor;
  /** Merges ready pull requests and resolves conflicts for `autoMerge` environments. */
  private readonly prAutoMerge: PrAutoMergeController;
  private readonly mergeDecisions: MergeDecisionService;
  private readonly graphAgents: GraphAgentWiring;
  /** Launches saved templates from every surface (item 214). */
  private readonly graphLaunches: GraphRunLaunchService;
  /** Multi Review on the graph runtime (item 301); set once the graph services exist. */
  private multiReviewGraph: MultiReviewGraphEngine | null = null;
  private readonly graphDescribe: GraphDescribeService;
  private readonly graphDescribeProviders: GraphAgentProviders;
  private readonly goalVerifier: NativeAgentGoalVerifier;
  private readonly goalVerifierProviders: GraphAgentProviders;
  private readonly suborks: NativeAgentSuborkService;
  private readonly suborkProviders: GraphAgentProviders;
  /** Mock run launches and their retention (item 213). */
  private readonly graphMock: GraphMockRuns;
  /** Waiting graph runs in the sidebar: activity and attention (item 208). */
  private readonly graphRunAttention: GraphRunAttention;
  private readonly storedFailureCorrection: StoredFailureCorrection;
  /** Working pipe branches in every sidebar, including other machines'. */
  private readonly buildPipelineActivity: BuildPipelineActivity;
  private readonly agentHumanPrompts: AgentHumanPromptMonitor;
  private readonly pendingUserRequests: PendingUserRequestTracker;
  /** Command-node registry and leaf attachments. */
  readonly nodes: NodeService;
  readonly nodePortal: NodePortal;
  readonly nodeCoordination: NodeCoordination;
  /** Shared usage readings with the nodes this one controls (command node). */
  readonly usageSync: NodeUsageSync;
  private usageSyncTimer: ReturnType<typeof setInterval> | null = null;
  /** Origins clients load this node's UI from; registered on attached leaves. */
  private portalOriginsSource: () => string[] = () => [];
  /** How another node reaches this one, for handing it to a new command node. */
  private selfAccessSource: () => Promise<{ token: string | null; origins: string[] }> =
    async () => ({ token: null, origins: [] });
  private readonly projectGit: ProjectGitService;
  private readonly promptQueues: PromptQueueDrainer;
  private readonly agentMail: AgentMailService;
  private readonly environmentLifecycleTasks: EnvironmentLifecycleTaskTracker;
  private readonly runtime: BackendRuntime;
  private readonly applicationLogging: InstalledApplicationLogging | null;
  private stopLogPolicyListener: (() => void) | null = null;
  private automaticToolInstaller: AutomaticToolInstaller | null = null;
  private readonly environmentLifecycleDrainTimeoutMs: number;
  private readonly webAnnotationsCloseTimeoutMs: number;
  private readonly workflowResults: WorkflowResultService;
  private readonly agentToolsPort: number | undefined;
  /** Reports startup phases (`backend-startup-progress.ts`); a no-op unless the caller passes one. */
  private readonly startupProgress: BackendStartupProgress;
  /** Remote-initiated updates of this host; see host-maintenance.ts. */
  readonly hostMaintenance: HostMaintenanceService;
  /** Persists compatibility-path usage; see compatibility-path-usage.ts. */
  private readonly compatibilityPathSink: CompatibilityPathUsageSink;
  /** Absent in `bun test` backends unless injected: probing runs real Docker commands. */
  private readonly containerHostReachability: ContainerHostReachabilityService | undefined;
  private readonly workflowResultRollout: WorkflowResultRollout;
  /**
   * Bounded `workflow-provider` admission shared by every keyed workflow
   * owner (step 08): a pass holds one slot for its environment while it
   * reads providers, so many active workflows cannot all hit providers at once.
   */
  private readonly workflowAdmission = new WorkAdmissionPool({ name: "workflow-provider" });
  private readonly webAnnotations: WebAnnotationService;
  private readonly webAnnotationRollout: WebAnnotationRollout;
  /** Durable transcript artifacts (revisions, receipts, publications). */
  readonly transcriptArtifacts: TranscriptArtifactService;
  private transcriptArtifactRuntime: TranscriptArtifactRuntime | null = null;
  private readonly transcriptArtifactRuntimeEnabled: boolean;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  /** Agent-test profiles only (#2086); see `agent-test-dispatch-hold.ts`. */
  private uninstallDispatchHold?: () => void;
  /** Agent-test profiles only: a spec's shortened periods (`agent-test-timing.ts`). */
  private readonly agentTestTiming: AgentTestTiming | undefined;
  private activityLeaseSweep: ReturnType<typeof setInterval> | null = null;
  private hostSuspendDetector: HostSuspendDetector | null = null;
  private readonly machineLoad: MachineLoadSampler;
  /** Stops asked for: this process's own, and what the previous one explains. */
  private readonly plannedStops: PlannedStops;
  readonly diagnostics: BackendDiagnostics;
  private accountAutoSwitch!: AgentAccountAutoSwitcher;
  private usageLimitNotices!: CoordinatorUsageLimitNotices;
  /** Wakes of an idle coordinator whose standing instruction is active. */
  private standingWakes!: CoordinatorStandingWakes;
  private claudeLoginKeeper: ContainerClaudeLoginKeeper | null = null;
  private codexLoginRefresher: ((home: string) => Promise<void>) | null = null;
  private containerLoginFileWatcher: ContainerLoginFileWatcher | null = null;
  /** Step 08 named due jobs: the activity bundle and maintenance. */
  private activityJobs: BackendActivityJobs | null = null;
  private readonly activityJobClock:
    { now: () => number; timers: import("./recurring/index.js").RecurringTimerFactory } | undefined;
  private setupStartupReconciled = false;
  /**
   * The first pass of the startup cleanup sweeps, which read every
   * environment. Never awaited by startup; held so tests that measure
   * owner-scoped reads can wait it out instead of racing it. Not private:
   * nothing in this class reads it.
   */
  startupCleanupPass: Promise<void> | null = null;
  private terminalStartupReconciled = false;
  private readonly reapPidServers: typeof reapOrphanedLocalServers;
  private readonly reapTmuxRuntimes: typeof reapOrphanedClaudeTmuxRuntimes;
  private readonly agentTools: Pick<
    AgentToolsServer,
    "connection" | "revokeEnvironment" | "start" | "stop"
  > &
    Partial<
      Pick<
        AgentToolsServer,
        | "setGoalToolHost"
        | "setSuborkToolHost"
        | "setMachineToolHost"
        | "setCredentialToolHost"
        | "setAutoPipelineToolHost"
        | "revokeTab"
        | "workflowResultConnection"
        | "servicePort"
        | "signLoopbackProbe"
        | "issueStateSignal"
        | "issueWorktreeSignal"
        | "issueTmuxHookSignal"
        | "callToolAs"
        | "listToolsAs"
        | "setScheduledJobs"
      >
    >;
  private readonly scheduledJobs: ScheduledJobService;
  /** Told when an agent starts, stops or waits (the turn events). */
  private readonly agentActivityListeners = new Set<() => void>();
  private readonly richInteractions: RichInteractionService;
  /** Agent credentials; set once the vault opens during `init`. */
  private credentials: CredentialService | null = null;
  /** Experimental self-improvement runs; idle while its switch is off. */
  private readonly selfImprovement: SelfImprovementService;
  /** Unsubscribes the container lifecycle reactor (`containers/lifecycle-events.ts`). */
  private removeContainerLifecycleListener: (() => void) | null = null;
  /** Writes agent voice chat replies for Control MCP; created with the command context. */
  private agentVoiceChatReplier: AgentVoiceChatReplier | null = null;
  private readonly controlMcp: Pick<
    ControlMcpServer,
    | "getInfo"
    | "getSettings"
    | "rotateToken"
    | "createCredential"
    | "rotateCredential"
    | "revokeCredential"
    | "issueCoordinatorCredential"
    | "revokeCoordinatorCredentials"
    | "start"
    | "stop"
  > &
    Partial<
      Pick<
        ControlMcpServer,
        | "callCoordinatorTool"
        | "listCoordinatorTools"
        | "credentialPolicy"
        | "getEndpointState"
        | "onStateChange"
      >
    >;

  constructor(options: {
    dataDir: string;
    /** This process's own log writer; null or absent when the desktop records its output. */
    applicationLogging?: InstalledApplicationLogging | null;
    toolchainBinDir: string;
    appRoot: string;
    resourceRoot: string;
    runtimeFlavor?: "production" | "development" | "agent-test";
    worktreeDir?: string;
    dockerImage?: string;
    strictDockerOwner?: boolean;
    credentialSources?: import("@orkestrator/protocol/agent-platforms").AgentPlatform[];
    /** Exact agent tools port (`--agent-tools-port`); a busy one fails startup. */
    agentToolsPort?: number;
    /** Told as `init()` reaches each startup phase (see `backend-startup-progress.ts`). */
    onStartupPhase?: BackendStartupProgress;
    /** Told while a database is being upgraded, which blocks this process. */
    onDatabaseUpgrade?: DatabaseUpgradeListener;
    /**
     * The event transport (the gateway's fan-out). Read at emit time; the
     * backend wraps it in its typed, checked `BackendEmit`.
     */
    emit: BackendEventSink;
    /** How this process was started, for the setup part of its diagnostics. */
    runsAs?: CommandContext["runsAs"];
    /** What applies remote update requests on this host (default: nothing). */
    hostUpdater?: import("@orkestrator/protocol/host-maintenance").HostUpdaterKind;
    /** What restarts this host when asked, where that is not what updates it. */
    hostRestarter?: import("@orkestrator/protocol/host-maintenance").HostUpdaterKind;
    /** The standalone launcher's record of a release it rolled back. */
    hostRollbackEvidence?: () => import("./host-maintenance.js").HostRollbackEvidence | null;
    startupReapers?: {
      localServers?: typeof reapOrphanedLocalServers;
      claudeTmuxRuntimes?: typeof reapOrphanedClaudeTmuxRuntimes;
    };
    agentTools?: Pick<AgentToolsServer, "connection" | "revokeEnvironment" | "start" | "stop"> &
      Partial<
        Pick<
          AgentToolsServer,
          | "setGoalToolHost"
          | "setSuborkToolHost"
          | "setMachineToolHost"
          | "setCredentialToolHost"
          | "setAutoPipelineToolHost"
          | "revokeTab"
          | "workflowResultConnection"
          | "servicePort"
          | "signLoopbackProbe"
          | "issueStateSignal"
          | "issueWorktreeSignal"
          | "issueTmuxHookSignal"
          | "callToolAs"
          | "listToolsAs"
          | "setScheduledJobs"
        >
      >;
    controlMcp?: Pick<
      ControlMcpServer,
      | "getInfo"
      | "getSettings"
      | "rotateToken"
      | "createCredential"
      | "rotateCredential"
      | "revokeCredential"
      | "issueCoordinatorCredential"
      | "revokeCoordinatorCredentials"
      | "start"
      | "stop"
    > &
      Partial<
        Pick<
          ControlMcpServer,
          | "callCoordinatorTool"
          | "listCoordinatorTools"
          | "credentialPolicy"
          | "getEndpointState"
          | "onStateChange"
        >
      >;
    environmentLifecycleTasks?: EnvironmentLifecycleTaskTracker;
    /** Test seam: process state owned by this backend instance. */
    runtime?: BackendRuntime;
    /**
     * Test seam: the Docker followers' spawns, passed to the runtime this
     * backend builds (ignored with `runtime`).
     */
    dockerFollowers?: Pick<BackendRuntimeOptions, "containerOom" | "containerLogs">;
    environmentLifecycleDrainTimeoutMs?: number;
    /**
     * Test seam: how long shutdown waits for web annotations to close. A test
     * passes a delay no other timer uses, so it observes only this cap.
     */
    webAnnotationsCloseTimeoutMs?: number;
    /** Test seam: the activity jobs' monotonic clock and timers. */
    activityJobClock?: {
      now: () => number;
      timers: import("./recurring/index.js").RecurringTimerFactory;
    };
    /** Test seam; defaults to a Docker-backed checker outside `bun test`. */
    containerHostReachability?: ContainerHostReachabilityService;
    /**
     * Start the artifact preview runtime (headless browser runner, content
     * listener). Defaults to on outside `bun test`.
     */
    transcriptArtifactRuntime?: boolean;
    /** `--command-node`: command-node registration is always enabled. */
    commandNode?: boolean;
    /** The controller key pair the desktop keeps; absent, one is made per process. */
    nodeShellSigner?: NodeServiceOptions["shellSigner"];
    /** Test seam: node links (fetch, SSH, timers). */
    nodeLinks?: Pick<NodeServiceOptions, "fetchImpl" | "createSsh" | "timers" | "heartbeatMs">;
  }) {
    const emit = createBackendEmit((event, payload) => {
      options.emit(event, payload);
      // After delivery, and never throwing into the emitter: a topic only
      // wakes the observer of the session an event names.
      try {
        this.push?.observeEvent(event, payload);
      } catch (error) {
        log.warn("push.observe-event-failed", { error: formatLogError(error) });
      }
    });
    this.activityJobClock = options.activityJobClock;
    const storage = new StorageService(options.dataDir, { onUpgrade: options.onDatabaseUpgrade });
    this.push = new BackendPush({
      inlineChanges: pushInlineChangesEnabled(process.env),
      nativeAgents: () => this.nativeAgents,
      sessionExists: async (environmentId, agent, logicalSessionKey) => {
        const session = await storage.getNativeAgentSession(
          nativeAgentSessionStorageKey(
            environmentId,
            agent as BuildPipelineAgent,
            logicalSessionKey,
          ),
        );
        return (
          session !== null &&
          session !== undefined &&
          session.environmentId === environmentId &&
          session.agent === agent &&
          session.logicalSessionKey === logicalSessionKey
        );
      },
      // The `environment` topic compares what `get_environment` and the
      // sidebar's `get_agent_registry` read; the registry is built later, so
      // it is looked up at read time.
      environments: {
        readEnvironment: async (environmentId) =>
          ((await storage.getEnvironment(environmentId)) as Record<string, unknown> | null) ?? null,
        readRegistry: async (environmentId) => {
          const registry = this.context?.agentRegistry;
          if (!registry) throw new Error("Agent registry is unavailable");
          return registry.snapshot({ environmentId }, { includePending: true });
        },
      },
      // The `workflow` topic compares each subscribed run's record revision
      // and phase; the record's own `resource-changed` wakes it.
      // `auto-pipeline` keys compare the toolbar offer and a tab's draft
      // state; the service announces its own changes (below).
      workflows: {
        readSummary: createWorkflowSummaryReader(storage, () => this.autoPipelineReads()),
      },
      // The `review-transcript` topic reads the Multi Review record; the
      // service is built later, so it is looked up at read time.
      reviewTranscripts: {
        readTarget: async (key) => {
          if (!this.multiReviews) throw new Error("Multi Review is unavailable");
          return this.multiReviews.transcriptPushTarget(key);
        },
        bridgeAnnounces: (target) => this.multiReviews?.transcriptBridgeAnnounces(target) ?? false,
        probeTranscript: async (key, token) => {
          if (!this.multiReviews) throw new Error("Multi Review is unavailable");
          return this.multiReviews.transcriptPushProbe(key, token);
        },
      },
    });
    this.stopAutoPipelineWakes = onAutoPipelineChange(storage, (environmentId) =>
      this.push.workflows?.wakeAutoPipeline(environmentId),
    );
    // History survives a restart through one database row (#2287).
    this.plannedStops = new PlannedStops(storage.plannedStops, {
      version: APP_VERSION,
      commit: BUILD_COMMIT,
    });
    this.machineLoad = new MachineLoadSampler({
      historyStore: {
        load: () => storage.machineLoadHistory.loadMachineLoadHistory(),
        save: (document) => storage.machineLoadHistory.saveMachineLoadHistory(document),
      },
      alsoSample: async () => this.context.machineCondition?.sampleDisks(),
    });
    this.compatibilityPathSink = compatibilityPathUsageDatabaseSink(options.dataDir);
    compatibilityPathUsage.attach(this.compatibilityPathSink);
    this.workflowResults = new WorkflowResultService(options.dataDir);
    this.agentToolsPort = options.agentToolsPort;
    this.startupProgress = options.onStartupPhase ?? (() => undefined);
    this.hostMaintenance = new HostMaintenanceService({
      dataDir: options.dataDir,
      updater: options.hostUpdater ?? "none",
      restarter: options.hostRestarter,
      version: APP_VERSION,
      emit,
      rollbackEvidence: options.hostRollbackEvidence,
      restart: readRestartFacts(options.runsAs, options.dataDir),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      onCheck: (latestVersion, isCurrent) => {
        if (!latestVersion || latestVersion === APP_VERSION) return;
        void fetchReleasePins(latestVersion).then((pins) => {
          if (pins && isCurrent()) this.hostMaintenance.setNextRelease(pins);
        });
      },
    });
    this.workflowResultRollout = new WorkflowResultRollout(
      async () => (await storage.loadConfig()).global.workflowResultTools,
    );
    const design = new DesignService(options.dataDir, emit);
    const previews = new PreviewRuntime({
      storage,
      emit,
      strictDockerOwner: options.strictDockerOwner ?? false,
      // Read at call time: `this.runtime` is assigned below.
      managedProcessRoots: () => [
        ...this.runtime.terminals.localProcessRoots(),
        ...this.runtime.localServers.localProcessRoots(),
      ],
    });
    this.agentTools =
      options.agentTools ?? new AgentToolsServer(storage, "0.0.0.0", this.workflowResults, design);
    this.containerHostReachability =
      options.containerHostReachability ??
      (process.env.NODE_ENV === "test"
        ? undefined
        : new ContainerHostReachabilityService({
            servicePort: () => this.agentTools.servicePort?.() ?? null,
            signLoopbackProbe: (challenge) => this.agentTools.signLoopbackProbe?.(challenge),
            ownerNamespace: dockerOwnerNamespace(options.dataDir),
            creator: probeCreator(options.runtimeFlavor ?? "production", options.dataDir),
            fallbackImage: () => options.dockerImage ?? DOCKER_IMAGE,
            // Read lazily: the gateway that receives events is created after init.
            emit,
            prepareContainer: async (containerId) => {
              await prepareContainerAgentToolsRoute(containerId, this.containerHostReachability);
              await ensureContainerHostServicePorts(
                containerId,
                this.agentTools.servicePort?.() ?? null,
              );
            },
            loadEnvironment: (environmentId) => storage.getEnvironment(environmentId),
          }));
    const assertAgentToolsReachable = this.containerHostReachability
      ? (environmentId: string, stage: string) =>
          this.containerHostReachability!.assertEnvironmentReachable(environmentId, stage)
      : undefined;
    const resolveAgentToolConnection = this.agentTools.workflowResultConnection
      ? (
          environmentId: string,
          projectId: string,
          target: "host" | "container",
          resultKey: string,
          provider?: import("@orkestrator/protocol/structured-output").StructuredOutputProvider,
        ) =>
          this.agentTools.workflowResultConnection!(
            environmentId,
            projectId,
            target,
            resultKey,
            provider,
          )
      : undefined;
    this.controlMcp =
      options.controlMcp ??
      new ControlMcpServer(
        options.dataDir,
        (command, args, invokeOptions) =>
          command === "get_node_diagnostics"
            ? this.readOwnDiagnostics(args, invokeOptions?.signal)
            : invokeOptions?.signal
              ? this.invoke(command, args, { signal: invokeOptions.signal })
              : this.invoke(command, args),
        {
          // Fixed for the installed app's default data directory; ephemeral for
          // tests, agent-test backends and every other data directory.
          port: controlMcpPortOverride(
            options.runtimeFlavor,
            process.env,
            isDefaultDataDir(options.dataDir),
          ),
          agentVoiceChatReply: (input) => {
            if (!this.agentVoiceChatReplier) {
              return Promise.reject(new Error("Agent voice chat replies are unavailable"));
            }
            return this.agentVoiceChatReplier.reply(input);
          },
          // Constructed after this; resolved per request.
          artifactTools: () => this.transcriptArtifacts ?? null,
        },
      );
    this.environmentLifecycleTasks =
      options.environmentLifecycleTasks ?? new EnvironmentLifecycleTaskTracker();
    this.applicationLogging = options.applicationLogging ?? null;
    // Agent-test profiles only: lets a live spec stop the backend inside the
    // prompt dispatch window. Undefined (nothing installed) everywhere else.
    const dispatchHold = agentTestDispatchHold({
      dataDir: options.dataDir,
      runtimeFlavor: options.runtimeFlavor,
    });
    if (dispatchHold) this.uninstallDispatchHold = installAgentTestDispatchHold(dispatchHold);
    // Agent-test profiles only: a spec may shorten the container tree cache
    // and the web annotation collection period (`agent-test-timing.ts`).
    // Undefined (the production constants) everywhere else.
    const timing = agentTestTiming({
      dataDir: options.dataDir,
      runtimeFlavor: options.runtimeFlavor,
    });
    this.agentTestTiming = timing;
    this.runtime =
      options.runtime ??
      new BackendRuntime({
        emit,
        gitHubConfig: storage,
        ...(timing
          ? {
              containerTreeMaxAgeMs: () =>
                timingValue(timing, "containerTreeMaxAgeMs", CONTAINER_TREE_MAX_AGE_MS),
            }
          : {}),
        // Docker-backed, so unit tests keep the unwatched bounds unless they inject one.
        worktreeSignal:
          process.env.NODE_ENV === "test" ? undefined : containerWorktreeSignalInstaller,
        prMonitor: { scheduleMergeCleanup: scheduleMergeCleanupRecovery },
        // Agent-test profiles only: lets a browser spec stage a delete failure.
        terminals: {
          survivesTermination: agentTestTerminalSurvival(options.dataDir),
          // Docker-backed: unit tests' container terminals name no real container.
          ...(process.env.NODE_ENV === "test"
            ? {}
            : { closeContainerShell: closeContainerTerminalShell }),
        },
        // Docker-backed, like the worktree signal: summary reads in unit tests
        // relay only what a `check_docker` answered.
        ...(process.env.NODE_ENV === "test"
          ? {}
          : { dockerAvailability: { probe: () => checkDockerAvailability() } }),
        tmux: {
          localClaudeConfigDirectory: tmuxLocalClaudeConfigDirectory,
          claudeStatePolls: {
            signal: backendClaudeStateSignal(),
            settle: backendClaudeStateSettler(),
          },
          hookSignal: backendTmuxHookSignal(),
        },
        // Read at call time: the keeper and the Codex refresher exist only
        // between init() and shutdown(); outside that nothing is asked.
        accounts: {
          localClaudeLoginRefresher: () => this.claudeLoginKeeper?.refreshLocalLoginIfDue(),
          hostClaudeLoginRefresher: () => this.claudeLoginKeeper?.refreshHostIfDue(),
          localCodexLoginRefresher: (home) => this.codexLoginRefresher?.(home),
        },
        ...options.dockerFollowers,
      });
    this.environmentLifecycleDrainTimeoutMs =
      options.environmentLifecycleDrainTimeoutMs ?? ENVIRONMENT_LIFECYCLE_DRAIN_TIMEOUT_MS;
    this.webAnnotationsCloseTimeoutMs =
      options.webAnnotationsCloseTimeoutMs ?? WEB_ANNOTATIONS_CLOSE_TIMEOUT_MS;
    // Backend-owned file-change tracking (docs/architecture/change-tracking.md):
    // one service per backend, fed by the environment scan owner, native
    // dispatch and bridge evidence. Started in init(), closed in shutdown().
    if (!this.runtime.changeTracking) {
      this.runtime.attachChangeTracking(
        createBackendChangeTracking({
          dataDir: options.dataDir,
          onDatabaseUpgrade: options.onDatabaseUpgrade,
          storage,
          emit,
          diffStats: this.runtime.diffStats,
        }),
      );
    }
    storage.workHistory.attachChangeSizeSource(
      (environmentId) =>
        this.runtime.diffStats.service
          .snapshot()
          .find((entry) => entry.environmentId === environmentId)?.stats,
    );
    // The node portal is created below; a change before then has no self summary to refresh.
    installStorageEventFanout(storage, emit, (change) =>
      this.nodePortal?.readModel.noteLocalEvent(RESOURCE_CHANGED_EVENT, change),
    );
    const interruptionNotice = new InterruptionNotice((id) => storage.getEnvironment(id));
    storage.addEnvironmentAttentionListener((event) => interruptionNotice.hold(event));
    const context = {
      storage,
      interruptionNotice,
      design,
      previews,
      toolchainBinDir: options.toolchainBinDir,
      appRoot: options.appRoot,
      resourceRoot: options.resourceRoot,
      runtimeFlavor: options.runtimeFlavor ?? "production",
      worktreeDir: options.worktreeDir,
      dockerImage: options.dockerImage,
      strictDockerOwner: options.strictDockerOwner ?? false,
      credentialSources: new Set(options.credentialSources ?? []),
      emit,
      agentTools: this.agentTools,
      // Auto-pipeline drafting reads structured results through the context.
      workflowResults: this.workflowResults,
      containerHostReachability: this.containerHostReachability,
      controlMcp: this.controlMcp,
      environmentLifecycleTasks: this.environmentLifecycleTasks,
      runtime: this.runtime,
      hostMaintenance: this.hostMaintenance,
      runsAs: options.runsAs,
    } as CommandContext;
    context.notifyAgentTurnCompleted = async (environmentId: string) => {
      const handler = this.commands.get("pr_monitor_agent_turn_completed");
      if (!handler) return;
      await handler({ environmentId }, context);
    };
    context.probeAgentCreatedPullRequest = async (environmentId: string) => {
      const handler = this.commands.get("pr_monitor_probe_environment");
      if (!handler) return;
      await handler({ environmentId }, context);
    };
    context.deleteWorkflowResultsByEnvironment = (environmentId: string) =>
      this.workflowResults.deleteByEnvironment(environmentId);
    this.context = context;
    context.keptTestOutput = new KeptTestOutputReader(
      storage.keptTestResults,
      (environmentId, runId, commandId) =>
        readReviewValidationOutput(environmentId, runId, commandId, context),
    );
    // Never under `bun test`: a reply run would use this machine's real agent login.
    this.agentVoiceChatReplier = createAgentVoiceChatReplier(context);
    context.runtime.gitHubCli.pin(() => resolveManagedBinary(context, "gh"));
    context.readSetup = () => readNodeSetup(context);
    context.machineCondition = createMachineCondition(context);
    this.hostMaintenance.setReaders({
      impact: () => readRestartImpact(context),
      tools: () => readToolStatus(context, this.hostMaintenance.ghChannel()),
      image: () => readImageStatus(context),
    });
    // User `!` commands and the prompts waiting on the user. One registry,
    // fed by every detector; it publishes a hint per environment and tells
    // the owning coordinator about agent commands that need the user.
    const humanPrompts = new HumanPromptRegistry();
    context.humanPrompts = humanPrompts;
    humanPrompts.subscribe((change) => {
      storage.announceHumanPrompts(change.entry.environmentId);
      if (change.type !== "set" || change.previous?.prompt.key === change.entry.prompt.key) return;
      void this.coordinators.noteWorkerHumanPrompt(change.entry).catch((error: unknown) => {
        log.warn("notice.failed", {
          step: "coordinator-human-prompt",
          error: formatLogError(error),
        });
      });
    });
    this.userCommands = new UserCommandService({
      prompts: humanPrompts,
      resolve: (environmentId, tabId) => resolveUserCommandLaunch(context, environmentId, tabId),
      announce: (environmentId, tabId) => storage.announceUserCommands(environmentId, tabId),
    });
    context.userCommands = this.userCommands;
    this.graphTemplates = new GraphTemplateService({ storage });
    context.graphTemplates = this.graphTemplates;
    this.agentHumanPrompts = new AgentHumanPromptMonitor({
      prompts: humanPrompts,
      workingSessions: async () => {
        const [sessions, environments] = await Promise.all([
          storage.readNativeAgentSessionsSnapshot(),
          storage.readEnvironmentsSnapshot(),
        ]);
        const local = new Set(
          environments
            .filter((environment) => environment.environmentType === "local")
            .map((environment) => environment.id),
        );
        return sessions
          .filter(
            (session) =>
              session.owner?.kind !== "coordinator" &&
              this.nativeAgents?.sessionActivitySnapshot(
                session.environmentId,
                session.agent,
                session.logicalSessionKey,
              ) === "working",
          )
          .map((session) => ({
            environmentId: session.environmentId,
            agent: session.agent,
            logicalSessionKey: session.logicalSessionKey,
            local: local.has(session.environmentId),
          }));
      },
      contentRevision: (session) =>
        this.nativeAgents.humanPromptContentRevision(
          session.environmentId,
          session.agent as BuildPipelineAgent,
          session.logicalSessionKey,
        ),
      projection: (session) =>
        this.nativeAgents.humanPromptOutputIfRunning(
          session.environmentId,
          session.agent as BuildPipelineAgent,
          session.logicalSessionKey,
        ),
      readFileTail: readTaskOutputTail,
    });
    this.coordinators = new CoordinatorService(
      storage,
      () => this.controlMcp.getSettings(),
      undefined,
      async (environmentId, tabId) => {
        // A build pipeline worker's turn, read from its pipeline: an ended
        // worker reads idle, so a delegation to it settles.
        if (isPipelineWorkerTabId(tabId)) {
          const status =
            (await this.buildPipelines.workerMail.state(environmentId, tabId)) ??
            (await this.multiReviews.workerMail.state(environmentId, tabId));
          return status === "running" ? "working" : status === null ? "unknown" : "idle";
        }
        return (await workerSessionActivity(storage, this.nativeAgents, environmentId, tabId)).turn;
      },
      {
        lastAssistantExcerpt: (environmentId, tabId) =>
          this.lastAssistantExcerpt(environmentId, tabId),
        workerBackgroundWork: async (environmentId, tabId) =>
          (await workerSessionActivity(storage, this.nativeAgents, environmentId, tabId))
            .backgroundWorkPending,
        waitingBlocker: (environmentId, tabId) => this.waitingBlocker(environmentId, tabId),
        holdWaitingPlan: (environmentId, tabId) =>
          holdWorkerPlan(this.context, environmentId, tabId),
        workerPlan: async (environmentId, tabId) =>
          isPipelineWorkerTabId(tabId)
            ? undefined
            : readTabPlan(this.context, environmentId, tabId),
        workerNeedsHuman: (environmentId) => humanPrompts.hasEnvironmentPrompt(environmentId),
        // Followed pull requests: the monitor's announced state, never a GitHub call.
        prMonitorHealth: (environment) => {
          const announced = this.runtime.prMonitor.announcedStates();
          const state = announced.get(environment.id);
          return {
            ...this.runtime.prMonitor.relayedHealth(environment, announced),
            lastSuccessfulCheckAt: state?.lastSuccessfulCheckAt ?? null,
            lastSuccessfulCheckStartedAt: state?.lastSuccessfulCheckStartedAt ?? null,
          };
        },
        workerGoal: (environmentId, tabId) => workerSessionGoal(storage, environmentId, tabId),
        // Only for a follow an Autonomous merge refused for requested changes,
        // throttled by the status wakes: fail closed (still blocked) when unreadable.
        pullRequestChangesRequested: async (prUrl) => {
          const ref = parseGitHubPullRequestLink(prUrl);
          const token = await resolveGitHubToken(
            (await storage.loadConfig()).global,
            this.runtime.gitHubCli,
          );
          if (!ref || !token) return true;
          // Never log a GitHub error here: it can echo the credential.
          return pullRequestChangesRequested(token, ref, { cache: null }).catch(() => true);
        },
        // Only for a pull request GitHub blocks while "Require checks to pass"
        // is off, throttled by the status wakes.
        unmetRequiredChecks: (prUrl) =>
          unmetRequiredChecksMessage(prUrl, async () =>
            resolveGitHubToken((await storage.loadConfig()).global, this.runtime.gitHubCli),
          ),
        gitHubCli: this.runtime.gitHubCli,
      },
    );
    context.coordinators = this.coordinators;
    this.nodes = new NodeService({
      storage,
      emit,
      forceRegistration: options.commandNode === true,
      portable: portableWorker(),
      ...(options.nodeShellSigner ? { shellSigner: options.nodeShellSigner } : {}),
      resolveGitHub: async () =>
        resolveGitHubTokenStrict((await storage.loadConfig()).global, this.runtime.gitHubCli),
      clearWorkerGitHub: (onlyIf) => this.applyWorkerGitHub(null, false, { onlyIf }),
      portalOrigins: () => normalizePortalOrigins(this.portalOriginsSource()),
      selfAccess: () => this.selfAccessSource(),
      // Work this node's coordinators were waiting on there can no longer arrive.
      onNodesReleased: (nodes, reason) => void this.coordinators.nodesReleased(nodes, reason),
      ...(options.nodeLinks?.fetchImpl ? { fetchImpl: options.nodeLinks.fetchImpl } : {}),
      ...(options.nodeLinks?.timers ? { timers: options.nodeLinks.timers } : {}),
      ...(options.nodeLinks?.heartbeatMs ? { heartbeatMs: options.nodeLinks.heartbeatMs } : {}),
      ...((options.nodeLinks?.createSsh ?? createNodeSshFactory(options.dataDir))
        ? { createSsh: options.nodeLinks?.createSsh ?? createNodeSshFactory(options.dataDir)! }
        : {}),
      inheritableSettings: async () => pickHandedDownSettings((await storage.loadConfig()).global),
      enableAgentPlatforms: (platforms) => storage.enableAgentPlatforms(platforms),
      onInheritedSettingsChanged: () => {
        storage.announceInheritedSettingsChanged();
        for (const platform of AGENT_ACCOUNT_PLATFORMS) {
          // The ticks may have arrived, and every view of them re-reads on this.
          emit(agentAccountsChangedEvent, { platform });
          this.accountAutoSwitch?.nudge(platform);
        }
      },
    });
    context.machineLoad = this.machineLoad;
    this.diagnostics = new BackendDiagnostics({
      dataDir: options.dataDir,
      changeTracking: () => this.runtime.changeTracking,
    });
    context.diagnostics = this.diagnostics;
    context.nodes = this.nodes;
    // While a leaf, this node works with its command node's settings.
    storage.inheritedGlobalSettings = () => this.nodes.inheritedSettings.current();
    this.nodePortal = new NodePortal({
      nodes: this.nodes,
      emit,
      local: { invoke: (command, args = {}) => this.invoke(command, args) },
      // What this node's hello announces, without the hello's storage reads.
      selfHello: async () => ({ appVersion: APP_VERSION, domains: this.commands.helloDomains() }),
      fleetUpdatePolicy: {
        load: () => storage.nodes.loadFleetUpdatePolicy(),
        save: (policy) => storage.nodes.saveFleetUpdatePolicy(policy),
      },
      summaries: {
        load: () => storage.nodes.loadNodeSummariesCache(),
        save: (value) => storage.nodes.saveNodeSummariesCache(value),
      },
      outcomes: {
        load: () => storage.nodes.loadNodeOutcomes(),
        save: (value) => storage.nodes.saveNodeOutcomes(value),
      },
      ...(options.nodeLinks?.fetchImpl ? { fetchImpl: options.nodeLinks.fetchImpl } : {}),
    });
    context.nodePortal = this.nodePortal;
    // Windows subscribe to relayed nodes' keys through this node (design D10).
    this.nodePortal.pushSubscriptions.attachDownstream(this.push.hub);
    this.push.attachNodeSubscriptions(this.nodePortal.pushSubscriptions);
    this.nodeCoordination = new NodeCoordination({
      storage,
      nodes: this.nodes,
      portal: this.nodePortal,
      invoke: (command, args = {}) => this.invoke(command, args),
      emit,
      requestingTurnRuns: (request) => requestingTurnRuns(context, request),
    });
    context.nodeCoordination = this.nodeCoordination;
    context.homeStatus = new HomeStatusSender(context);
    context.remoteAccess = new RemoteAccess(this.nodes, storage);
    if (this.agentTools instanceof AgentToolsServer)
      this.agentTools.setRemoteAccess(context.remoteAccess);
    this.agentTools.setMachineToolHost?.({
      nodeId: () => this.nodes.selfIdentity(),
      name: async () => (await this.nodes.selfProfile()).displayName,
      load: () => this.machineLoad.report(),
    });
    this.usageSync = new NodeUsageSync({
      selfId: () => this.nodes.selfIdentity(),
      isCommandNode: () => this.nodes.mode() === "command",
      link: (nodeId) => (isBackendId(nodeId) ? this.nodes.link(nodeId) : null),
      connectedNodeIds: async () =>
        (await this.nodes.listNodes()).nodes
          .filter((node) => node.connection.state === "connected")
          .map((node) => node.nodeId),
      ownIdentities: () => listAgentAccountUsageIdentities(context),
      central: () => centralUsageReadings(context),
      storeCentral: (readings, ownIdentities) =>
        recordCentralUsageReadings(context, readings, ownIdentities),
    });
    context.usageSync = this.usageSync;
    // Agent Capabilities: the command node's authority over setups and
    // packages, and this machine's executor (docs/architecture/agent-capabilities-management.md).
    const capabilityNodes = {
      selfId: () => this.nodes.selfIdentity(),
      selfName: async () => (await this.nodes.selfProfile()).displayName,
      machines: async () =>
        (await this.nodes.listNodes()).nodes.map((node) => ({
          nodeId: node.nodeId,
          name: node.displayName || node.fallbackName,
          connected: node.connection.state === "connected",
        })),
      link: (nodeId) => (isBackendId(nodeId) ? this.nodes.link(nodeId) : null),
      isLeaf: () => this.nodes.isLeaf(),
      // Heartbeats reach a leaf every NODE_HEARTBEAT_MS while its command node is linked.
      controllerReachable: async () =>
        (await this.nodes.status()).controllers.some(
          (controller) => Date.now() - Date.parse(controller.lastContactAt) < 3 * NODE_HEARTBEAT_MS,
        ),
      // Which environments live on another machine, for project setups in its worktrees.
      remoteEnvironments: async (nodeId: string) =>
        remoteScopedEnvironments(await this.nodePortal.summaries([nodeId]), nodeId),
    } satisfies CapabilityNodeAccess;
    context.capabilities = createCapabilityService(context, capabilityNodes);
    // A leaf's containers are staged from the command node's manifest, and an
    // environment card on any machine is answered from the command node's receipts.
    context.capabilityEnvironments = createCapabilityEnvironmentAuthority(
      context,
      context.capabilities,
      capabilityNodes,
    );
    this.nodeCoordination.onNodeConnected((nodeId) =>
      context.capabilities?.noteNodeConnected(nodeId),
    );
    // The capability state and its single-writer epoch move with a command handover.
    this.nodes.setCapabilityHandover(context.capabilities.handoverHooks());
    // A leaf's native launch is resolved here, against the authoritative state.
    this.nodePortal.readModel.onNodeEvent((event, payload, nodeId) => {
      if (event === CAPABILITY_LAUNCH_REQUESTED_EVENT)
        void context.capabilities?.answerLeafLaunch(nodeId, payload);
      // A leaf creating a container, or showing an environment card, asks here.
      if (event === CAPABILITY_LEAF_REQUESTED_EVENT)
        void context.capabilityEnvironments?.answerLeafRequest(nodeId, payload);
    });
    // A leaf's own Kanban or Linear launch is admitted here, for that leaf.
    const ticketLaunches = new TicketLaunchAdmitter({
      selfId: () => this.nodes.selfIdentity(),
      isCommandNode: () => this.nodes.mode() === "command",
      link: (nodeId) => (isBackendId(nodeId) ? this.nodes.link(nodeId) : null),
      admit: (launch, nodeId) =>
        admitTicket(context, launch, nodeId, launch.requestId, undefined, launch),
    });
    this.nodePortal.readModel.onNodeEvent((event, payload, nodeId) =>
      ticketLaunches.handleNodeEvent(event, payload, nodeId),
    );
    this.nodePortal.readModel.onNodeEvent((event, payload) =>
      this.usageSync.handleNodeEvent(event, payload),
    );
    // Coordinator work on the nodes this one controls is read through the
    // node link, and their relayed changes settle it promptly.
    this.coordinators.setRemoteAccess(
      new NodeCoordinatorRemote({
        invokeOnNode: (input) => this.nodePortal.invokeOnNode(input),
        summaries: (nodeIds) => this.nodePortal.summaries(nodeIds),
        collectMail: (nodeId, from) =>
          from
            ? this.nodeCoordination.collector.collectFrom(nodeId as BackendId, from)
            : this.nodeCoordination.collector.collect(nodeId as BackendId),
        registeredNodeIds: () => this.nodes.registeredNodeIds(),
      }),
    );
    this.coordinators.noticeRouter.setOutbox({
      routeNotice: (projectId) => this.nodeCoordination.routeNotice(projectId),
      queueNotice: (controllerId, item) =>
        this.nodeCoordination.queueNotice(controllerId as BackendId, item),
    });
    this.nodeCoordination.setCoordinatorNotices(this.coordinators.noticeRouter.fromLeaf);
    // Coordinators refused this node while it was down hear that it is back.
    connectCoordinatorNodeWakes(this.nodeCoordination, this.coordinators);
    this.stopRemoteCoordinatorEvents = bridgeRemoteCoordinatorEvents({
      onNodeEvent: (listener) => this.nodePortal.readModel.onNodeEvent(listener),
      settleRemoteWorker: (nodeId, environmentId, completedTurns) =>
        this.coordinators.settleRemoteWorker(nodeId, environmentId, completedTurns),
      noteRemoteWorkflowChange: (nodeId, kind, id) =>
        this.coordinators.statusWakes.noteRemoteWorkflowChange(nodeId, kind, id),
      noteRemotePullRequestChange: (nodeId, environmentId) =>
        this.coordinators.statusWakes.notePullRequestChange(environmentId, nodeId),
      noteRemoteWorkDeleted: (nodeId, work) =>
        this.coordinators.statusWakes.noteRemoteWorkDeleted(nodeId, work),
    });
    // Per-turn transcript-artifact bookkeeping, shared by native turns and the
    // workflows that drive providers directly (workflows/artifact-turns.ts).
    // The artifact service is constructed after this; resolve it lazily.
    const artifactDispatch: ArtifactTurnDispatch = {
      beginTurn: (turn) => {
        const artifacts = this.transcriptArtifacts;
        if (!artifacts) return {};
        artifacts.noteDispatchedTurn(turn.environmentId, turn.conversationKey, turn.turnId);
        if (!turn.needsGrant) return {};
        return {
          grant: artifacts.mintArtifactGrant({
            environmentId: turn.environmentId,
            projectId: turn.projectId,
            conversationKey: turn.conversationKey,
            turnId: turn.turnId,
            providerSessionId: turn.providerSessionId,
          }).grant,
        };
      },
      settleTurn: (environmentId, conversationKey, turnId) => {
        const artifacts = this.transcriptArtifacts;
        if (!artifacts) return;
        artifacts.clearDispatchedTurn(environmentId, conversationKey, turnId);
        artifacts.revokeArtifactGrantsForTurn(environmentId, turnId);
      },
    };
    const artifactLedger = () => this.transcriptArtifacts ?? null;
    this.accountAutoSwitch = new AgentAccountAutoSwitcher({
      settings: () => autoSwitchSettings(context),
      snapshot: () => snapshotAgentAccountsForAutoSwitch(context),
      readUsage: (platform, accountId, { force }) =>
        readAgentAccountUsage(context, platform, accountId, {
          force,
          reader: (readContext, readPlatform, readOptions) =>
            readContext.runtime.accounts.readPlanUsage(readContext, readPlatform, readOptions),
        }),
      renewLogin: (platform, accountId) =>
        renewAgentAccountLogin(context, platform, accountId, {
          refresh: (account) => refreshHostClaudeLogin(context, account),
        }),
      switchAccount: (platform, accountId, automatic) =>
        applyAutomaticAccountSwitch(context, platform, accountId, automatic),
      sessionAccount: (environmentId, platform) =>
        readSessionAgentAccount(context, environmentId, platform),
      bridgeBusy: (environmentId, platform) =>
        this.nativeAgents.hasObservedLiveWork(environmentId, platform),
      notify: async ({ quietProjectId, ...notice }) => {
        // Work waiting for a reset may have somewhere to continue now.
        this.nativeAgents.usageLimitResumes.accountMoved(notice.platform);
        await this.coordinators.noticeRouter.deliverAutoSwitch(notice, "this machine", {
          coalesceMs: COORDINATOR_STATUS_COALESCE_MS,
          ...(quietProjectId ? { quietProjectId } : {}),
        });
      },
      noteKept: (platform, kept, expected) =>
        recordAgentAccountAutoSwitchKept(context, platform, kept, expected),
      onLimitStop: (report) => this.usageLimitNotices.noteStop(report),
    });
    context.accountAutoSwitch = this.accountAutoSwitch;
    this.usageLimitNotices = new CoordinatorUsageLimitNotices({
      storage,
      router: this.coordinators.noticeRouter,
      machine: async () => ({
        key: await this.nodes.selfIdentity(),
        name: (await this.nodes.selfProfile()).displayName,
      }),
      ...usageLimitAccountRouting({
        readSession: (environmentId, agent) =>
          readSessionAgentAccount(context, environmentId, agent),
        hasLiveWork: (environmentId, platform) =>
          this.nativeAgents.hasObservedLiveWork(environmentId, platform),
        machineKey: () => this.nodes.selfIdentity(),
        switcher: this.accountAutoSwitch,
      }),
    });
    this.coordinators.noticeRouter.setUsageLimitStops(this.usageLimitNotices);
    const standingSessionKey = (session: StandingWakeSession) =>
      nativeAgentSessionStorageKey(session.environmentId, session.agent, session.logicalSessionKey);
    this.standingWakes = new CoordinatorStandingWakes({
      storage,
      readings: this.coordinators.workReadings,
      host: standingWakeHost({
        readSession: (session) => storage.getNativeAgentSession(standingSessionKey(session)),
        // Both are built further down; no sweep runs before `init()`.
        nativeAgents: {
          mailInjectPresence: (input) => this.nativeAgents.mailInjectPresence(input),
          sessionActivitySnapshot: (...args) => this.nativeAgents.sessionActivitySnapshot(...args),
          sessionTurnActivitySnapshot: (...args) =>
            this.nativeAgents.sessionTurnActivitySnapshot(...args),
          sessionTurnOutcome: (input) => this.nativeAgents.sessionTurnOutcome(input),
        },
        runningSuborks: (session) =>
          this.suborks
            ?.views(standingSessionKey(session))
            ?.filter((call) => call.status === "running").length ?? 0,
        providerAllowed: (platform, projectId) =>
          this.coordinators.providerAllowed(platform, projectId),
        limits: this.accountAutoSwitch,
        signInState: async (platform) =>
          ((await this.invoke("get_agent_sign_in_status", { platform })) as { state?: string })
            .state,
      }),
    });
    // The OpenCode server of a local or container environment; see
    // opencode2/host-server.ts and opencode2/container-server-lifecycle.ts.
    const openCodeServer = (environmentId: string, options: { start: boolean }) =>
      openCode2EnvironmentServer(context, environmentId, options);
    const claudeDefaultModel = (environmentId?: string) =>
      readClaudeDefaultModel(storage, environmentId);
    // Workflows reach the same server, with a pipeline worker's own mailbox.
    const openCodeWorkflow = (environmentId: string) =>
      openCodeWorkflowDependencies(openCodeServer, storage, environmentId, {
        workerMailbox: openCode2WorkerMailbox(environmentId, {
          getEnvironment: (id) => storage.getEnvironment(id),
          authenticate: (capability) =>
            authenticatePipelineWorkerMailCapability(this.workflowResults, capability),
          connection: (id, projectId, target, tabId) =>
            this.agentTools.connection(id, projectId, target, tabId),
        }),
      });
    // What every workflow owner's agent providers need, so none can miss one.
    const workflowProviderDependencies = {
      planUsage: this.runtime.accounts.planUsage,
      claudeDefaultModel,
      openCodeWorkflow,
      compactionNotes: storedCompactionNotes(storage),
    };
    // A coordinator on a command node waits on this node's workers too.
    // `completedTabId`: the tab whose turn just ended with nothing to follow it
    // up. It is announced as completed only if no request still waits for a turn.
    const announceWorkerTurn = (environmentId: string, completedTabId?: string): void => {
      if (this.nodes.listControllers().length === 0) return;
      if (!completedTabId) {
        emit(nodeWorkerTurnChangedEvent, { environmentId });
        return;
      }
      void workerRequestState(storage, this.nativeAgents, environmentId, completedTabId)
        .then(
          ({ requestPending }) => !requestPending,
          () => false,
        )
        .then((completed) =>
          emit(nodeWorkerTurnChangedEvent, {
            environmentId,
            ...(completed ? { completedTabId } : {}),
          }),
        )
        .catch((error: unknown) => {
          log.warn("notice.failed", { step: "worker-turn", error: formatLogError(error) });
        });
    };
    this.nativeAgents = new NativeAgentService(
      storage,
      async <T>(command: string, args: Record<string, unknown> = {}) => {
        const handler = this.commands.get(command);
        if (!handler) throw unknownCommand(command);
        return (await handler(args, context)) as T;
      },
      {
        changeTracking: () => this.runtime.changeTracking?.nativeAgentHooks() ?? null,
        plannedStops: this.plannedStops,
        onPushObservationHint: (environmentId, agent, providerSessionId, parts) =>
          this.push.nativeSessions.wakeProvider(environmentId, agent, providerSessionId, parts),
        // Never under `bun test`: a title run would use this machine's real
        // agent login. `ORKESTRATOR_SESSION_TITLE_GENERATION=0` turns it off.
        ...(sessionTitleGenerationEnabled(process.env)
          ? { sessionTitles: createSessionTitleService(context) }
          : {}),
        localBridgeAccountId: (key) => this.runtime.localServers.launchedAccountId(key),
        checkedContainerBridgeConnection: (agent, containerId) =>
          this.runtime.localServers.containerConnections.checked(agent, containerId),
        forgetContainerBridgeConnection: (agent, containerId, connection) =>
          this.runtime.localServers.containerConnections.forgetFailedConnection(
            agent,
            containerId,
            connection,
          ),
        openCodeServer,
        planUsage: this.runtime.accounts.planUsage,
        claudeDefaultModel,
        usageLimitStops: this.accountAutoSwitch,
        signInGuidance: (environmentId, agent) =>
          containerSignInGuidance(context, environmentId, agent),
        environmentFence: this.runtime.environments.fence,
        onConversationRetired: (environmentId, logicalSessionKey, retiredProviderSessionId) => {
          try {
            this.credentials?.conversationRetired(
              environmentId,
              logicalSessionKey,
              retiredProviderSessionId,
            );
          } catch (error) {
            log.warn("notice.failed", {
              step: "credential-conversation-retired",
              environmentId,
              error: formatLogError(error),
            });
          }
        },
        // Content and inline attention can change without a turn edge.
        // Refresh local views and the coordinator summary on remote nodes.
        onObservationInvalidation: (event) => {
          if (event.owner === "coordinator") this.nodePortal?.readModel.invalidateSelf();
          nativeSessionInvalidationMetrics.record(event.cause, event.agent);
          emit(nativeAgentSessionActivityEvent, {
            environment_id: event.environmentId,
            previous_state: event.state,
            state: event.state,
            reason: "content",
            cause: event.cause,
            agent: event.agent,
            logical_session_key: event.logicalSessionKey,
            generation: event.observation.generation,
            revision: event.observation.revision,
          });
        },
        onActivityTransition: (event) => {
          nativeSessionInvalidationMetrics.record("transition", event.agent);
          emit(nativeAgentSessionActivityEvent, {
            environment_id: event.environmentId,
            previous_state: event.previousState,
            state: event.state,
            cause: "transition",
            // Additive (step 07): which session, and the observer's stamp so a
            // client can invalidate exactly that view and detect a missed
            // transition as a revision gap. Older clients ignore these.
            ...(event.agent ? { agent: event.agent } : {}),
            ...(event.logicalSessionKey ? { logical_session_key: event.logicalSessionKey } : {}),
            ...(event.observation
              ? {
                  generation: event.observation.generation,
                  revision: event.observation.revision,
                }
              : {}),
          });
          for (const listener of this.agentActivityListeners) listener();
          // An agent that just ended a turn may have run `gh pr create` itself,
          // and an environment with no stored PR carries no polling timer that
          // would ever notice. Probe once here rather than standing one up.
          //
          // This deliberately hangs off the *transition*, not the observation:
          // the activity sweep reports idle every two seconds, so probing every
          // idle reading would be a `gh` call per idle environment per sweep.
          // A first observation (`previousState === undefined`) is a backend
          // restart or a newly adopted session, not a turn that ended here.
          // A provider transition in an environment is a hint for the
          // workflows running there; it pulls their next pass forward and is
          // dropped while one is already running.
          if (event.owner === "coordinator") {
            this.nodePortal?.readModel.invalidateSelf();
          } else {
            this.wakeWorkflows(event.environmentId, "provider-transition");
          }
          // Forward readable worker activity edges so leaving waiting ends its
          // episode immediately, including a brief idle gap before waiting again.
          if (
            event.owner !== "coordinator" &&
            (event.state === "waiting" || event.state === "working" || event.state === "idle") &&
            event.logicalSessionKey?.startsWith(`env-${event.environmentId}:`)
          ) {
            void this.coordinators
              .noteWorkerActivity({
                environmentId: event.environmentId,
                tabId: event.logicalSessionKey.slice(`env-${event.environmentId}:`.length),
                state: event.state,
              })
              .catch((error: unknown) => {
                log.warn("notice.failed", {
                  step: "worker-activity",
                  error: formatLogError(error),
                });
              });
          }
          if (isAgentTurnEndTransition(event)) {
            // Read before the loop reacts: a turn it will follow up is not the
            // worker reporting back, and it settles when the loop stops.
            const goalHolds = this.nativeAgents.goals.holdsTurnEnd(event.sessionKey);
            // Capture the turn's end state and publish turn-net/thread-net.
            let changesFinalized: Promise<unknown> = Promise.resolve();
            if (event.owner !== "coordinator" && event.logicalSessionKey) {
              changesFinalized =
                this.runtime.changeTracking?.finalizeTurn({
                  environmentId: event.environmentId,
                  logicalSessionKey: event.logicalSessionKey,
                }) ?? Promise.resolve();
            }
            // A coordinator has no environment row and no PR to probe for.
            if (event.owner !== "coordinator") {
              const prefix = `env-${event.environmentId}:`;
              announceWorkerTurn(
                event.environmentId,
                !goalHolds && event.logicalSessionKey?.startsWith(prefix)
                  ? event.logicalSessionKey.slice(prefix.length)
                  : undefined,
              );
              this.probeForAgentCreatedPullRequest(event.environmentId, context);
            }
            // Web annotation requests sent to this session read their turn
            // outcome now, while the bridge that ran the turn is still up,
            // rather than on a later reconcile pass that may find it gone.
            let annotationsObserved: Promise<unknown> = Promise.resolve();
            if (event.owner !== "coordinator" && event.agent && event.logicalSessionKey) {
              annotationsObserved =
                context.webAnnotations
                  ?.noteTurnEnded({
                    environmentId: event.environmentId,
                    agent: event.agent,
                    logicalSessionKey: event.logicalSessionKey,
                  })
                  .catch(() => undefined) ?? Promise.resolve();
            }
            /*
             * The turn that was holding this session's work just ended, so the
             * things that were waiting for it can run now rather than on the
             * next two-second sweep. Both drains coalesce internally, so the
             * extra call costs nothing when a sweep is already in flight — and
             * this is what turns a worker's report into a wake within the
             * dispatch latency instead of the mail backoff, which for a
             * coordinator could previously reach thirty seconds.
             */
            void Promise.all([changesFinalized, annotationsObserved])
              .then(() => {
                this.nativeAgents.goals.noteTurnEnded(event.sessionKey);
                return this.nativeAgents.drainPromptQueueForSession(event);
              })
              .catch((error: unknown) => {
                log.warn("notice.failed", {
                  step: "prompt-queue-drain",
                  error: formatLogError(error),
                });
              });
            /*
             * Settle first, drain second, in that order.
             *
             * Settling is what releases the mail a finished worker was holding,
             * so a drain started before it would run against the old pending
             * set and the worker's report would wait for the next sweep — the
             * exact latency this edge exists to remove.
             *
             * A coordinator's own turn ending settles nothing: it is the party
             * being woken, not a worker reporting. Its `logicalSessionKey` is
             * only a tab address when it has the environment form; a workflow
             * session's key means something else entirely and must not be
             * mistaken for one.
             */
            const workerTabId =
              event.owner !== "coordinator" &&
              event.logicalSessionKey?.startsWith(`env-${event.environmentId}:`)
                ? event.logicalSessionKey.slice(`env-${event.environmentId}:`.length)
                : undefined;
            void (
              workerTabId && !goalHolds
                ? this.coordinators.settleWorkerDelegations({
                    environmentId: event.environmentId,
                    tabId: workerTabId,
                    state: "completed",
                  })
                : Promise.resolve()
            )
              .catch((error: unknown) => {
                log.warn("notice.failed", {
                  step: "delegation-settle",
                  error: formatLogError(error),
                });
              })
              .then(() => this.agentMail.drainInjects())
              .catch((error: unknown) => {
                log.warn("notice.failed", {
                  step: "agent-mail-drain",
                  error: formatLogError(error),
                });
              });
          }
        },
        onBackgroundTurnEdge: (event) => {
          const prefix = `env-${event.environmentId}:`;
          if (event.owner === "coordinator" || !event.logicalSessionKey.startsWith(prefix)) return;
          const worker = {
            environmentId: event.environmentId,
            tabId: event.logicalSessionKey.slice(prefix.length),
          };
          const settles =
            event.turn === "ended" && !this.nativeAgents.goals.holdsTurnEnd(event.sessionKey);
          announceWorkerTurn(event.environmentId, settles ? worker.tabId : undefined);
          void this.coordinators
            .noteWorkerTurnRan(worker)
            .then(() =>
              settles
                ? this.coordinators.settleWorkerDelegations({ ...worker, state: "completed" })
                : undefined,
            )
            .catch((error: unknown) => {
              log.warn("notice.failed", {
                step: "delegation-settle",
                error: formatLogError(error),
              });
            })
            // Settle first, drain second, as on a turn end.
            .then(() => (settles ? this.agentMail.drainInjects() : undefined))
            .catch((error: unknown) => {
              log.warn("notice.failed", {
                step: "agent-mail-drain",
                error: formatLogError(error),
              });
            });
        },
        goalEnvironment: {
          runCheck: async (input) => {
            const environment = await storage.getEnvironment(input.environmentId);
            if (!environment) return { kind: "unavailable", detail: "The environment is gone." };
            return runGoalCheck(environment, context, input);
          },
          workspaceFingerprint: async (environmentId) => {
            const environment = await storage.getEnvironment(environmentId);
            return environment ? goalWorkspaceFingerprint(environment) : undefined;
          },
          // Built after this service: its bridges need the command invoker.
          verifier: {
            run: (request) => this.goalVerifier.run(request),
            stopRun: (input) => this.goalVerifier.stopRun(input),
            problem: (agent) => this.goalVerifier.problem(agent),
          },
        },
        // Built after this service: its bridges need the command invoker.
        suborks: {
          views: (sessionKey) => this.suborks?.views(sessionKey),
          stopForSession: (sessionKey, batchId) =>
            this.suborks?.stopForSession(sessionKey, batchId) ?? Promise.resolve(),
          sweep: () => this.suborks?.sweep(),
        },
        onGoalReleasedTurnEnd: async (session) => {
          if (
            session.owner?.kind !== "coordinator" &&
            session.logicalSessionKey.startsWith(`env-${session.environmentId}:`)
          ) {
            const tabId = session.logicalSessionKey.slice(`env-${session.environmentId}:`.length);
            announceWorkerTurn(session.environmentId, tabId);
            await this.coordinators.settleWorkerDelegations({
              environmentId: session.environmentId,
              tabId,
              state: "completed",
            });
          }
          await this.agentMail.drainInjects();
        },
        onAsyncQuestionAttention: (event) => {
          emit(nativeAgentAsyncQuestionEvent, {
            environment_id: event.environmentId,
            session_key: event.sessionKey,
            ...(event.agent ? { agent: event.agent } : {}),
          });
        },
        userCommandContext: {
          take: (environmentId, tabId) => this.userCommands.takeContext(environmentId, tabId),
          delivered: (ids, requestId) => this.userCommands.markDelivered(ids, requestId),
        },
        waitForMergeSync: (projectId) =>
          context.projectGit?.waitForMergeSync(projectId) ?? Promise.resolve(),
        beforeCoordinatorMessage: async (projectId) =>
          context.projectGit
            ? syncBeforeCoordinatorMessage(context.projectGit, projectId)
            : undefined,
        beforeMailInject: async (environmentId) => {
          // Best effort: mail must not wait for, or fail over, the accounting of a wake.
          await this.standingWakes.beforeMail(environmentId).catch(() => undefined);
          await fastForwardBeforeCoordinatorMail(
            { storage, git: context.projectGit },
            environmentId,
          );
        },
        coordinatorCheckoutChanges: async (projectId, from, to) =>
          context.projectGit?.checkoutChanges(projectId, from, to) ?? null,
        beginCoordinatorTurn: (projectId) => {
          const projectGit = context.projectGit;
          if (!projectGit) throw new Error("Project Git service is unavailable");
          return projectGit.beginTurnAfterMergeSync(projectId);
        },
        capabilitySessionPlugins: async (logicalSessionKey, environmentId, provider) =>
          context.capabilities
            ? context.capabilities.sessionPluginBindings(logicalSessionKey, environmentId, provider)
            : [],
        capabilityPreflight: async (input) => {
          if (!context.capabilities || !isAgentPlatform(input.agent)) return;
          await context.capabilities.preflightSession({
            environmentId: input.environmentId,
            ...(input.accountHomeId ? { accountHomeId: input.accountHomeId } : {}),
            ...(input.environmentIncarnation
              ? { environmentIncarnation: input.environmentIncarnation }
              : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            provider: input.agent,
            sessionKey: input.logicalSessionKey,
            ...(input.policy ? { policy: input.policy } : {}),
          });
        },
        resolveAgentToolConnection: async (
          environmentId,
          projectId,
          tabId,
          target,
          conversation,
        ) => {
          if (target === "container" && this.containerHostReachability) {
            const environment = await storage.getEnvironment(environmentId);
            if (!environment?.containerId) throw new Error("Container is unavailable");
            await prepareContainerAgentToolsRoute(
              environment.containerId,
              this.containerHostReachability,
            );
            await ensureContainerHostServicePorts(
              environment.containerId,
              this.agentTools.servicePort?.() ?? null,
            );
          }
          return this.agentTools.connection(
            environmentId,
            projectId,
            target,
            tabId,
            undefined,
            conversation,
          );
        },
        artifactLedger,
        artifactDispatch,
        coordinatorWorkReadings: this.coordinators.workReadings,
        readMergeTarget: async (url) => {
          const ref = parseGitHubPullRequestLink(url);
          return ref ? withGitHubToken(context, (token) => readMergeTarget(token, ref)) : null;
        },
        coordinatorNodeContext: async () => {
          const status = await this.nodes.status();
          const [list, profile] = await Promise.all([
            this.nodes.listNodes(),
            this.nodes.selfProfile().catch(() => null),
          ]);
          return coordinatorNodeContext(
            status,
            list.nodes.filter((node) => node.connection.state === "connected").length,
            profile?.displayName,
          );
        },
        coordinatorDelegationAvailable: (platform) =>
          coordinatorDelegationAvailable(platform, {
            controlMcpRunning: () => this.controlMcp.getSettings().running,
            storage,
          }),
      },
    );
    context.nativeAgents = this.nativeAgents;
    context.push = this.push;
    this.agentTools.setGoalToolHost?.(this.nativeAgents.goals);
    context.agentRegistry = new AgentRegistry(storage, {
      native: (environmentId, agent, logicalSessionKey) =>
        this.nativeAgents.sessionTurnActivitySnapshot(
          environmentId,
          agent,
          logicalSessionKey,
          "indicator",
        ),
      tmux: (environmentId, tabId) =>
        this.runtime.tmux.sessions.get(environmentId, tabId)?.activityState(),
      goal: async (environmentId, agent, logicalSessionKey) => {
        const session = await storage.getNativeAgentSession(
          nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
        );
        const goal = session ? sessionGoal(session) : undefined;
        return goal ? goalStatusSummary(goal) : undefined;
      },
      pending: (environmentId, agent, logicalSessionKey) =>
        nativeRegistryPending(this.nativeAgents, environmentId, agent, logicalSessionKey),
    });
    context.mcpManagement = new McpManagementService({
      dataDir: options.dataDir,
      storage,
      emit,
      onHostConfigChange: () => context.capabilities?.invalidateInventory(),
      probe: createMcpRuntimeProbe(context),
      ...mcpContainerOptions(context),
      loadRollout: mcpRolloutLoader(context),
      claudeAccountHomes: () => addedClaudeAccountHomes(context),
    });
    // Web annotations: backend-owned threads and requests. Execution goes
    // through the native queue via the dispatch adapter; the tool host is
    // installed on the agent tools server when it supports annotation tools.
    const annotationTools = this.agentTools as {
      setWebAnnotationToolHost?: (host: WebAnnotationToolHost | null) => void;
      hasWebAnnotationTools?: () => boolean;
    };
    // Rollout switch: `config.global.webAnnotations.mode`, overridden by
    // ORKESTRATOR_WEB_ANNOTATIONS_MODE. Defaults to enabled.
    this.webAnnotationRollout = new WebAnnotationRollout(
      async () => (await storage.loadConfig()).global.webAnnotations,
    );
    this.webAnnotations = new WebAnnotationService({
      dataDir: options.dataDir,
      emit,
      rolloutMode: () => this.webAnnotationRollout.mode,
      storage,
      dispatch: new WebAnnotationDispatchAdapter({
        storage,
        nativeAgents: this.nativeAgents,
        invoke: (command, args) => this.invoke(command, args),
        resultToolsAvailable: () => annotationTools.hasWebAnnotationTools?.() ?? false,
      }),
      compileBrief: compileWebAnnotationBrief,
      composeText: composeWebAnnotationDispatchText,
      invoke: (command, args) => this.invoke(command, args),
      resultTools: typeof annotationTools.setWebAnnotationToolHost === "function",
      ...(timing
        ? {
            gcEveryTicks: () =>
              timingValue(timing, "webAnnotationGcEveryTicks", WEB_ANNOTATION_GC_EVERY_TICKS),
          }
        : {}),
    });
    annotationTools.setWebAnnotationToolHost?.(this.webAnnotations.toolHost());
    context.webAnnotations = this.webAnnotations;
    context.webAnnotationRollout = this.webAnnotationRollout;
    // Transcript artifacts: ordinary agent tools on the common server plus
    // renderer commands. Preview infrastructure attaches during init().
    this.transcriptArtifacts = createTranscriptArtifactService(storage, {
      dataDir: options.dataDir,
      // Live hints after committed draft/operation/ledger changes.
      announce: (_environmentId, conversationKey) =>
        storage.announceTranscriptArtifact(conversationKey),
      // Asset imports: only uploads staged by the same conversation through
      // `transcript_artifact_stage_asset`; never a path or URL.
      assetResolver: (owner, assetRef) =>
        this.transcriptArtifacts.resolveStagedAsset(owner, assetRef),
    });
    this.transcriptArtifactRuntimeEnabled =
      options.transcriptArtifactRuntime ?? process.env.NODE_ENV !== "test";
    (
      this.agentTools as {
        setTranscriptArtifactToolHost?: (host: TranscriptArtifactToolHost | null) => void;
      }
    ).setTranscriptArtifactToolHost?.(this.transcriptArtifacts);
    context.transcriptArtifacts = this.transcriptArtifacts;
    this.scheduledJobs = this.createScheduledJobs(storage);
    context.scheduledJobs = this.scheduledJobs;
    this.selfImprovement = createSelfImprovementService(context);
    context.selfImprovement = this.selfImprovement;
    this.agentTools.setScheduledJobs?.(this.scheduledJobs);
    // A publication changes its conversation's projected transcript (the
    // artifact part beside its call): views of that environment re-read.
    this.transcriptArtifacts.onLedgerChange((change) =>
      storage.announceNativeAgentSessionProjection(change.environmentId, "transcript-artifact"),
    );
    this.projectGit = new ProjectGitService(
      storage,
      async (projectId) =>
        (await storage.kanban.listActiveFeaturePlanning()).some(
          (turn) => turn.projectId === projectId && !!turn.dispatchId,
        ) ||
        (await findCoordinatorCheckoutTurn(projectId, {
          storage,
          nativeAgents: this.nativeAgents,
          confirmWithProjections: true,
        })) !== null,
      { storage, gitHubCli: context.runtime.gitHubCli },
    );
    context.projectGit = this.projectGit;
    // D3 across engines: graph runs and Build Pipelines consult one projection
    // of who uses each checkout (bespoke Multi Reviews are tracked too).
    const workspaceWriters = new WorkspaceWriters(storage);
    const linearFiles = new LinearFileService({
      storage,
      fence: context.runtime.environments.fence,
    });
    (
      this.agentTools as {
        setLinearFileToolHost?: AgentToolsServer["setLinearFileToolHost"];
      }
    ).setLinearFileToolHost?.(linearFiles);
    // A GitHub-issue build's comment is posted with this machine's credential.
    const gitHubCommentTarget = (projectId: string) => requireGitHubProject(context, projectId);
    const deliveryShell = createGraphEnvironmentShell(
      context.runtime.environments.fence,
      storage,
      context.runtime.gitHubCli,
    );
    this.buildPipelines = new BuildPipelineService(
      storage,
      async <T>(
        command: string,
        args: Record<string, unknown> = {},
        buildKanbanWrite?: CommandContext["buildKanbanWrite"],
      ) => {
        const handler = this.commands.get(command);
        if (!handler) throw unknownCommand(command);
        return (await handler(
          args,
          buildKanbanWrite ? { ...context, buildKanbanWrite } : context,
        )) as T;
      },
      {
        workflowResults: this.workflowResults,
        workflowResultRollout: this.workflowResultRollout,
        providerDependencies: {
          ...workflowProviderDependencies,
          usageLimitStops: this.accountAutoSwitch,
        },
        stepSignIn: stepSignInReader({
          session: (environmentId, platform) =>
            readSessionAgentAccount(context, environmentId, platform),
          busy: (environmentId, platform) =>
            this.nativeAgents.hasObservedLiveWork(environmentId, platform),
          loginStamp: (platform, accountId) => readAgentLoginStamp(context, platform, accountId),
        }),
        resolveAgentToolConnection,
        // Each worker's own mailbox identity on turns without a result tool.
        resolveWorkerToolConnection: (environmentId, projectId, target, tabId) =>
          this.agentTools.connection(environmentId, projectId, target, tabId),
        assertAgentToolsReachable,
        workflowAdmission: this.workflowAdmission,
        artifactDispatch,
        artifactLedger,
        environmentFence: context.runtime.environments.fence,
        assertEnvironmentQuiescent: async (environmentId) => {
          if (await this.nativeAgents.hasActiveCheckoutWork(environmentId)) {
            throw new Error(
              "An agent may still write to this environment. Stop it before rewinding code.",
            );
          }
        },
        environmentGit: createPipelineEnvironmentGit(storage, context.runtime.environments.fence),
        branchPushState: (environmentId) =>
          readEnvironmentBranchPushState(storage, deliveryShell, environmentId),
        publicationState: (environmentId, target, acceptedHead) =>
          readPublicationState(storage, deliveryShell, environmentId, target, acceptedHead),
        localResolutionState: (environmentId) =>
          readLocalResolutionState(storage, deliveryShell, environmentId),
        workspaceWriters,
        prepareLinearFiles: (pipeline, signal) =>
          linearFiles.prepareBuild(pipeline, undefined, signal),
        lookupPullRequest: (environment, url) =>
          detectEnvironmentPullRequest(
            { ...environmentToPrMonitorTarget(environment), prUrl: url, prState: null },
            { storage, gitHubCli: context.runtime.gitHubCli, fresh: true },
          ),
        onPullRequestMerged: (pipeline, prUrl) =>
          context.runtime.linearMergedLabels.recordPipelineMerge(storage, pipeline, prUrl),
        writeLinearComment: (pipeline, comment) =>
          context.runtime.linearCompletionComments.submit(storage, pipeline, comment),
        restoreLinearComment: (pipeline, comment) =>
          context.runtime.linearCompletionComments.restore(storage, pipeline, comment),
        writeGitHubComment: (pipeline, comment) =>
          context.runtime.githubCompletionComments.submit(
            storage,
            gitHubCommentTarget,
            pipeline,
            comment,
          ),
        restoreGitHubComment: (pipeline, comment) =>
          context.runtime.githubCompletionComments.restore(
            storage,
            gitHubCommentTarget,
            pipeline,
            comment,
          ),
      },
    );
    context.buildPipelines = this.buildPipelines;
    context.runtime.linearCompletionComments.onPosted((comment) =>
      this.buildPipelines.noteCompletionCommentPosted(comment),
    );
    context.runtime.githubCompletionComments.onPosted((comment) =>
      this.buildPipelines.noteCompletionCommentPosted(comment),
    );
    // Fired inside the Kanban write, which must not wait on a pipeline's lock.
    storage.kanban.onDeliveryPolicyChange((taskId, projectId, policy) => {
      void this.buildPipelines
        .noteTicketDeliveryChange(taskId, projectId, policy)
        .catch((error) => {
          buildPipelineLog.warn("delivery-policy.failed", { error: formatLogError(error) });
        });
    });
    // Stage agents keep the pipeline's key information through the agent tools.
    (
      this.agentTools as {
        setKeyInformationToolHost?: AgentToolsServer["setKeyInformationToolHost"];
      }
    ).setKeyInformationToolHost?.(this.buildPipelines.keyInformationHost());
    // And hand slow checks to the pipeline rather than run them in a turn.
    (
      this.agentTools as {
        setLongCheckToolHost?: AgentToolsServer["setLongCheckToolHost"];
      }
    ).setLongCheckToolHost?.(this.buildPipelines.longCheckHost());
    const verifyAddressFindingsPackage: AddressFindingsPackageVerifier = (
      environmentId,
      reference,
      onVerifiedPackage,
    ) => verifyEnvironmentReviewPackage(environmentId, reference, context, onVerifiedPackage);
    this.multiReviews = new MultiReviewService(
      storage,
      async <T>(command: string, args: Record<string, unknown> = {}) => {
        const handler = this.commands.get(command);
        if (!handler) throw unknownCommand(command);
        return (await handler(args, context)) as T;
      },
      {
        verifyAddressFindingsPackage,
        workflowResults: this.workflowResults,
        workflowResultRollout: this.workflowResultRollout,
        // Agent-test profiles only: the fan-out's peak concurrency for the live
        // scale case. Undefined (the no-op observer) everywhere else.
        ...multiReviewEfficiencyOption({
          dataDir: options.dataDir,
          runtimeFlavor: options.runtimeFlavor,
        }),
        providerDependencies: {
          ...workflowProviderDependencies,
          usageLimitStops: this.accountAutoSwitch,
        },
        onTranscriptHint: (environmentId, agent, providerSessionId, parts) =>
          this.push.reviewTranscripts?.hint(environmentId, agent, providerSessionId, parts),
        resolveAgentToolConnection,
        resolveWorkerToolConnection: (environmentId, projectId, target, tabId) =>
          this.agentTools.connection(environmentId, projectId, target, tabId),
        assertAgentToolsReachable,
        artifactDispatch,
        artifactLedger,
        environmentFence: context.runtime.environments.fence,
        assertEnvironmentQuiescent: async (environmentId) => {
          if (await this.nativeAgents.hasActiveCheckoutWork(environmentId)) {
            throw new Error(
              "An agent may still write to this environment. Stop it before rewinding code.",
            );
          }
        },
        environmentGit: createPipelineEnvironmentGit(storage, context.runtime.environments.fence),
        dispatchAddressFindingsPrompt: (workflow, presentation, preExisting) =>
          dispatchMultiReviewAddressFindingsPrompt(
            this.nativeAgents,
            workflow,
            storage,
            presentation.activateTab,
            verifyAddressFindingsPackage,
            preExisting,
          ),
        recoverAddressFindingsSession: (workflow, replacement, preExisting) =>
          recoverMissingMultiReviewAddressFindingsSession(
            this.nativeAgents,
            workflow,
            replacement,
            verifyAddressFindingsPackage,
            preExisting,
          ),
        ...multiReviewNativeAddressFindingsOptions(this.nativeAgents),
        workflowAdmission: this.workflowAdmission,
        invalidateAddressFindingsSession: async (workflow, session) => {
          await storage.invalidateNativeAgentSession(
            nativeAgentSessionStorageKey(workflow.environmentId, session.agent, session.sessionKey),
            session.providerSessionId,
          );
        },
        // Multi Review on the graph runtime (item 301): the setting, its
        // override, and the graph services wired below.
        graph: {
          engine: async () =>
            configuredMultiReviewEngine((await storage.loadConfig()).global.multiReviewEngine),
          runtime: () => this.multiReviewGraph,
        },
      },
    );
    context.multiReviews = this.multiReviews;
    // Node executors (items 204–208) register on `graphRuns.executors`.
    const invokeCommand = async <T>(command: string, args: Record<string, unknown> = {}) => {
      const handler = this.commands.get(command);
      if (!handler) throw unknownCommand(command);
      return (await handler(args, context)) as T;
    };
    const graphArtifacts = new GraphArtifactStore({
      storage,
      fence: context.runtime.environments.fence,
    });
    // Isolated branch worktrees (item 403): created by the agent executor,
    // removed by `select-workspace` and the run service's janitor.
    const graphBranchWorktrees = new GraphBranchWorktrees({
      storage,
      fence: context.runtime.environments.fence,
    });
    this.graphRuns = new GraphRunService(storage, {
      artifacts: graphArtifacts,
      branchWorktrees: new GraphBranchWorktreeJanitor({ worktrees: graphBranchWorktrees, storage }),
      workflowAdmission: this.workflowAdmission,
      provisioner: new GraphRunEnvironmentProvisioner({
        storage,
        invoke: invokeCommand,
        // Run inputs a launch on a new environment deferred to it (item 214).
        workspaceHead: async (environment) => ({
          branch: environment.branch,
          headRef: (
            await createGraphEnvironmentShell(
              context.runtime.environments.fence,
              storage,
              context.runtime.gitHubCli,
            ).git(environment, ["rev-parse", "--verify", "HEAD^{commit}"])
          ).trim(),
        }),
      }),
      externalWorkspace: {
        ready: () => workspaceWriters.ready(),
        hold: (environmentId) => workspaceWriters.externalHold(environmentId),
      },
      // Code rewinds (item 210) share the pipeline's Git port and reservation.
      environmentGit: createPipelineEnvironmentGit(storage, context.runtime.environments.fence),
      codeRewindReservation: (run, operation) =>
        withWorkspaceCodeRewindReservation({
          fence: context.runtime.environments.fence,
          storage,
          environmentId: run.environmentId!,
          assertQuiet: async () => {
            await assertNoOtherWorkflowWriting(storage, run.environmentId!, { graphRunId: run.id });
            if (await this.nativeAgents.hasActiveCheckoutWork(run.environmentId!)) {
              throw new Error(
                "An agent may still write to this environment. Stop it before rewinding code.",
              );
            }
          },
          run: operation,
        }),
    });
    workspaceWriters.setGraphHoldProbe((environmentId) =>
      this.graphRuns.workspaceHold(environmentId),
    );
    // Gates and merges are deterministic (item 206); mock runs use them too.
    this.graphRuns.executors.register(createGraphGateExecutor());
    this.graphRuns.executors.register(createGraphMergeExecutor());
    // Human nodes (item 208): a person approves, edits or chooses; mock runs use it too.
    this.graphRuns.executors.register(createGraphHumanExecutor());
    context.graphHumanAnswers = new GraphHumanAnswers({
      runs: this.graphRuns,
      artifacts: graphArtifacts,
    });
    this.graphRunAttention = new GraphRunAttention(storage);
    this.storedFailureCorrection = new StoredFailureCorrection(storage);
    this.buildPipelineActivity = new BuildPipelineActivity(storage);
    context.graphRuns = this.graphRuns;
    // App-owned rich interactions: agent tools on the common server, renderer
    // commands, and the follow-up outbox (started in init()).
    this.richInteractions = createRichInteractionService({
      storage,
      nativeAgents: this.nativeAgents,
      graphRuns: () => this.graphRuns,
      transcriptArtifacts: this.transcriptArtifacts,
    });
    context.richInteractions = this.richInteractions;
    this.pendingUserRequests = new PendingUserRequestTracker(storage, context);
    (
      this.agentTools as {
        setRichInteractionService?: (service: RichInteractionService | null) => void;
      }
    ).setRichInteractionService?.(this.richInteractions);
    // System nodes (item 207): backend side effects, journaled per run.
    const graphShell = createGraphEnvironmentShell(
      context.runtime.environments.fence,
      storage,
      context.runtime.gitHubCli,
    );
    this.graphSystemExecutor = new GraphNodeSystemExecutor({
      storage,
      invoke: invokeCommand,
      shell: graphShell,
      prMonitor: {
        state: (environmentId) =>
          context.runtime.prMonitor.service
            .snapshot()
            .find((entry) => entry.environmentId === environmentId) ?? null,
        subscribe: (listener) =>
          context.runtime.prMonitor.onEvent((event) => listener(event.environmentId)),
        watch: (environmentId) =>
          invokeCommand<void>("pr_monitor_watch", { environmentId, mode: "normal" }),
      },
      requestObservation: (runId, activationKey) =>
        this.graphRuns.requestObservation(runId, activationKey),
      owner: `backend-${randomUUID()}`,
      branchWorktrees: graphBranchWorktrees,
    });
    this.graphRuns.executors.register(this.graphSystemExecutor);
    const readPullRequestNow = (environment: Environment) =>
      detectEnvironmentPullRequest(environmentToPrMonitorTarget(environment), {
        storage,
        gitHubCli: context.runtime.gitHubCli,
        fresh: true,
      });
    this.mergeDecisions = createMergeDecisionService(context, {
      invoke: invokeCommand,
      shell: deliveryShell,
      writers: workspaceWriters,
      agentWorking: (environmentId) => this.nativeAgents.hasActiveCheckoutWork(environmentId),
      readPullRequest: readPullRequestNow,
      onCheckEnded: (environmentId) => void this.prAutoMerge.evaluate(environmentId),
    });
    context.mergeDecisions = this.mergeDecisions;
    this.prAutoMerge = new PrAutoMergeController({
      storage,
      invoke: invokeCommand,
      gate: this.mergeDecisions,
      resumeMonitoring: () => context.runtime.prMonitor.sync(context),
      subscribe: (listener) => context.runtime.prMonitor.onEvent(listener),
      monitorState: (environmentId) =>
        context.runtime.prMonitor.announcedStates().get(environmentId) ?? null,
      // A turn whose outcome nothing recorded yet (most providers record none
      // at turn end) is settled by one provider status read, recorded durably.
      resolveOutcome: async (id, requestId) =>
        resolveOutcome(await storage.listNativeAgentSessions(), id, requestId, (input) =>
          this.nativeAgents.sessionTurnOutcome(input),
        ),
      confirmConflict: readPullRequestNow,
      resolveSettled: (environmentId) => resolveTabsSettled(storage, environmentId),
    });
    context.prAutoMerge = this.prAutoMerge;
    // Mock runs (item 213): mock agent, system and human executors; no
    // sessions, no side effects. Gates and merges above serve them too.
    const graphMockOwner = `backend-${randomUUID()}`;
    installGraphMockExecutors(this.graphRuns.executors, { storage, owner: graphMockOwner });
    this.graphMock = new GraphMockRuns({
      templates: this.graphTemplates,
      runs: this.graphRuns,
      storage,
    });
    context.graphMock = this.graphMock;
    // Agent nodes run on the shared agent branch runner (item 204).
    this.graphAgents = installGraphAgentExecutor({
      graphRuns: this.graphRuns,
      capabilityPreflight: async (input) => context.capabilities?.preflightSession(input) ?? null,
      capabilitySessionPlugins: async (sessionKey, environmentId, provider) =>
        context.capabilities
          ? context.capabilities.sessionPluginBindings(sessionKey, environmentId, provider)
          : [],
      artifacts: graphArtifacts,
      storage,
      invoke: invokeCommand,
      workflowResults: this.workflowResults,
      providerDependencies: {
        ...workflowProviderDependencies,
        usageLimitStops: this.accountAutoSwitch,
      },
      agentTools: this.agentTools as Parameters<typeof installGraphAgentExecutor>[0]["agentTools"],
      ...(assertAgentToolsReachable ? { assertAgentToolsReachable } : {}),
      toolResultsEnabled: (agent) => this.workflowResultRollout.allows(agent, "graph-output"),
      refreshToolResults: () => this.workflowResultRollout.refresh(),
      ceiling: async (projectId) => (await this.graphTemplates.getCeiling(projectId)).ceiling,
      environmentGit: createPipelineEnvironmentGit(storage, context.runtime.environments.fence),
      branchWorktrees: graphBranchWorktrees,
      // The guards (item 209): the worktree probe defaults to `invoke`.
      lsRemote: (environment, args) =>
        graphShell.remoteGit(environment, "ls-remote", args, { timeoutMs: 60_000 }),
      systemPushes: async (runId) =>
        new Set(
          (await storage.graphEffects.listGraphEffects(runId)).flatMap((effect) => {
            const commit = graphPushedCommitOfEffectKey(effect.key);
            return commit ? [commit] : [];
          }),
        ),
      artifactDispatch,
      // The run view's activation transcripts (item 211).
      captureTranscript: createGraphRunTranscriptCapture({ storage }),
    });
    context.graphQuestions = this.graphAgents.questions;
    // Every launch surface (item 214) goes through one service.
    this.graphLaunches = new GraphRunLaunchService({
      storage,
      templates: this.graphTemplates,
      runs: this.graphRuns,
      settingsTiers: (projectId, environment) =>
        launchSettingsTiers(
          invokeCommand,
          projectId,
          environment ? (environment as unknown as Record<string, unknown>) : undefined,
        ),
      // Result tools when the rollout admits them, structured output otherwise.
      structuredResults: (platform) =>
        this.workflowResultRollout.allows(platform, "graph-output") ||
        STRUCTURED_OUTPUT_PROVIDER_VALUES.includes(platform),
      workspaceHead: async (environment) => {
        const headRef = (
          await graphShell.git(environment, ["rev-parse", "--verify", "HEAD^{commit}"])
        ).trim();
        return { branch: environment.branch, headRef };
      },
      linkTicket: async (taskId, environmentId) => {
        await invokeCommand("update_kanban_task", { taskId, environmentId });
      },
      host: () => defaultCoordinatorHostCapabilities(),
    });
    context.graphLaunches = this.graphLaunches;
    this.multiReviewGraph = new MultiReviewGraphEngine({
      launches: this.graphLaunches,
      runs: this.graphRuns,
      storage,
    });
    // "Describe a graph" (item 215): backend-owned designer agent jobs.
    // Describe, goal verifier and subork sessions reach OpenCode the way every
    // other workflow does (`openCodeWorkflow`).
    this.graphDescribeProviders = new GraphAgentProviders({
      connection: (environment, agent) =>
        graphAgentBridgeConnection(invokeCommand, agent, environment),
      dependencies: { workflowResults: this.workflowResults, ...workflowProviderDependencies },
    });
    this.graphDescribe = new GraphDescribeService({
      storage,
      providers: this.graphDescribeProviders,
      workflowResults: this.workflowResults,
      ...(resolveAgentToolConnection
        ? { agentTools: { workflowResultConnection: resolveAgentToolConnection } }
        : {}),
      ...(assertAgentToolsReachable ? { assertAgentToolsReachable } : {}),
      rollout: this.workflowResultRollout,
      ceiling: async (projectId) => (await this.graphTemplates.getCeiling(projectId)).ceiling,
    });
    context.graphDescribe = this.graphDescribe;
    // A goal's optional verifier session (docs/architecture/goals.md).
    this.goalVerifierProviders = new GraphAgentProviders({
      connection: (environment, agent) =>
        graphAgentBridgeConnection(invokeCommand, agent, environment),
      dependencies: { workflowResults: this.workflowResults, ...workflowProviderDependencies },
    });
    this.goalVerifier = new NativeAgentGoalVerifier({
      storage,
      providers: this.goalVerifierProviders,
      workflowResults: this.workflowResults,
      ...(resolveAgentToolConnection
        ? { agentTools: { workflowResultConnection: resolveAgentToolConnection } }
        : {}),
      ...(assertAgentToolsReachable ? { assertAgentToolsReachable } : {}),
      rollout: this.workflowResultRollout,
    });
    // `ask_agents` (docs/architecture/suborks.md).
    this.suborkProviders = new GraphAgentProviders({
      connection: (environment, agent) =>
        graphAgentBridgeConnection(invokeCommand, agent, environment),
      dependencies: { workflowResults: this.workflowResults, ...workflowProviderDependencies },
    });
    context.resetWorkflowProviders = (environmentId) => {
      detachWorkflowBridges(environmentId);
      this.buildPipelines.resetProviders(environmentId);
      this.multiReviews.resetProviders(environmentId);
      this.graphAgents.providers.resetProviders(environmentId);
      this.graphDescribeProviders.resetProviders(environmentId);
      this.goalVerifierProviders.resetProviders(environmentId);
      this.suborkProviders.resetProviders(environmentId);
    };
    this.suborks = new NativeAgentSuborkService({
      storage,
      providers: this.suborkProviders,
      workflowResults: this.workflowResults,
      ...(resolveAgentToolConnection
        ? { agentTools: { workflowResultConnection: resolveAgentToolConnection } }
        : {}),
      ...(assertAgentToolsReachable ? { assertAgentToolsReachable } : {}),
      rollout: this.workflowResultRollout,
      modelCatalog: (environmentId) =>
        invokeCommand<AgentModel[]>("get_native_agent_model_catalog", { environmentId }),
      settingsTiers: (environment) =>
        launchSettingsTiers(
          invokeCommand,
          environment.projectId,
          environment as unknown as Record<string, unknown>,
        ),
      // A container's own command sandbox is not probed from the host: assume
      // none, which never overstates the tier.
      enforcementHost: (environment) =>
        environment.environmentType === "local"
          ? defaultCoordinatorHostCapabilities()
          : { claudeSandbox: false },
      announce: (sessionKey) => this.nativeAgents.announceSuborks(sessionKey),
      // Below `enforced`, a subork's answer is certified against the workspace.
      workspaceProbe: commandWorkspaceProbe(invokeCommand),
      acceptanceChecks: this.workflowResults,
    });
    context.suborks = this.suborks;
    this.agentTools.setSuborkToolHost?.(this.suborks);
    // `convert_to_pipeline`: an interactive tab's agent submits its own draft.
    this.agentTools.setAutoPipelineToolHost?.(
      autoPipelineToolHost(createAutoPipelineService(context, invokeCommand)),
    );
    // Live reviewers' `report_finding` calls reach the review through the
    // agent tools server, which lists the tool only for a reviewer it accepts.
    (
      this.agentTools as {
        setProvisionalFindingSink?: (sink: ProvisionalFindingSink | null) => void;
      }
    ).setProvisionalFindingSink?.(
      combineProvisionalFindingSinks([
        this.multiReviews.provisionalFindingSink(),
        this.buildPipelines.provisionalFindingSink(),
      ]),
    );
    this.featurePlanning = new FeaturePlanningService(
      storage,
      async <T>(command: string, args: Record<string, unknown> = {}) => {
        const handler = this.commands.get(command);
        if (!handler) throw unknownCommand(command);
        return (await handler(args, context)) as T;
      },
      {
        projectGit: this.projectGit,
        workflowResults: this.workflowResults,
        workflowResultRollout: this.workflowResultRollout,
        planUsage: this.runtime.accounts.planUsage,
        claudeDefaultModel,
        resolveAgentToolConnection,
        assertAgentToolsReachable,
        workflowAdmission: this.workflowAdmission,
        artifactDispatch,
      },
    );
    context.featurePlanning = this.featurePlanning;
    // Native agent queues are drained by NativeAgentService; this covers the
    // claude-tmux queues, whose dispatch types into a pane rather than calling
    // a bridge and so had no server-side drainer at all.
    this.promptQueues = new PromptQueueDrainer(
      storage,
      async <T>(command: string, args: Record<string, unknown> = {}) => {
        const handler = this.commands.get(command);
        if (!handler) throw unknownCommand(command);
        return (await handler(args, context)) as T;
      },
    );
    this.agentMail = new AgentMailService(storage, this.nativeAgents, this.promptQueues, {
      coordinatorMailForStoppedEnvironment: stoppedWorkerMailHook(
        storage,
        async (environmentId) => {
          const handler = this.commands.get("start_environment_background");
          if (handler) await handler({ environmentId }, context);
        },
      ),
      pipelineWorkers: combineWorkerMailPorts([
        this.buildPipelines.workerMail,
        this.multiReviews.workerMail,
      ]),
    });
    // A worker's queued mail becomes its next turn at its turn end.
    const workerMailbox = {
      claim: (environmentId: string, tabId: string, requestId: string) =>
        this.agentMail.claimPipelineWorkerMail(environmentId, tabId, requestId),
      settle: (
        environmentId: string,
        tabId: string,
        messageIds: readonly string[],
        outcome: "accepted" | "returned",
      ) => this.agentMail.settlePipelineWorkerMail(environmentId, tabId, messageIds, outcome),
    };
    this.buildPipelines.setWorkerMailbox(workerMailbox);
    this.multiReviews.setWorkerMailbox(workerMailbox);
    context.drainAgentMail = () => this.agentMail.drainInjects();
    // Scoped workflow wakeups (step 08), subscribed before any owner's first
    // discovery so nothing that commits during startup is missed. Each wake
    // reaches only the indexed keys of one environment; a durable record the
    // index does not hold yet is found by that owner's discovery instead.
    // Graph outputs whose type needs the repository (a workspace commit, a
    // file list) are checked through the same environment Git port.
    this.workflowResults.setEnvironmentValidator(
      gitEnvironmentValidator(
        createPipelineEnvironmentGit(storage, context.runtime.environments.fence),
        {
          verifyReviewPackage: (environmentId, reference) =>
            verifyEnvironmentReviewPackage(environmentId, reference, context),
        },
      ),
    );
    this.workflowResults.onAccepted((event) => {
      this.wakeWorkflows(event.environmentId, "result-accepted");
      // Graph runs map the slot to its one owning run instead.
      this.graphRuns.resultAccepted(event);
    });
    storage.addResourceChangeListener((change) => {
      // Readiness and execution identity (status, setup, bridge port/token)
      // all live on the environment record.
      if (change.resource === "environment" && !change.deleted) {
        this.wakeWorkflows(change.id, "environment-change");
        // A rename intent is recorded on the environment.
        this.activityJobs?.wake("pending-renames");
      }
      if (change.resource === "prompt-queue") this.activityJobs?.wake("tmux-queues");
      // Its pull request step may have stopped, or may run again.
      if (change.resource === "build-pipeline")
        void this.runtime.prMonitor.buildPipelinesChanged(this.context);
      // Leaves follow this node's settings.
      if (change.resource === "config") this.nodes.syncSettingsToLeaves();
    });
    this.reapPidServers = options.startupReapers?.localServers ?? reapOrphanedLocalServers;
    this.reapTmuxRuntimes =
      options.startupReapers?.claudeTmuxRuntimes ?? reapOrphanedClaudeTmuxRuntimes;
  }

  /** Owners driven by a keyed supervisor; an owner on its rollback driver ignores wakes. */
  private keyedWorkflowOwners(): KeyedWorkflowOwner[] {
    // Read lazily: a storage change can be announced while the constructor is
    // still building the owners.
    const owners: (KeyedWorkflowOwner | undefined)[] = [
      this.featurePlanning,
      this.buildPipelines,
      this.multiReviews,
      this.graphRuns,
    ];
    return owners.filter((owner): owner is KeyedWorkflowOwner => owner !== undefined);
  }

  private wakeWorkflows(environmentId: string, reason: WorkflowWakeReason): void {
    for (const owner of this.keyedWorkflowOwners()) {
      try {
        owner.wakeEnvironment(environmentId, reason);
      } catch (error) {
        log.warn("notice.failed", { step: "workflow-wake", error: formatLogError(error) });
      }
    }
  }

  /**
   * Fire-and-forget one-shot PR discovery after an agent turn ended.
   *
   * Deliberately not awaited: the activity sweep that produced this edge must
   * not slow down, or fail, because GitHub is slow. The probe itself is
   * idempotent — an environment already being monitored just gets its next
   * check brought forward.
   */
  /**
   * What a worker tab last said, for a coordinator status notice.
   *
   * Best effort and bounded: a short projection read with a deadline, so a
   * slow bridge delays the notice by at most a few seconds and never fails it.
   */
  private async lastAssistantExcerpt(
    environmentId: string,
    tabId: string,
  ): Promise<string | undefined> {
    const projection = await this.workerRead(environmentId, tabId, (agent, logicalSessionKey) =>
      this.nativeAgents.getProjection({
        environmentId,
        agent,
        logicalSessionKey,
        messageLimit: 6,
      }),
    );
    return lastAssistantText(projection?.messages);
  }

  /**
   * Whether a waiting worker tab is blocked on an approval or a question, from
   * its pending interactions rather than its activity state, which cannot say.
   * Reads session state only: the interactions need no transcript.
   */
  private async waitingBlocker(
    environmentId: string,
    tabId: string,
  ): Promise<CoordinatorWaiting | undefined> {
    const state = await this.workerRead(environmentId, tabId, (agent, logicalSessionKey) =>
      this.nativeAgents.getSessionStateUpdate({
        environmentId,
        agent,
        logicalSessionKey,
        viewVersion: 1,
        forceSnapshot: true,
      }),
    );
    return waitingBlocker(state?.status === "snapshot" ? state.value.interactions : undefined);
  }

  /** A short read of one worker tab's session with a deadline; null when unavailable. */
  private async workerRead<T>(
    environmentId: string,
    tabId: string,
    read: (agent: PersistedNativeAgentSession["agent"], logicalSessionKey: string) => Promise<T>,
  ): Promise<T | null | undefined> {
    const logicalSessionKey = `env-${environmentId}:${tabId}`;
    const session = (await this.context.storage.readNativeAgentSessionsSnapshot()).find(
      (candidate) =>
        candidate.environmentId === environmentId &&
        candidate.logicalSessionKey === logicalSessionKey,
    );
    if (!session) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 5_000);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        read(session.agent, logicalSessionKey).catch(() => null),
        deadline,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The single PR-monitor call site for a native turn-end edge.
   *
   * Called once per `isAgentTurnEndTransition` edge from `onActivityTransition`
   * — never per idle observation, and never for a fenced pre-dispatch idle,
   * which the observer refuses to apply (step 07). It reaches the PR monitor's
   * completion wakeup via `pr_monitor_probe_environment` →
   * `PrMonitorRuntime.wakeForCompletion` (step 05).
   */
  private probeForAgentCreatedPullRequest(environmentId: string, context: CommandContext): void {
    void Promise.resolve(context.probeAgentCreatedPullRequest?.(environmentId)).catch(
      (error: unknown) => {
        log.warn("notice.failed", {
          step: "pull-request-probe",
          environmentId,
          error: formatLogError(error),
        });
      },
    );
  }

  /** Opens the saved credential vault and starts the credential service. */
  private async startCredentials(): Promise<void> {
    if (this.credentials) return;
    const dataDir = this.context.storage.getDataDir();
    const { vault, vaults, status } = await openCredentialVault({
      dataDir,
      preference: credentialVaultPreference(
        process.env,
        this.context.runtimeFlavor ?? "production",
      ),
    });
    if (this.shuttingDown) return;
    const service = new CredentialService({
      records: this.context.storage.credentialRecordStore(),
      vault,
      vaults,
      vaultStatus: status,
      host: createCredentialHost(this.context),
      runRoot: path.join(dataDir, "credentials", "runs"),
    });
    this.credentials = service;
    this.context.credentials = service;
    this.agentTools.setCredentialToolHost?.(service);
    service.start();
  }

  /**
   * Startup work only the lease holder may do: operations a previous process
   * left unresolved are settled by exact Docker identity (an unreachable
   * daemon leaves them for the next attempt), and leftovers are swept.
   * `writer` is the lease to write with: a lease won late is not exposed on
   * the context until this settles (`ReclaimingRegistryWriter`). Runs once
   * per start (`registryWriterStartup`).
   */
  private async runWriterStartupWork(writer: RegistryWriter): Promise<void> {
    const recoveryContext = {
      storage: this.context.storage,
      emit: this.context.emit,
      strictDockerOwner: this.context.strictDockerOwner,
      registryWriterLease: writer,
    };
    await reconcileContainerOperations(recoveryContext).catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "container-operations",
        error: formatLogError(error),
      });
    });
    // Temporary credential grants and open credential runs of the previous
    // process cannot continue; settle their records.
    await this.credentials?.reconcileStartup().catch((error: unknown) => {
      log.warn("startup.step-failed", { step: "credentials", error: formatLogError(error) });
    });
    // Probe containers are never started; one left by an interrupted
    // manifest read is removed in the background.
    void cleanupStaleManifestProbes(this.context).catch(() => undefined);
    // Egress gateways whose runtime is gone (removed by hand, or by an
    // interrupted removal) are removed in the background too.
    void sweepOrphanEgressGateways(dockerOwnerNamespace(this.context.storage.getDataDir())).catch(
      () => undefined,
    );
  }

  async init(): Promise<void> {
    this.startupProgress("storage");
    await this.context.storage.init();
    // Before any observer can find the agents that stop took down.
    this.plannedStops.take();
    // A portable worker whose volume holds a command registry, a pending
    // handover or a pending detach refuses to start before any service does.
    await this.nodes.assertPortableVolume();
    this.startupProgress("services");
    // After `init`, which applies the upgrade from the single logging switch.
    this.startLogPolicy();
    try {
      this.runtime.changeTracking?.start();
    } catch (error) {
      log.warn("startup.step-failed", { step: "change-tracking", error: formatLogError(error) });
    }
    // Settles an update the previous process was applying; installing one is
    // what restarted this backend.
    try {
      this.hostMaintenance.init();
      await applyGhChannel(this.context, this.hostMaintenance.ghChannel());
    } catch (error) {
      log.warn("startup.step-failed", { step: "host-update-record", error: formatLogError(error) });
    }
    // Design startup recovery (interrupted operations, migrations, exports)
    // degrades the design feature on failure, never the backend; every design
    // command retries initialization lazily.
    await this.context.design?.initialize().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "design-storage",
        error: formatLogError(error, { message: false }),
      });
    });
    await this.webAnnotationRollout.refresh();
    // Unreadable annotation storage degrades that feature, not the backend.
    await this.webAnnotations.initialize().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "web-annotations",
        error: formatLogError(error, { message: false }),
      });
    });
    // Interrupts verification left unfinished by a previous process (never
    // re-run), then cleans up hourly. The preview runtime is optional.
    try {
      this.transcriptArtifacts.initialize();
    } catch (error) {
      log.warn("startup.step-failed", {
        step: "transcript-artifacts",
        error: formatLogError(error, { message: false }),
      });
    }
    if (this.transcriptArtifactRuntimeEnabled) {
      this.transcriptArtifactRuntime = await attachTranscriptArtifactRuntime(
        this.transcriptArtifacts,
        {
          dataDir: this.context.storage.getDataDir(),
        },
      );
    }
    // Preview definitions load before the gateway accepts commands; resolving
    // targets happens in the background so a slow Docker daemon cannot delay
    // startup. A registry that fails to load disables previews, not the backend.
    await this.context.previews?.init().catch((error: unknown) => {
      log.warn("startup.step-failed", { step: "preview-services", error: formatLogError(error) });
    });
    // Recovers interrupted MCP configuration operations. A failure disables
    // management, not the backend.
    await this.context.mcpManagement?.init().catch((error: unknown) => {
      log.warn("startup.step-failed", { step: "mcp-management", error: formatLogError(error) });
    });
    // Agent credentials. A vault that cannot open disables the feature, not
    // the backend: the tools and commands report it unavailable.
    await this.startCredentials().catch((error: unknown) => {
      log.warn("startup.step-failed", { step: "credentials", error: formatLogError(error) });
    });
    const terminalHistoryConfig = (await this.context.storage.loadConfig()).global;
    this.runtime.terminals.history.configureRetention({
      enabled: terminalHistoryConfig.terminalHistoryEnabled,
      sessionMb: terminalHistoryConfig.terminalHistoryRetentionMb,
      globalMb: terminalHistoryConfig.terminalHistoryGlobalRetentionMb,
      days: terminalHistoryConfig.terminalHistoryRetentionDays,
    });
    // Not awaited (efficiency D-5): the retention scan reads up to 8,192
    // history directories, and nothing before the gateway listens depends on
    // it. It marks the root pruned as it starts, so the first terminal session
    // does not repeat it, and a session that starts meanwhile is never pruned.
    void this.runtime.terminals.history
      .pruneStorage(this.context.storage.getDataDir())
      .catch((error: unknown) => {
        log.warn("startup.step-failed", {
          step: "terminal-history-prune",
          error: formatLogError(error),
        });
      });
    if (!this.terminalStartupReconciled) {
      // A terminal session id names state owned by this backend process. On a
      // renderer-only reload the backend stays alive and the id remains valid;
      // on backend startup no previous id can be honoured, so invalidate them
      // before the gateway can serve a pane snapshot.
      await this.context.storage.clearBackendTerminalSessionIds();
      this.terminalStartupReconciled = true;
    }
    // Do not accept commands while durable state claims work is still running
    // from a previous process. If this write fails, startup fails closed rather
    // than exposing progress that this backend can never complete.
    // Exclusive container mutation for this data directory. A second backend,
    // or one older than the directory's schema marker, keeps serving reads
    // while every container mutation is refused.
    // Schedules stop with the lease; Settings → Automations reads why. A lease
    // won late, from a holder that stopped refreshing it (a crash just before
    // this start), runs the writer-only startup work then instead of never,
    // with the won lease, and only once it settles do schedules fire and
    // container mutations get admitted. Either way the work runs once.
    this.startupProgress("recovery");
    const writerStartup = registryWriterStartup({
      runWriterStartupWork: (writer) => this.runWriterStartupWork(writer),
      announceSchedulerStatus: () => this.context.storage.announceSchedulerStatus(),
    });
    this.context.registryWriterLease ??= await openRegistryWriter(
      this.context.storage.getDataDir(),
      writerStartup.leaseOptions,
    );
    const lifecycleRecovery = await reconcileInterruptedEnvironmentLifecycleTasks(
      this.context.storage,
    );
    // Before any bridge or terminal can start in a half-moved worktree.
    await recoverInterruptedEnvironmentMoves(this.context);
    // And before any of them can start in a half-moved project checkout.
    await recoverInterruptedProjectMoves(this.context);
    // After both, which may still rely on such a lock. Not awaited: it reads every
    // local worktree, one of which may be on a slow disk, and nothing depends on it.
    void releaseStrandedMoveLocks(this.context).catch((error: unknown) => {
      log.warn("startup.step-failed", { step: "move-locks", error: formatLogError(error) });
    });
    // Before background launch or cleanup can act on their resources:
    // operations a previous process left unresolved are settled by exact
    // Docker identity. An unreachable daemon leaves them for the next attempt.
    await writerStartup.runIfHeld(this.context.registryWriterLease);
    this.githubDelivery = new GitHubDeliveryWorker(this.context);
    this.githubDelivery.start();
    // Counts out-of-memory kills of this installation's containers for the
    // usage view; a read-only observer, stopped at shutdown.
    this.runtime.containerOom.start(dockerOwnerNamespace(this.context.storage.getDataDir()));
    // The same follower's start and end events retire (or re-adopt) the loops
    // that read each container, instead of leaving them to fail their execs.
    const lifecycleReactor = new ContainerLifecycleReactor(() => this.context);
    this.removeContainerLifecycleListener?.();
    this.removeContainerLifecycleListener = this.runtime.onContainerLifecycle(
      (containerId, action) => {
        lifecycleReactor.handle(containerId, action);
        if (action === "start") this.githubDelivery?.containerStarted(containerId);
      },
    );
    this.startupProgress("agent-tools");
    await this.agentTools.start(this.agentToolsPort);
    this.reserveOwnedPreviewPorts();
    // No renderer can be alive yet, so every persisted `frontend` activity
    // snapshot belongs to a process that is gone. They cannot be retracted
    // later — the aggregate is a max — so a renderer that quit mid-turn would
    // otherwise leave its environment showing "working" forever.
    await this.context.storage.clearFrontendAgentActivity().catch((error) => {
      log.warn("startup.step-failed", {
        step: "stale-agent-activity",
        error: formatLogError(error),
      });
    });
    this.activityLeaseSweep ??= setInterval(() => {
      recurringWorkMetrics.requested("activity-lease-expiry");
      void recurringWorkMetrics
        .observe("activity-lease-expiry", () =>
          this.context.storage.expireFrontendAgentActivityLeases(),
        )
        .catch((error) => {
          log.warn("startup.step-failed", {
            step: "agent-activity-leases",
            error: formatLogError(error),
          });
        });
    }, FRONTEND_AGENT_ACTIVITY_LEASE_MS / 2);
    this.activityLeaseSweep.unref?.();
    // Monotonic deadlines do not count time the host spent asleep; on resume
    // every scheduler runs its overdue keys once instead of waiting it out.
    this.hostSuspendDetector ??= new HostSuspendDetector({
      onSuspend: (suspendedMs) => {
        recurringDiagnosticsRegistry.notifySuspension(suspendedMs);
        this.scheduledJobs.wake();
      },
    });
    this.hostSuspendDetector.start();
    this.machineLoad.start();
    if (process.env.NODE_ENV !== "test") this.diagnostics.health.start();
    this.accountAutoSwitch.start();
    // Containers hold Claude logins access-only; this hands them each host
    // renewal and renews the host login before it lapses.
    this.claudeLoginKeeper ??= new ContainerClaudeLoginKeeper(this.context, {
      refreshHostLogin: (account) => refreshHostClaudeLogin(this.context, account),
    });
    this.claudeLoginKeeper.start();
    // Grok, OpenCode and Pi logins: pushed again whenever the host's file changes.
    this.containerLoginFileWatcher ??= new ContainerLoginFileWatcher(this.context);
    this.containerLoginFileWatcher.start();
    this.codexLoginRefresher = createCodexLoginRefresher(this.context);
    // Before the gateway can accept a start command: bridges left behind by a
    // backend that died without draining must be reaped first, or the codex
    // pidfile they still hold blocks this instance's app-server ownership.
    const reaperStorage = {
      loadEnvironments: async (): Promise<Environment[]> => {
        const [environments, workspaces, bugReports] = await Promise.all([
          this.context.storage.loadEnvironments(),
          this.context.storage.coordinators.listCoordinatorWorkspaces(),
          this.context.storage.bugReports.listBugReports(),
        ]);
        const coordinatorRuntimes = workspaces.flatMap((workspace) =>
          workspace.conversations.flatMap((conversation): Environment[] =>
            conversation.bridgePid === undefined || !conversation.agent
              ? []
              : [
                  {
                    id: coordinatorRuntimeId(workspace.id, conversation.id),
                    projectId: workspace.projectId,
                    name: "Coordinator",
                    branch: workspace.repositoryStatus?.branch ?? "",
                    containerId: null,
                    status: "stopped",
                    prUrl: null,
                    prState: null,
                    hasMergeConflicts: null,
                    createdAt: conversation.createdAt,
                    networkAccessMode: "restricted",
                    order: 0,
                    environmentType: "local",
                    ...coordinatorBridgeEnvironmentFields(conversation),
                    setupPhase: "ready",
                    setupScriptsComplete: true,
                  } as Environment,
                ],
          ),
        );
        const bugReportRuntimes = bugReportReaperEnvironments(bugReports);
        return [...environments, ...coordinatorRuntimes, ...bugReportRuntimes];
      },
      updateEnvironment: async (environmentId: string, fields: Partial<Environment>) => {
        const bugReportId = bugReportIdFromRuntimeId(environmentId);
        if (bugReportId) {
          return updateBugReportBridgeFromEnvironment(this.context.storage, bugReportId, fields);
        }
        const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
        const conversationId = coordinatorConversationIdFromRuntimeId(environmentId);
        if (!coordinatorId || !conversationId) {
          return this.context.storage.updateEnvironment(environmentId, fields);
        }
        const workspace =
          await this.context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
        if (!workspace) return null;
        return this.context.storage.coordinators.mutateCoordinatorWorkspace(
          workspace.projectId,
          (current) =>
            current && current.id === coordinatorId
              ? {
                  ...current,
                  conversations: current.conversations.map((conversation) =>
                    conversation.id === conversationId
                      ? {
                          ...conversation,
                          ...coordinatorBridgeIdentityFromEnvironment(conversation.agent, fields),
                        }
                      : conversation,
                  ),
                  updatedAt: new Date().toISOString(),
                }
              : current,
        );
      },
    };
    this.startupProgress("orphan-reaping");
    await this.reapPidServers({ storage: reaperStorage }).catch((error) => {
      log.warn("startup.step-failed", {
        step: "orphaned-local-servers",
        ...classifyCommandFailure(error),
        error: formatLogError(error),
      });
    });
    // claude-tmux leaves no PID behind — its sessions belong to a tmux server
    // we do not own — so its orphans are found by their runtime roots instead.
    await this.reapTmuxRuntimes({
      storage: this.context.storage,
      runtimeRootPrefix: claudeTmuxRuntimeRootPrefix(this.context.storage.getDataDir()),
    }).catch((error) => {
      log.warn("startup.step-failed", {
        step: "orphaned-claude-tmux",
        ...classifyCommandFailure(error, { tools: ["tmux"] }),
        error: formatLogError(error),
      });
    });
    // The durable deletion tombstone stays in place across a crash so queues,
    // pipelines, and starts remain blocked. Once orphaned processes have been
    // reaped, re-admit the ordinary idempotent delete path; it owns every child
    // cleanup and removes the tombstone only by removing the environment.
    const deleteEnvironment = this.commands.get("delete_environment");
    if (!deleteEnvironment && lifecycleRecovery.deletionRecoveryEnvironmentIds.length > 0) {
      throw new Error("Delete command is unavailable during lifecycle recovery");
    }
    for (const environmentId of lifecycleRecovery.deletionRecoveryEnvironmentIds) {
      const recovery = Promise.resolve(deleteEnvironment?.({ environmentId }, this.context));
      void recovery.catch(() => {
        // Detailed subprocess failures are logged at their owning boundary.
        // Keep this coordination log free of paths, command output, or secrets.
        log.warn("startup.deletion-pending", { environmentId });
      });
    }
    // Finishes cleanup that earlier deletions could not, and removes bridge
    // state and design canvases whose environment is gone. Background work: it never blocks the
    // gateway and never rejects.
    this.startupCleanupPass = runStartupEnvironmentCleanup(this.context);
    this.startupProgress("durable-work");
    // Rows that projects removed before removal deleted their content left
    // behind (#2328); background, never rejects.
    void sweepRemovedProjectContentAtStartup(this.context.storage);
    const reconcileTabTeardowns = this.commands.get("reconcile_tab_teardowns");
    if (reconcileTabTeardowns) {
      await Promise.resolve(reconcileTabTeardowns({}, this.context)).catch((error: unknown) => {
        log.warn("startup.step-failed", { step: "tab-teardowns", error: formatLogError(error) });
      });
    }

    let retiredReviewCleanup: Promise<void> | undefined;
    // A stuck entry backs off on its own rather than starting a bridge every pass.
    const retiredReviewBackoff = new RetiredReviewBackoff();
    const reconcileRetiredReviews = () => {
      if (retiredReviewCleanup) return retiredReviewCleanup;
      retiredReviewCleanup = cleanupRetiredLoopedReviews(
        this.context.storage,
        async <T>(command: string, args: Record<string, unknown>) => {
          const handler = this.commands.get(command);
          if (!handler) throw new Error("Review bridge command is unavailable");
          return (await handler(args, this.context)) as T;
        },
        this.runtime.accounts.planUsage,
        retiredReviewBackoff,
      )
        .catch(() => {
          log.warn("startup.looped-review-pending");
        })
        .finally(() => {
          retiredReviewCleanup = undefined;
        });
      return retiredReviewCleanup;
    };
    await reconcileRetiredReviews();

    // Start durable pipelines only after stale bridge ownership and interrupted
    // environment deletion have been reconciled. A doomed pipeline is skipped
    // without preventing the gateway from becoming available.
    await this.buildPipelines.init().catch((error) => {
      log.warn("startup.step-failed", { step: "build-pipelines", error: formatLogError(error) });
    });
    this.context.runtime.linearCompletionComments.start(this.context.storage);
    this.context.runtime.githubCompletionComments.start(this.context.storage, (projectId) =>
      requireGitHubProject(this.context, projectId),
    );
    await this.multiReviews.init().catch((error) => {
      log.warn("startup.step-failed", { step: "multi-reviews", error: formatLogError(error) });
    });
    // Non-blocking: the first discovery recovers every run with an obligation.
    await this.graphRuns.init().catch((error) => {
      log.warn("startup.step-failed", { step: "graph-runs", error: formatLogError(error) });
    });
    // Runs that ended before they had an environment are bounded (item 214).
    void this.graphLaunches.sweep().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "graph-launch-sweep",
        error: formatLogError(error, { message: false }),
      });
    });
    await this.graphDescribe.init().catch((error) => {
      log.warn("startup.step-failed", { step: "graph-describe", error: formatLogError(error) });
    });
    await this.suborks.init().catch((error) => {
      log.warn("startup.step-failed", { step: "suborks", error: formatLogError(error) });
    });
    // Environment-less mock runs of deleted projects (item 213); off the startup path.
    void this.graphMock.sweepOrphans().catch(() => undefined);

    // Working pipelines light the sidebar again after a restart; runs in the background.
    void this.buildPipelineActivity.start().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "build-pipeline-activity",
        error: formatLogError(error),
      });
    });
    // Waiting runs light the sidebar again after a restart; runs in the background.
    void this.graphRunAttention.start().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "graph-run-attention",
        error: formatLogError(error),
      });
    });
    // Failure marks an older backend kept after a success; once, in the background.
    void this.storedFailureCorrection.run().catch((error: unknown) => {
      log.warn("startup.step-failed", {
        step: "stored-failure-correction",
        error: formatLogError(error),
      });
    });
    this.startupProgress("agents");
    const reconcilePendingEnvironmentRenames = this.commands.get(
      "reconcile_pending_environment_renames",
    );
    if (reconcilePendingEnvironmentRenames) {
      // Naming intent is durable backend work. Complete startup reconciliation
      // before native launch recovery, even when no renderer has mounted the
      // environment. First-prompt preparation itself only schedules this work:
      // it may be called while environment start already owns the lifecycle queue.
      await Promise.resolve(reconcilePendingEnvironmentRenames({}, this.context)).catch(
        (error: unknown) => {
          log.warn("startup.step-failed", {
            step: "pending-renames",
            error: formatLogError(error),
          });
        },
      );
    }
    // Parked steers' receipt checks wait for the activity sweep below: both
    // need the session's lease, and only the sweep holds up the gateway.
    this.nativeAgents.holdPassiveSteerChecks();
    await this.nativeAgents.init().catch((error) => {
      log.warn("startup.step-failed", {
        step: "native-agent-launches",
        error: formatLogError(error),
      });
    });
    // An interrupted Deliver now may need a remote steer receipt. Drains
    // and presence join this recovery, but the gateway need not wait for it.
    void this.agentMail.init().catch((error) => {
      log.warn("startup.step-failed", { step: "agent-mail", error: formatLogError(error) });
    });
    const reconcileOrphanedTabResources = this.commands.get("reconcile_orphaned_tab_resources");
    let orphanReconcileInFlight: Promise<void> | null = null;
    const reconcileOrphanedTabResourcesOnce = (): void => {
      if (!reconcileOrphanedTabResources) return;
      recurringWorkMetrics.requested("tab-cleanup");
      if (orphanReconcileInFlight) {
        recurringWorkMetrics.coalesced("tab-cleanup");
        return;
      }
      orphanReconcileInFlight = recurringWorkMetrics
        // Async, so a handler that throws synchronously rejects into the
        // catch below instead of escaping a caller that does not await.
        .observe("tab-cleanup", async () => reconcileOrphanedTabResources({}, this.context))
        .then(() => activityLog.recovered("job.failed", `${this.logScope}:orphaned-tab-resources`))
        .catch((error: unknown) => {
          activityLog.throttled("warn", "job.failed", {
            scope: `${this.logScope}:orphaned-tab-resources`,
            error,
            fields: () => ({ error: formatLogError(error, { stack: false }) }),
          });
        })
        .finally(() => {
          orphanReconcileInFlight = null;
        });
    };
    // Started, not awaited (efficiency L-3): the sweep visits every
    // environment in turn (a tmux listing, a Docker exec into each running
    // container) and nothing before the gateway listens needs its result. The
    // order is safe because the sweep reaps nothing younger than its one-hour
    // grace (NATIVE_TAB_ORPHAN_GRACE_MS, and the tmux sweep's own hour counted
    // from first sighting), so no tab this startup restores can be taken by
    // it. Run through the 60 s job's coalescing guard, so the first job pass
    // cannot start a second sweep beside this one.
    reconcileOrphanedTabResourcesOnce();
    if (!this.setupStartupReconciled) {
      const environments = await this.context.storage.loadEnvironments();
      // Mark before starting any pending setup. If init is retried on this same
      // backend instance, a live setup task must not be mistaken for work left
      // by a dead process or admitted a second time.
      this.setupStartupReconciled = true;
      const ensureEnvironmentSetup = this.commands.get("ensure_environment_setup");
      for (const environment of environments) {
        if (environment.cleanupAfterMergeRequestedAt) {
          scheduleMergeCleanupRecovery(environment.id, this.context);
        }
        if (
          environment.status !== "running" ||
          environment.setupScriptsComplete ||
          environment.setupOverride
        )
          continue;
        if (environment.setupPhase === "running") {
          // A persisted `running` phase belongs to the process that owned its
          // PTY. Repository-controlled setup may not be idempotent, so fence
          // that interrupted attempt and require an explicit retry or override.
          await this.context.storage
            .updateEnvironment(environment.id, {
              setupPhase: "failed",
              setupCompletedAt: new Date().toISOString(),
              lifecycleError: "Environment setup was interrupted. Retry setup to continue.",
            })
            .catch((error: unknown) => {
              log.warn("startup.setup-fence-failed", {
                environmentId: environment.id,
                error: formatLogError(error),
              });
            });
          continue;
        }
        if (environment.setupPhase !== "pending" || !ensureEnvironmentSetup) continue;
        // Pending means no setup attempt was published, so there is no side
        // effect to replay. Adopt it once now that setup no longer depends on a
        // mounted terminal component.
        void Promise.resolve(
          ensureEnvironmentSetup({ environmentId: environment.id }, this.context),
        ).catch((error: unknown) => {
          log.warn("startup.setup-adopt-failed", {
            environmentId: environment.id,
            error: formatLogError(error),
          });
        });
      }
    }
    // Adopts planning conversations the previous renderer-driven controller
    // left in flight, then advances every durable record on its own timer.
    await this.featurePlanning.init().catch((error) => {
      log.warn("startup.step-failed", { step: "feature-planning", error: formatLogError(error) });
    });
    // Hydrate the sidebar from bridge-owned session snapshots before the
    // gateway accepts a renderer. A refresh therefore sees active environments
    // immediately, without mounting each tab to recreate client state.
    await this.nativeAgents.reconcileAgentActivity().catch((error) => {
      log.warn("startup.step-failed", {
        step: "native-agent-activity",
        error: formatLogError(error),
      });
    });
    this.nativeAgents.releasePassiveSteerChecks();
    // Annotation requests reconcile against native dispatch state, so start
    // only once native sessions are restored. Runs with no renderer mounted.
    this.webAnnotations.startReconciler();
    const reconcileClaudeState = this.commands.get("reconcile_claude_state_polling");
    if (reconcileClaudeState) {
      await Promise.resolve(reconcileClaudeState({}, this.context)).catch((error: unknown) => {
        log.warn("startup.step-failed", {
          step: "claude-terminal-activity",
          ...classifyCommandFailure(error, { tools: ["docker", "tmux"] }),
          error: formatLogError(error),
        });
      });
    }
    // Started, not awaited (efficiency L-3): the presence refresh and the two
    // drains below repeat as 2 s jobs, each coalesces a call made while one is
    // in flight, and nothing before the gateway listens reads their result.
    void this.agentMail.refreshPresence().catch((error) => {
      log.warn("startup.step-failed", {
        step: "agent-mail-presence",
        error: formatLogError(error),
      });
    });
    // Queued tmux prompts left behind by a quit or crash drain from here, with
    // no renderer involved. NativeAgentService drains its own queues on its own
    // sweep; this one shares the activity sweep rather than adding a third
    // interval over the same store.
    void this.promptQueues.drainAll().catch((error) => {
      log.warn("startup.step-failed", { step: "tmux-prompt-queues", error: formatLogError(error) });
    });
    void this.agentMail.drainInjects().catch((error) => {
      log.warn("startup.step-failed", { step: "agent-mail-drain", error: formatLogError(error) });
    });
    let tabTeardownReconcileInFlight: Promise<void> | null = null;
    const reconcileTabTeardownsOnce = (): void => {
      if (!reconcileTabTeardowns) return;
      recurringWorkMetrics.requested("tab-cleanup");
      if (tabTeardownReconcileInFlight) {
        recurringWorkMetrics.coalesced("tab-cleanup");
        return;
      }
      tabTeardownReconcileInFlight = recurringWorkMetrics
        .observe("tab-cleanup", () => Promise.resolve(reconcileTabTeardowns({}, this.context)))
        .then(() => activityLog.recovered("job.failed", `${this.logScope}:tab-teardowns`))
        .catch((error: unknown) => {
          activityLog.throttled("warn", "job.failed", {
            scope: `${this.logScope}:tab-teardowns`,
            error,
            fields: () => ({ error: formatLogError(error, { stack: false }) }),
          });
        })
        .finally(() => {
          tabTeardownReconcileInFlight = null;
        });
    };
    let coordinatorWorkflowReconcileInFlight: Promise<void> | null = null;
    const reconcileCoordinatorWorkflows = () =>
      runCoordinatorMaintenance(
        () => {
          recurringWorkMetrics.requested("coordinator-repair");
          if (coordinatorWorkflowReconcileInFlight) {
            recurringWorkMetrics.coalesced("coordinator-repair");
            return;
          }
          coordinatorWorkflowReconcileInFlight = recurringWorkMetrics
            .observe("coordinator-repair", () =>
              this.coordinators
                .reconcileWorkflowNotifications()
                // A delegation closed by an edge whose wake never reached the mail
                // store — a crash, a storage fault — is finished here. The wake is
                // idempotent on `wokenAt`, so a delivered one is not repeated.
                .then(() => this.coordinators.reconcileWorkerDelegations())
                // Last, so what the steps above reported is on its way already.
                .then(() => this.standingWakes.sweep()),
            )
            .then(() =>
              activityLog.recovered("job.failed", `${this.logScope}:coordinator-workflows`),
            )
            .catch((error) => {
              activityLog.throttled("warn", "job.failed", {
                scope: `${this.logScope}:coordinator-workflows`,
                error,
                fields: () => ({ error: formatLogError(error, { stack: false }) }),
              });
            })
            .finally(() => {
              coordinatorWorkflowReconcileInFlight = null;
            });
        },
        () => this.coordinators.sweepWatchedPullRequests(),
        (error) => {
          activityLog.throttled("warn", "job.failed", {
            scope: `${this.logScope}:coordinator-pr-watches`,
            error,
            fields: () => ({ error: formatLogError(error, { stack: false }) }),
          });
        },
      );
    if (!this.activityJobs) {
      // Step 08: every part of the former 2 s bundle and the 60 s maintenance
      // is its own named due job (see backend-activity-jobs.ts).
      const jobLog = (name: string) => ({
        onError: (error: unknown) => {
          activityLog.throttled("warn", "job.failed", {
            scope: `${this.logScope}:${name}`,
            error,
            fields: () => ({ error: formatLogError(error, { stack: false }) }),
          });
        },
        onSuccess: () => activityLog.recovered("job.failed", `${this.logScope}:${name}`),
      });
      const jobs: BackendActivityJob[] = [
        {
          name: "activity",
          kind: "native-activity-sweep",
          priority: "progress",
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          run: () => this.nativeAgents.reconcileAgentActivity(),
          ...jobLog("activity"),
        },
        {
          name: "tmux-queues",
          kind: "tmux-queue-drain",
          priority: "progress",
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          // Every 2 s while a tmux queue holds work, else a 30 s safety pass;
          // a prompt-queue change wakes it.
          run: async () => {
            const pending = await this.promptQueues.drainAll();
            return pending === 0 ? TMUX_QUEUE_SAFETY_MS : undefined;
          },
          ...jobLog("tmux-queues"),
        },
        {
          name: "mail-presence",
          kind: "mail-presence",
          priority: "progress",
          // Presence entries expire after 4 s; a 2 s refresh keeps them live.
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          run: () => this.agentMail.refreshPresence(),
          ...jobLog("mail-presence"),
        },
        {
          name: "mail-injection",
          kind: "mail-injection",
          priority: "progress",
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          run: () => this.agentMail.drainInjects(),
          ...jobLog("mail-injection"),
        },
        // Agent-test profiles only: a spec may shorten the period after which
        // a stopped worker's delegation closes (`coordinator/repair-job.ts`).
        coordinatorRepairJob({
          intervalMs: MAINTENANCE_JOB_MS,
          timing: this.agentTestTiming,
          repair: async () => {
            reconcileCoordinatorWorkflows();
            await coordinatorWorkflowReconcileInFlight;
          },
          ...jobLog("coordinator-repair"),
        }),
        {
          name: "home-status",
          kind: "coordinator-repair",
          priority: "recovery",
          // Resumes status questions a restart interrupted, retries machines
          // that were away, and ends a wait nobody is left to end.
          intervalMs: HOME_STATUS_JOB_MS,
          run: async () => this.context.homeStatus?.advance(),
          ...jobLog("home-status"),
        },
        {
          name: "mail-retention",
          kind: "mail-retention",
          priority: "maintenance",
          intervalMs: MAINTENANCE_JOB_MS,
          run: async () => {
            await observeSweepStep("mail-retention", () =>
              this.context.storage
                .loadConfig()
                .then((config) =>
                  this.context.storage.pruneAgentMail(
                    config.global.agentMessaging?.retentionDays ?? 14,
                  ),
                ),
            );
            // Hourly at most: drops expired build and review summaries, adds missing ones.
            await this.context.storage.workHistory.sweepWorkHistory();
          },
          ...jobLog("mail-retention"),
        },
        {
          name: "retired-looped-reviews",
          kind: "tab-cleanup",
          priority: "maintenance",
          intervalMs: MAINTENANCE_JOB_MS,
          run: reconcileRetiredReviews,
          ...jobLog("retired-looped-reviews"),
        },
        {
          name: "tab-teardowns",
          kind: "tab-cleanup",
          priority: "maintenance",
          intervalMs: MAINTENANCE_JOB_MS,
          run: async () => {
            reconcileTabTeardownsOnce();
            await tabTeardownReconcileInFlight;
          },
          ...jobLog("tab-teardowns"),
        },
        {
          name: "tab-orphans",
          kind: "tab-cleanup",
          priority: "maintenance",
          intervalMs: MAINTENANCE_JOB_MS,
          run: async () => {
            reconcileOrphanedTabResourcesOnce();
            await orphanReconcileInFlight;
          },
          ...jobLog("tab-orphans"),
        },
      ];
      if (reconcileClaudeState) {
        jobs.push({
          name: "claude-state",
          kind: "claude-state-reconcile",
          priority: "recovery",
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          run: async () => {
            await observeSweepStep("claude-state-reconcile", () =>
              reconcileClaudeState({}, this.context),
            );
          },
          ...jobLog("claude-state"),
        });
      }
      if (reconcilePendingEnvironmentRenames) {
        jobs.push({
          name: "pending-renames",
          kind: "pending-rename-reconcile",
          priority: "recovery",
          intervalMs: ACTIVITY_JOB_MS,
          fixedRate: true,
          // Rename intent (task 9): every 2 s while an environment carries
          // one, else a 30 s safety pass; an environment change wakes it.
          run: async () => {
            const result = (await observeSweepStep("pending-rename-reconcile", () =>
              reconcilePendingEnvironmentRenames({}, this.context),
            )) as { pending?: unknown } | undefined;
            return typeof result?.pending === "number" && result.pending === 0
              ? RENAME_SAFETY_MS
              : undefined;
          },
          ...jobLog("pending-renames"),
        });
      }
      this.activityJobs = new BackendActivityJobs(
        jobs,
        this.activityJobClock
          ? { now: this.activityJobClock.now, timers: this.activityJobClock.timers }
          : {},
      );
      this.activityJobs.start();
    }
    // This credential persists across restarts, so an already configured MCP
    // client can reconnect the instant the listener binds. Publish it only
    // after every authoritative recovery and service initializer above has
    // completed; accepting mutations earlier would race stale backend state.
    await this.controlMcp.start().catch((error) => {
      // MCP is an optional local control surface. A port conflict should be
      // visible in Settings, but must not prevent the rest of Orkestrator from
      // opening so the user can diagnose it. A taken fixed port is retried
      // with backoff, so the listener may still bind later.
      log.warn("startup.step-failed", { step: "control-mcp", error: formatLogError(error) });
    });
    // A retried bind that succeeds later must keep previews off its port too.
    this.controlMcp.onStateChange?.(() => {
      if (this.shuttingDown) return;
      this.reserveOwnedPreviewPorts();
      this.context.emit(controlMcpStateChangedEvent, {});
    });
    // Backend-owned timing for scheduled jobs. Fires need the registry writer
    // lease, the Control MCP (coordinator schedules) and the agent tools.
    this.scheduledJobs.start();
    // Resume follow-ups committed before a restart (outbox recovery).
    this.richInteractions.start();
    // The daily self-improvement check; it runs nothing while its switch is off.
    this.selfImprovement.start();
    // Restore watchers and PR polling before clients can read their state.
    // Auto-merge subscribes before PR monitoring resumes.
    await Promise.all([
      this.runtime.diffStats.sync(this.context).catch((error: unknown) => {
        log.warn("startup.step-failed", { step: "diff-watchers", error: formatLogError(error) });
      }),
      // Before the monitor resumes, so stored results are current when
      // Auto-merge and coordinators read them.
      this.mergeDecisions
        .start()
        .catch((error: unknown) => {
          log.warn("startup.step-failed", {
            step: "merge-decisions",
            error: formatLogError(error),
          });
        })
        .then(() => this.prAutoMerge.resume()),
    ]);
    // Builds that stopped without a pull request are watched with no window open.
    void this.runtime.prMonitor.buildPipelinesChanged(this.context);
    // Agent shell commands waiting on the user (sign-in links, codes, ENTER).
    this.agentHumanPrompts.start();
    // What is left with the user, on each record; a failed pass retries itself.
    void this.pendingUserRequests.start();
    this.reserveOwnedPreviewPorts();
    // Node links reach other machines; they start after local recovery and
    // never block it.
    await this.nodes.start().catch((error) => {
      // A portable worker's isolation rule is fatal, never a degraded feature.
      if (error instanceof PortableWorkerPolicyError) throw error;
      log.warn("startup.step-failed", {
        step: "command-node-links",
        code: errorCode(error),
        error: formatLogError(error, { message: false }),
      });
    });
    await this.nodePortal.start().catch((error) => {
      log.warn("startup.step-failed", {
        step: "command-node-portal",
        code: errorCode(error),
        error: formatLogError(error, { message: false }),
      });
    });
    this.nodeCoordination.start();
    this.context.fleetUpdate = new FleetUpdateCoordinator(this.context, (args) =>
      this.commands.get("public_action")!(args, this.context),
    );
    this.context.fleetUpdate.wake();
    // Capability reconciliation resumes whatever a previous run left in flight.
    await this.context.capabilities
      ?.init()
      .then(() => this.context.capabilities?.start())
      .catch((error: unknown) => {
        capabilityLog.warn("service.init-failed", {
          error: formatLogError(error, { message: false }),
        });
      });
    // Shared usage readings: once now, then a minute apart as a last resort for
    // anything an event did not trigger (a node with nothing new costs a collect).
    // `init()` can be re-entered by a supervisor retrying a partial startup;
    // a second interval would double the collects and leak the first handle.
    if (!this.usageSyncTimer) {
      void this.usageSync.syncAll();
      this.usageSyncTimer = setInterval(() => void this.usageSync.syncAll(), 60_000);
      this.usageSyncTimer.unref?.();
    }
    this.coordinators.startStatusWakes();
    this.usageLimitNotices.start();
    reconcileCoordinatorWorkflows();
    // Tell the user now, not when a review stage silently fails to submit its
    // result: can agents in containers reach the agent tools server? Runs in
    // the background (a blocked probe takes seconds) and never rejects.
    // Disposable test backends (the CLI tests and scenarios) turn it off: each
    // runs on a new data directory, so its probe network would belong to an
    // owner no reaper revisits. A later on-demand check still runs.
    if (process.env.ORKESTRATOR_HOST_REACHABILITY_CHECK !== "off") {
      void this.containerHostReachability?.check("boot");
    }
  }

  /**
   * Whether `command` is registered, independent of whether it can run now.
   *
   * The gateway gates metric labels on this so a name it rejects is never
   * retained, including when `invoke` refuses for an unrelated reason such as
   * shutdown and so never reaches the registry lookup below.
   */
  hasCommand(command: string): boolean {
    return this.commands.has(command);
  }

  /**
   * The `access` of `command`'s definition, `undefined` without one: the
   * workspace grant allow-list the gateway and the relay apply (plan item 7012).
   */
  commandAccess(command: string): CommandAccess | undefined {
    return this.commands.contracts.get(command)?.access;
  }

  /**
   * Whether `command` may run inside a batched invoke (network-bytes 2037):
   * its definition is an eligible local read. A command without a definition never is.
   */
  commandBatchable(command: string): boolean {
    const def = this.commands.contracts.get(command);
    return def ? isBatchableCommandDef(def) : false;
  }

  /** Orkestrator's own listeners can never be registered as preview targets. */
  private requireGraphLaunches() {
    const launches = this.context.graphLaunches;
    if (!launches) throw new Error("Graph launches are unavailable");
    return launches;
  }

  /** The scheduler and the executor that runs each fire as its owner. */
  private createScheduledJobs(storage: StorageService): ScheduledJobService {
    const handlers = publicActionHandlers();
    const controlMcp = this.controlMcp;
    const agentTools = this.agentTools;
    // The registry writer lease is the data directory's single-writer
    // guard: a second backend sharing it never fires schedules.
    const isWriter = () => this.context.registryWriterLease?.isHeld() ?? true;
    const enabled = () => schedulingEnabled(storage);
    const { prMonitor } = this.runtime;
    const sources = createEventSources({
      storage,
      activity: (session) =>
        this.nativeAgents.sessionTurnActivitySnapshot(
          session.environmentId,
          session.agent,
          session.logicalSessionKey,
        ),
      onActivity: (listener) => {
        this.agentActivityListeners.add(listener);
        return () => this.agentActivityListeners.delete(listener);
      },
      monitor: {
        announcedStates: () => prMonitor.announcedStates(),
        relayedHealth: (environment, announced) => prMonitor.relayedHealth(environment, announced),
        onEvent: (listener) => prMonitor.onEvent(listener),
      },
      github: {
        token: () => requireGitHubToken(this.context),
        pullRequest: (token, ref) => getGitHubPullRequest(token, ref),
        failedChecks: (token, ref, detail) =>
          readFailedChecks(token, ref, detail.headSha, detail.checks),
      },
    });
    const { events, delivery } = createAutomationEvents(storage, sources, {
      isWriter,
      enabled,
      log: ({ event, source }, error) =>
        scheduledLog.warn(event, {
          source,
          ...(error === undefined ? {} : { error: formatLogError(error) }),
        }),
    });
    const executor = new ScheduledJobExecutor({
      events: delivery,
      invoke: (command, args) => this.invoke(command, args ?? {}),
      storage: {
        sendAgentMail: (sender, input) => storage.sendAgentMail(sender, input),
        coordinators: storage.coordinators,
      },
      publicHandlers: () => handlers,
      // Scheduled graph launches (item 214) go through the one launch service.
      graphs: {
        launch: (request, origin) => this.requireGraphLaunches().launch(request, origin),
        options: (input) => this.requireGraphLaunches().options(input),
      },
      ...(controlMcp.callCoordinatorTool &&
      controlMcp.listCoordinatorTools &&
      controlMcp.credentialPolicy
        ? {
            controlMcp: {
              credentialPolicy: (id: string) => controlMcp.credentialPolicy!(id),
              callCoordinatorTool: (scope, tool, args) =>
                controlMcp.callCoordinatorTool!(scope, tool, args),
              listCoordinatorTools: (scope) => controlMcp.listCoordinatorTools!(scope),
            },
          }
        : {}),
      ...(agentTools.callToolAs && agentTools.listToolsAs
        ? {
            agentTools: {
              callTool: (scope, tool, args) => agentTools.callToolAs!(scope, tool, args),
              listTools: (scope) => agentTools.listToolsAs!(scope),
            },
          }
        : {}),
    });
    return new ScheduledJobService({
      store: storage.scheduledJobStore(),
      executor,
      events,
      templates: AUTOMATION_TEMPLATES,
      isWriter,
      enabled,
      ownerLabel: async (owner) => {
        if (owner.kind === "control-mcp") {
          const credential = controlMcp
            .getSettings()
            .credentials.find((item) => item.id === owner.credentialId);
          return `MCP: ${credential?.label ?? owner.credentialId}`;
        }
        if (owner.kind === "agent") {
          const environment = await storage.getEnvironment(owner.environmentId).catch(() => null);
          return `Agent ${owner.tabId} in ${environment?.name ?? owner.environmentId}`;
        }
        return defaultOwnerLabel(owner);
      },
      log: ({ event, jobId, fireId }, error) =>
        scheduledLog.warn(event, {
          jobId,
          fireId,
          ...(error === undefined ? {} : { error: formatLogError(error) }),
        }),
    });
  }

  private reserveOwnedPreviewPorts(): void {
    const ports: number[] = [];
    const agentToolsPort = (
      this.agentTools as { listeningPort?: () => number | null }
    ).listeningPort?.();
    if (agentToolsPort) ports.push(agentToolsPort);
    const controlUrl = this.controlMcp.getInfo()?.url;
    if (controlUrl) {
      const port = Number(new URL(controlUrl).port);
      if (port > 0) ports.push(port);
    }
    this.context.previews?.reservePorts("backend", ports);
  }

  /**
   * Safe identity for the gateway's authenticated hello handshake: the
   * installation identity, this process's resource generation, the version,
   * the canonical machine profile and the contract domain ranges the command
   * registry accepts (plan item 1004). No paths or credentials.
   */
  async backendHelloIdentity(): Promise<{
    installationId: string;
    generation: string;
    appVersion: string;
    buildCommit: string | null;
    profile: BackendProfile;
    nodeMode: NodeMode;
    domains: Record<string, { min: number; max: number }>;
  }> {
    const storage = this.context.storage;
    const [identity, profile] = await Promise.all([
      storage.previewServices.getPreviewBackendIdentity(),
      storage.previewServices.getBackendProfile(),
    ]);
    return {
      installationId: identity.instanceId,
      generation: storage.getResourceGeneration(),
      appVersion: APP_VERSION,
      buildCommit: BUILD_COMMIT,
      profile,
      nodeMode: this.nodes.mode(),
      domains: this.commands.helloDomains(),
    };
  }

  /** Portable workers only. A managed login comes from a command node's
   * transfer, never from a device sign-in on the worker. */
  private applyWorkerGitHub(
    token: string | null,
    containers: boolean,
    options?: { owner?: string; onlyIf?: (owner: string | undefined) => boolean },
  ) {
    return this.runtime.prMonitor.viewerPermissions.rotateScope("local-gh", () =>
      this.context.storage.setWorkerGitHub(token, containers, options),
    );
  }

  /**
   * The gateway's view of command-node state: attached command nodes'
   * portal origins are allowed, and their requests record the last contact.
   */
  nodeGateway(): GatewayNodeHooks {
    return {
      isPortalOriginAllowed: (origin) => this.nodes.isPortalOriginAllowed(origin),
      noteControllerContact: (id) => this.nodes.noteControllerContact(id),
      ...(portableWorker()
        ? {
            pairShellController: (key) => this.nodes.pairShellController(key),
            applyWorkerGitHub: (token, containers, controllerId) =>
              this.applyWorkerGitHub(
                token,
                containers,
                workerGitHubApplyOptions(token, controllerId),
              ),
            workerGitHubPresent: async () =>
              (await this.context.storage.workerGitHubState()).present,
          }
        : {}),
      controllerAttached: (id) =>
        this.nodes.listControllers().some((entry) => entry.controllerId === id),
      authenticateGrant: (token) => this.nodePortal.grants.authenticate(token)?.expiresAt ?? null,
      onGrantRevoked: (token, listener) => this.nodePortal.grants.onRevoke(token, listener),
      mediaServer: () => this.transcriptArtifacts.runtime().contentServer,
      mediaRelay: (key) => this.nodePortal.mediaRelays.resolve(key),
      relayTarget: (nodeId) => this.nodePortal.relayTarget(nodeId),
      serveTransfer: (request, response, url) =>
        this.nodeCoordination.transfers.serve(request, response, url),
      relayWorkspaceOpen: (workspaceId, nodeId) =>
        this.nodePortal.workspaceOpenFor(workspaceId, nodeId),
    };
  }

  /** Set once the gateway has bound: the origins clients use for this node, read on each attach. */
  setPortalOriginsSource(source: () => string[]): void {
    this.portalOriginsSource = source;
    // Links that attached before the gateway bound sent no (or old) origins.
    this.nodes.portalOriginsChanged();
  }

  /**
   * Set once the gateway has bound: its durable token and the origins that
   * serve this backend, read on a command handover and for the link proofs.
   */
  setSelfAccessSource(source: () => Promise<{ token: string | null; origins: string[] }>): void {
    this.selfAccessSource = source;
    this.nodes.linkProofAvailable();
  }

  /** Cached database diagnostics for gateway transport adapters. */
  databaseStats() {
    return this.diagnostics.databaseStats();
  }

  /** Supplies the gateway metrics included in diagnostics exports. */
  attachGatewayMetrics(source: () => unknown): void {
    this.diagnostics.attachGatewayMetrics(source);
  }

  /** Backend-owned preview services, for gateway transport adapters. */
  get previews(): PreviewRuntime | undefined {
    return this.context.previews;
  }

  /**
   * The application's real page origins, known only once the gateway has
   * bound: they become the artifact content server's `frame-ancestors`, and
   * the content origin is re-chosen so it never shares a site with them.
   */
  setTranscriptArtifactApplicationOrigins(input: {
    application: string[];
    development?: string[];
  }): void {
    const status = this.transcriptArtifactRuntime?.setApplicationOrigins(input);
    if (status && !status.available)
      log.warn("artifacts.live-unavailable", { reason: status.reason });
  }

  getControlMcpInfo(): ControlMcpInfo | null {
    return this.controlMcp.getInfo();
  }

  getControlMcpEndpointState(): ControlMcpEndpointState | null {
    return this.controlMcp.getEndpointState?.() ?? null;
  }

  /** The Control MCP started, stopped, or failed to bind (it retries a taken fixed port). */
  onControlMcpStateChange(listener: () => void): () => void {
    return this.controlMcp.onStateChange?.(listener) ?? (() => undefined);
  }

  getControlMcpSettings(): ControlMcpSettings {
    return this.controlMcp.getSettings();
  }

  /**
   * Runs a registered command. `invocation` is the invoke envelope's contract
   * fields (plan item 1003) when a transport received them.
   */
  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
    invocation?: CommandInvocation,
  ): Promise<T> {
    if (this.shuttingDown) throw new Error("Backend is shutting down");
    const handler = this.commands.get(command);
    // Coded (plan item 1005), with the legacy text, so older clients still match it.
    if (!handler) throw unknownCommand(command, invocation?.domain);
    return (await handler(args, this.context, invocation)) as T;
  }

  /**
   * Installs the tool of each provider enabled here that has none, now and
   * whenever the settings change. Called once the backend is ready, so nothing
   * waits for it. Off where {@link automaticToolInstallAllowed} says so, and
   * while the backend runs on a tool directory that somebody supplied.
   */
  startAutomaticToolInstalls(env: Readonly<NodeJS.ProcessEnv> = process.env): void {
    if (this.shuttingDown || this.automaticToolInstaller) return;
    if (!automaticToolInstallAllowed(env)) return;
    const installer = new AutomaticToolInstaller({
      storage: this.context.storage,
      maintenance: this.hostMaintenance,
      hasTool: (name) => resolveManagedBinary(this.context, name) !== undefined,
      usesOwnSet: () =>
        isOwnToolchainBinDir(this.context.storage.getDataDir(), this.context.toolchainBinDir),
      install: (options) => repairHostToolchain(this.context, options),
    });
    this.automaticToolInstaller = installer;
    this.context.pendingToolInstallRetry = () => installer.pendingRetry();
    installer.start();
  }

  /**
   * This machine's diagnostics for its own coordinator. No other machine is
   * involved, so there is no link to prove; the gateway's token is removed
   * from the answer as it is for a linked command node.
   */
  private async readOwnDiagnostics<T>(
    args: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const { token } = await this.selfAccessSource();
    return this.invoke("get_node_diagnostics", args, {
      ...(signal ? { signal } : {}),
      ownDiagnostics: {
        redactGateway: (text) => (token ? text.replaceAll(token, "[redacted]") : text),
      },
    });
  }

  private startLogPolicy(): void {
    // `init` may run again; a second service would leave the first one's
    // expiry timer and config listener running with nothing to stop them.
    if (this.stopLogPolicyListener) return;
    const policy = startLogPolicyService(this.context.storage, {
      logging: this.applicationLogging,
      listRunningBridges: (onTarget) => listRunningBridgeTargets(this.context, onTarget),
    });
    this.runtime.logPolicy = policy.service;
    this.stopLogPolicyListener = policy.stop;
  }

  /**
   * The Auto-pipeline service the push layer reads through. Its `sources`
   * and `state` read storage and the process-local outcomes (shared by
   * storage), so this instance never drafts and needs no ports.
   */
  private autoPipelineReads(): AutoPipelineService | null {
    if (!this.context) return null;
    this.autoPipelineReadService ??= new AutoPipelineService(this.context, () => {
      throw new Error("The push layer's Auto-pipeline reads never draft");
    });
    return this.autoPipelineReadService;
  }

  /**
   * This backend was asked to stop, for an update, a restart or a quit. Called
   * before anything goes down: the next start then tells the turns it cut off
   * as interrupted. Never for a parent that died, which is a crash.
   */
  recordPlannedStop(): void {
    this.plannedStops.record();
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    // Observers read sessions on timers of their own; stop them first.
    stopStepNow("push", () => {
      this.stopAutoPipelineWakes?.();
      this.stopAutoPipelineWakes = null;
      this.push.dispose();
    });
    stopStepNow("agent-test-dispatch-hold", () => this.uninstallDispatchHold?.());
    // Each synchronous stop is guarded: one that throws is logged and the rest
    // still run, since an exception here would skip the drain and every close.
    stopStepNow("log-policy", () => {
      this.stopLogPolicyListener?.();
      this.runtime.logPolicy?.stop();
    });
    stopStepNow("automatic-tool-install", () => this.automaticToolInstaller?.stop());
    // Bounded and never rejects: a running host check removes its probe
    // network (or shutdown removes it) before the process exits.
    const reachabilitySettled = beginShutdownStep(async () => {
      await this.containerHostReachability?.dispose();
    });
    // Stop new annotation reconciliation; pending requests stay as persisted
    // (never marked failed) and resume on the next start.
    stopStepNow("web-annotation-reconciler", () => this.webAnnotations.stopReconciler());
    // Start no new merge or Resolve launch; the durable flag resumes it next start.
    stopStepNow("pr-auto-merge", () => this.prAutoMerge.dispose());
    // A running check stays on its record and goes on after the next start.
    stopStepNow("merge-decisions", () => this.mergeDecisions.stop());
    const shellsStopped = beginShutdownStep(async () => {
      await this.context.remoteAccess?.dispose();
    });
    // Questions not handed over yet stay recorded and resume on the next start.
    stopStepNow("home-status", () => this.context.homeStatus?.stop());
    stopStepNow("kept-test-output", () => this.context.keptTestOutput?.stop());
    stopStepNow("remote-coordinator-events", () => this.stopRemoteCoordinatorEvents());
    stopStepNow("node-coordination", () => this.nodeCoordination.dispose());
    stopStepNow("capabilities", () => this.context.capabilities?.dispose());
    stopStepNow("usage-sync", () => {
      if (this.usageSyncTimer) clearInterval(this.usageSyncTimer);
      this.usageSyncTimer = null;
      this.usageSync.dispose();
    });
    stopStepNow("node-portal", () => this.nodePortal.stop());
    const fleetStopped = beginShutdownStep(async () => {
      await this.context.fleetUpdate?.stop();
      await stopReconciler(this.context.storage);
    });
    // What arrived so far is recorded before the links go.
    const transfersStopped = beginShutdownStep(() => this.nodeCoordination.transfers.dispose());
    const nodesStopped = beginShutdownStep(async () => {
      await transfersStopped.catch(() => undefined);
      await this.nodes.stop();
    }).catch(() => undefined);
    stopStepNow("activity-lease-sweep", () => {
      if (this.activityLeaseSweep) clearInterval(this.activityLeaseSweep);
      this.activityLeaseSweep = null;
    });
    stopStepNow("host-suspend-detector", () => {
      const detector = this.hostSuspendDetector;
      this.hostSuspendDetector = null;
      detector?.stop();
    });
    // Also the shutdown write of load history; storage closes much later.
    stopStepNow("machine-load", () => this.machineLoad.stop());
    stopStepNow("account-auto-switch", () => this.accountAutoSwitch?.stop());
    stopStepNow("claude-login-keeper", () => {
      const keeper = this.claudeLoginKeeper;
      this.claudeLoginKeeper = null;
      keeper?.stop();
    });
    stopStepNow("container-login-watcher", () => {
      const watcher = this.containerLoginFileWatcher;
      this.containerLoginFileWatcher = null;
      watcher?.stop();
    });
    this.codexLoginRefresher = null;
    // Observers; stopping them never touches containers. Only this backend's
    // followers stop: another backend in the process keeps its own.
    stopStepNow("container-lifecycle-listener", () => {
      const remove = this.removeContainerLifecycleListener;
      this.removeContainerLifecycleListener = null;
      remove?.();
    });
    stopStepNow("container-oom", () => this.runtime.containerOom.stop());
    stopStepNow("pending-user-requests", () => this.pendingUserRequests.stop());
    stopStepNow("rich-interactions", () => this.richInteractions.stop());
    stopStepNow("container-logs", () => this.runtime.containerLogs.shutdown());
    stopStepNow("activity-jobs", () => {
      const jobs = this.activityJobs;
      this.activityJobs = null;
      jobs?.stop();
    });
    // Fires in flight finish; one cut short is re-claimed after a restart
    // under the same request key, so it never acts twice.
    const scheduledJobsStopped = beginShutdownStep(() => this.scheduledJobs.stop()).catch(
      () => undefined,
    );
    // Aborts a self-improvement run's model calls; its saved progress is kept.
    const selfImprovementStopped = beginShutdownStep(() => this.selfImprovement.stop()).catch(
      () => undefined,
    );
    stopStepNow("coordinator-status-wakes", () => this.coordinators.stopStatusWakes());
    stopStepNow("usage-limit-notices", () => this.usageLimitNotices.stop());
    stopStepNow("standing-wakes", () => this.standingWakes.stop());
    stopStepNow("stored-failure-correction", () => this.storedFailureCorrection.stop());
    stopStepNow("graph-run-attention", () => this.graphRunAttention.stop());
    stopStepNow("build-pipeline-activity", () => this.buildPipelineActivity.stop());
    stopStepNow("agent-human-prompts", () => this.agentHumanPrompts.stop());
    // Non-recursive project-template watches: closing them never blocks.
    stopStepNow("graph-templates", () => this.graphTemplates.shutdown());
    // A user's `!` commands end with the backend; their processes must not outlive it.
    // A throw is unconfirmed termination, which fails the drain below.
    const userCommandsStopped = beginShutdownStep(() => this.userCommands.shutdown()).then(
      () => ({ stopped: true as const }),
      () => ({ stopped: false as const }),
    );
    stopStepNow("environment-cleanup-schedule", () =>
      cancelScheduledEnvironmentCleanup(this.context.storage.getDataDir()),
    );
    stopStepNow("diagnostics-health", () => this.diagnostics.health.stop());
    const attempt = (async () => {
      let drained = false;
      let closeFailure: ShutdownStepFailure | null = null;
      let checkpointFailure: ShutdownStepFailure | null = null;
      const checkpoints = pauseBackgroundCheckpoints(this.context.storage.getDataDir());
      try {
        const lifecycleDeadline = Date.now() + this.environmentLifecycleDrainTimeoutMs;
        // Close both admission gates before waiting on any in-flight work.
        // Starting the pipeline drain immediately also prevents its scheduler
        // from admitting more backend-owned work during shutdown.
        this.runtime.localServers.closeAdmission();
        const lifecycleDrain = this.environmentLifecycleTasks.beginShutdown(
          this.environmentLifecycleDrainTimeoutMs,
        );
        // The runtime closes the ledger. Wait for any passive checkpoint and
        // retry deferred scrubs while both files' connections are still open.
        checkpointFailure = await Effect.runPromise(
          shutdownStep("storage-checkpoints", checkpoints.waitForWorkers, {
            timeoutMs: Math.min(
              STORAGE_CHECKPOINT_DRAIN_TIMEOUT_MS,
              Math.max(0, lifecycleDeadline - Date.now()),
            ),
          }),
        );
        checkpointFailure ??= await Effect.runPromise(
          shutdownStep("storage-privacy-scrub", checkpoints.flushScrubs),
        );
        stopStepNow("runtime", () => this.runtime.shutdown());
        // Pipeline passes may still be writing snapshots or using a bridge.
        // Drain them before terminating backend-owned local servers — but never
        // let a failed drain skip that teardown, or every backend-owned bridge
        // process outlives the backend as an orphan.
        try {
          await this.nativeAgents.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", { step: "native-agents", error: formatLogError(error) });
        }
        await this.agentVoiceChatReplier?.shutdown().catch((error: unknown) => {
          log.warn("shutdown.step-failed", {
            step: "agent-voice-chat-replies",
            error: formatLogError(error),
          });
        });
        // After the service above stops its verifiers, so none loses a provider mid-call.
        this.goalVerifierProviders.shutdown();
        try {
          await this.suborks.shutdown();
          this.suborkProviders.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", { step: "suborks", error: formatLogError(error) });
        }
        await nodesStopped;
        await shellsStopped;
        await fleetStopped;
        await scheduledJobsStopped;
        await selfImprovementStopped;
        const commandTermination = await userCommandsStopped;
        try {
          await this.buildPipelines.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", {
            step: "build-pipelines",
            error: formatLogError(error),
          });
        }
        try {
          await this.multiReviews.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", { step: "multi-reviews", error: formatLogError(error) });
        }
        this.graphSystemExecutor.shutdown();
        try {
          await this.graphRuns.shutdown();
          this.graphAgents.dispose();
          this.graphMock.dispose();
        } catch (error) {
          log.warn("shutdown.step-failed", { step: "graph-runs", error: formatLogError(error) });
        }
        try {
          await this.graphDescribe.shutdown();
          this.graphDescribeProviders.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", {
            step: "graph-describe",
            error: formatLogError(error),
          });
        }
        try {
          await this.featurePlanning.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", {
            step: "feature-planning",
            error: formatLogError(error),
          });
        }
        try {
          await this.promptQueues.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", {
            step: "tmux-prompt-queues",
            error: formatLogError(error),
          });
        }
        try {
          await this.agentMail.shutdown();
        } catch (error) {
          log.warn("shutdown.step-failed", { step: "agent-mail", error: formatLogError(error) });
        }
        this.workflowAdmission.close();
        await lifecycleDrain;
        await this.runtime.terminals.history.flush(true);
        await this.runtime.localServers.shutdown({
          operationDrainTimeoutMs: Math.max(0, lifecycleDeadline - Date.now()),
        });
        if (!commandTermination.stopped)
          throw new Error("User command termination could not be confirmed. Retry shutdown.");
        drained = true;
      } finally {
        try {
          closeFailure = await Effect.runPromise(
            this.releaseShutdownResources(drained && !checkpointFailure, reachabilitySettled),
          );
        } finally {
          checkpoints.resume();
        }
      }
      // Reached only after a drain that succeeded: a failed drain keeps its own
      // error. The first failed close fails this attempt so a later
      // `shutdown()` retries it.
      const failure = checkpointFailure ?? closeFailure;
      if (failure) throw failure.error;
    })();
    this.shutdownPromise = attempt;
    try {
      await attempt;
    } catch (error) {
      if (this.shutdownPromise === attempt) this.shutdownPromise = null;
      throw error;
    }
  }

  /**
   * The last phase of `shutdown()`, run after the drain whether or not it
   * succeeded. Resolves with the first failure of a step whose failure fails
   * shutdown, or `null`.
   *
   * Every step runs even when an earlier one fails: each is a `shutdownStep`,
   * which turns a throw, rejection or timeout into a logged value, so the
   * program cannot stop part-way and `storage.close()` (the WAL checkpoint and
   * clean-exit marker) is always reached. This is a sequential program rather
   * than finalizers on a `Scope`: the order below is fixed, deliberately not
   * last-in-first-out, and branches on pending lifecycle tasks in the middle,
   * so a `Scope` would only add finalizers registered in reverse for the same
   * guarantee.
   */
  private releaseShutdownResources(
    drained: boolean,
    reachabilitySettled: Promise<void>,
  ): Effect.Effect<ShutdownStepFailure | null> {
    return Effect.gen({ self: this }, function* () {
      let failure: ShutdownStepFailure | null = null;
      // Steps whose failure fails this shutdown attempt, as it did before
      // they were guarded; the others were already best-effort.
      const required = (result: ShutdownStepFailure | null) => {
        failure ??= result;
      };
      // Even failed shutdown must retain ownership until every mirror writer
      // settles. Closes admission only; the bounded drain is not awaited here.
      stopStepNow("environment-lifecycle", () => {
        void this.environmentLifecycleTasks.beginShutdown(this.environmentLifecycleDrainTimeoutMs);
      });
      required(
        yield* shutdownStep("git-mirror-refreshes", () =>
          stopProjectGitMirrorRefreshes(this.context.storage.getDataDir()),
        ),
      );
      yield* shutdownStep("github-delivery", () => this.githubDelivery?.stop());
      yield* shutdownStep("registry-writer-lease", () =>
        this.context.registryWriterLease?.release(),
      );
      required(yield* shutdownStep("previews", () => this.context.previews?.dispose()));
      required(yield* shutdownStep("mcp-management", () => this.context.mcpManagement?.dispose()));
      required(yield* shutdownStep("control-mcp", () => this.controlMcp.stop()));
      required(yield* shutdownStep("agent-tools", () => this.agentTools.stop()));
      stopStepNow("credentials", () => this.credentials?.stop());
      yield* shutdownStep("host-reachability", () => reachabilitySettled);
      yield* shutdownStep("web-annotations", () => this.webAnnotations.close(), {
        timeoutMs: this.webAnnotationsCloseTimeoutMs,
        omitMessage: true,
      });
      yield* shutdownStep("transcript-artifact-runtime", () =>
        this.transcriptArtifactRuntime?.close(),
      );
      yield* shutdownStep("transcript-artifacts", () => this.transcriptArtifacts.close());
      const closeLifecycleStorage = Effect.gen({ self: this }, function* () {
        let storageFailure: ShutdownStepFailure | null = null;
        const step = (result: ShutdownStepFailure | null) => {
          storageFailure ??= result;
        };
        step(yield* shutdownStep("design", () => this.context.design?.close()));
        // Last: closing checkpoints the WAL into the database file.
        step(yield* shutdownStep("workflow-results", () => this.workflowResults.closeStorage()));
        step(yield* shutdownStep("host-maintenance", () => this.hostMaintenance.close()));
        step(
          yield* shutdownStep("compatibility-path-usage", () =>
            compatibilityPathUsage.detach(this.compatibilityPathSink),
          ),
        );
        step(yield* shutdownStep("environment-cleanup-storage", closeEnvironmentCleanupStorage));
        // The last shutdown step: a failed drain leaves no clean-exit marker.
        step(yield* shutdownStep("diagnostics", () => this.diagnostics.close({ clean: drained })));
        step(yield* shutdownStep("storage", () => this.context.storage.close()));
        return storageFailure;
      });
      if (this.environmentLifecycleTasks.pendingCount() > 0) {
        // The quit deadline bounds waiting, not already-admitted deletion.
        // Keep its design coordination and stores usable until it finishes;
        // closing them now would strand the durable deletion tombstone.
        // Each close logs its own failure; only the wait itself can reject.
        void this.environmentLifecycleTasks
          .whenDrained()
          .then(() => Effect.runPromise(closeLifecycleStorage))
          .catch((error: unknown) => {
            log.warn("shutdown.step-failed", {
              step: "lifecycle-storage",
              error: formatLogError(error),
            });
          });
      } else {
        required(yield* closeLifecycleStorage);
      }
      return failure;
    });
  }
}

/** Exact `http(s)` origins only (wildcard allow rules are not portal origins), deduplicated. */
function normalizePortalOrigins(values: string[]): string[] {
  const origins = new Set<string>();
  for (const value of values) {
    try {
      const url = new URL(value);
      if ((url.protocol === "https:" || url.protocol === "http:") && !url.hostname.includes("*")) {
        origins.add(url.origin);
      }
    } catch {
      // Not an origin.
    }
  }
  return [...origins].slice(0, 16);
}
