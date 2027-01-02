import type { GitHubDeliveryRepository } from "./github-delivery.js";
export * from "./shared.js";
export type { AgentAccountsStorage } from "./agent-accounts.js";
export type { CoordinatorsStorage } from "./coordinators.js";
export type { BugReportRecord, BugReportsStorage } from "./bug-reports.js";
export type { GraphTemplatesStorage } from "./graph-templates.js";
export type { GraphRunsStorage } from "./graph-runs.js";
export type { GraphEffectsStorage } from "./graph-effects.js";
export type { GraphDescribeStorage } from "./graph-describe.js";
export type { SuborksStorage } from "./suborks.js";
export type { MergeChecksStorage } from "./merge-checks.js";
export type { ClientStateStorage } from "./client-state.js";
export type { SetupApprovalsStorage } from "./setup-approvals.js";
export type { CapabilitiesStorage } from "./capabilities.js";
export type { EnvironmentIsolationStorage } from "./environment-isolation.js";
export type { MachineLoadHistoryStorage } from "./machine-load-history.js";
export type { PlannedStopsStorage } from "./planned-stops.js";
export type { WorkHistoryStorage } from "./work-history.js";
export type {
  HomeStatusRound,
  HomeStatusRoundsStorage,
  HomeStatusTarget,
  HomeStatusTargetState,
} from "./home-status-rounds.js";
export type { WatchedPullRequestsStorage } from "./watched-pull-requests.js";
export type { PromptQueueEditsStorage } from "./prompt-queue-edits.js";
export type { KanbanStorage } from "./kanban.js";
export type { TicketSyncStorage } from "./kanban-sync-repository.js";
export type { LinearStorage } from "./linear.js";
export type { NodesStorage } from "./nodes.js";
export type { CoordinatorNoticesStorage } from "./coordinator-notices.js";
export type { PreviewServicesStorage } from "./preview-services.js";
export type { PublicOperationsStorage } from "./public-operations.js";

import type { DatabaseUpgradeListener } from "@orkestrator/protocol/backend-startup";
import type { NativeAgentGoal } from "@orkestrator/protocol/native-agent-goal";
import type { PlanDecision } from "@orkestrator/protocol/worker-plans";
import type { NativeSessionInvalidationCause } from "@orkestrator/protocol/native-agent-observation";
import type {
  CoordinatorWakeAttentionEvent,
  EnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import type { FailureReason } from "@orkestrator/protocol/failure-reasons";
import type { EventLedger } from "../automation-events/index.js";
import type { ScheduledJobStore } from "../scheduled-jobs/index.js";
import type { PermissionRuleStore } from "../permission-rules/index.js";
import type { RichInteractionStore } from "../rich-interactions/index.js";
import type { CredentialRecordStore } from "../credentials/index.js";
import {
  reconcileRetiredLoopedReviewSessions,
  type RETIRED_REVIEW_ENVIRONMENT_GONE,
  type RetirementProvider,
  type RetirementSchedule,
  type RetiredLoopedReviewSession,
} from "./retired-features.js";
import { MailDraftFocus } from "../mail-draft-focus.js";
import { StorageContext } from "./context.js";
import { StorageRepositories } from "./repositories.js";
import type { AgentAccountsStorage } from "./agent-accounts.js";
import type { AgentHandoffsStorage } from "./drafts.js";
import type { PromptQueueReservation, PromptQueueRetryExpectation } from "./prompts.js";
import type {
  NativeAgentDeliveries,
  NativeAgentDispatchOutcome,
  NativeAgentTurnLimits,
  NativeAgentAdmission,
} from "./native-deliveries.js";
import type { WaitingSteerEvidence } from "./native-waiting-steers.js";
import type { CoordinatorsStorage } from "./coordinators.js";
import type { BugReportsStorage } from "./bug-reports.js";
import type { GraphTemplatesStorage } from "./graph-templates.js";
import type { GraphRunsStorage } from "./graph-runs.js";
import type { GraphEffectsStorage } from "./graph-effects.js";
import type { GraphDescribeStorage } from "./graph-describe.js";
import type { SuborksStorage } from "./suborks.js";
import type { MergeChecksStorage } from "./merge-checks.js";
import type { ClientStateStorage } from "./client-state.js";
import type { SetupApprovalsStorage } from "./setup-approvals.js";
import type { CapabilitiesStorage } from "./capabilities.js";
import type { EnvironmentIsolationStorage } from "./environment-isolation.js";
import type { WorkHistoryStorage } from "./work-history.js";
import type { CompletedWork, ProvenFailures } from "./unread-work.js";
import type { KeptTestResultsStorage } from "./kept-test-results.js";
import type { MachineLoadHistoryStorage } from "./machine-load-history.js";
import type { PlannedStopsStorage } from "./planned-stops.js";
import type { HomeStatusRoundsStorage } from "./home-status-rounds.js";
import type { WatchedPullRequestsStorage } from "./watched-pull-requests.js";
import type { PromptQueueEditsStorage } from "./prompt-queue-edits.js";
import type { KanbanStorage } from "./kanban.js";
import type { RemovedProjectSweepResult } from "./kanban-removed-projects.js";
import type { TicketSyncStorage } from "./kanban-sync-repository.js";
import type { LinearStorage } from "./linear.js";
import type { GitHubCommentsStorage } from "./github-comments.js";
import type { NodesRepository, NodesStorage } from "./nodes.js";
import type { CoordinatorNoticesStorage } from "./coordinator-notices.js";
import type { PreviewServicesStorage } from "./preview-services.js";
import type { PublicOperationsStorage } from "./public-operations.js";
import path from "node:path";
import type {
  BuildPipelineTranscriptFaults,
  BuildPipelineTranscriptFaultStage,
  BuildPipelineTranscriptLimits,
  BuildPipelineTranscriptMigrationReport,
  BuildPipelineTranscriptStats,
  TranscriptCommitInput,
  TranscriptCommitResult,
  TranscriptRead,
  TranscriptReadWindow,
} from "../build-pipeline/index.js";
import type {
  AgentActivityCompletionOutcome,
  EnvironmentUnreadReason,
  IncompleteTurnNotice,
  NativeAgentJobCompletionAction,
  NativeAgentSessionBackendTitle,
  PersistedNativeAgentSignInResend,
} from "../models.js";
import type {
  NativeAgentDisplayTail,
  NativeAgentDisplayTailDeletion,
} from "../native-agent/index.js";
import type { AgentMailboxDirectory } from "./agent-mail-directory.js";
import type { PendingAgentMailInject } from "./agent-mail-injects.js";
import type { AgentMailOutboxItem, AgentMailSender } from "./agent-mail-store.js";
import type { AgentMailRepository } from "./agent-mail.js";
import type { ConfigRepository } from "./config.js";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentModelCatalogSource, HostModelCatalogChecks } from "./shared-model-catalogs.js";
import type { PrResolveIdentity, ProjectsRepository } from "./projects.js";
import type {
  AgentActivitySource,
  AgentActivityState,
  AgentInteractionResolutionJournal,
  AgentModel,
  AgentModelCatalogCache,
  AppConfig,
  BuildPipelineAgent,
  ClaudeModelCatalogEntry,
  CodexModelCatalogEntry,
  ConditionalResourceSnapshot,
  Environment,
  EnvironmentStatus,
  JsonRecord,
  OpenCodeModelCatalogEntry,
  OpenCodeModelCatalogSnapshot,
  PaneLayoutMergeInput,
  PaneLayoutSelectionIntent,
  PersistedAgentHandoff,
  PersistedBuildPipeline,
  PersistedComposeDraft,
  PersistedFileDraft,
  PersistedMultiReviewWorkflow,
  PersistedNativeAgentPendingDispatch,
  PersistedNativeAgentPendingSteer,
  PersistedNativeAgentSession,
  PersistedPaneLayout,
  PersistedPromptQueue,
  Project,
  RepositoryConfig,
  ResourceChangeListener,
  ResourceManifestKind,
  ResourceRevisionManifest,
  ResourceRevisionMap,
  ResourceSnapshotRevision,
  ScopedResourceRevisionManifest,
  Session,
  SessionType,
  StoredDesktopConnections,
} from "./shared.js";
import type { RecordUsageTurnsInput } from "../usage-history-store.js";
import type {
  AgentMailConversation,
  AgentMailConversationList,
  AgentMailInboxSnapshot,
  AgentMailMailboxBatchSnapshot,
  AgentMailMailboxSnapshot,
  AgentMailMessage,
  AgentMailMessageSummary,
  AgentMailNotice,
  AgentMailSendInput,
  AgentMailStateReport,
  AgentMailSummarySnapshot,
  MailboxDescriptor,
} from "@orkestrator/protocol/agent-mail";
import type {
  PipelineSession,
  PipelineTranscriptReference,
} from "@orkestrator/protocol/build-pipeline";
import type { BuildPipelinesRepository } from "./build-pipelines.js";
import type {
  NativeAgentControlUpdate,
  NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import type { UsageHistoryQuery, UsageHistoryReport } from "@orkestrator/protocol/usage-history";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";

/**
 * The backend's storage: one facade over per-store repositories that share
 * one {@link StorageContext} (`docs/architecture/storage.md`).
 *
 * Callers reach a store through a public method that forwards to the
 * repository owning it, or through an area field (`storage.kanban`) typed as
 * a `Pick` of that repository's entry points. Those are the only ways in:
 * code outside the storage files never names a repository, and
 * `writer-guards.test.ts` follows every store write back to one of
 * them.
 */
export class StorageService {
  private readonly context: StorageContext;
  private readonly repos: StorageRepositories;
  readonly kanban: KanbanStorage;
  /** Kanban sync across machines (docs/architecture/tickets.md, "Sync across machines"). */
  readonly ticketSync: TicketSyncStorage;
  /** Linear board links and disconnects (docs/architecture/tickets.md, "Linear"). */
  readonly linear: LinearStorage;
  /** Completion comments owed to GitHub issues (docs/architecture/tickets.md, "Completion comments on GitHub issues"). */
  readonly githubComments: GitHubCommentsStorage;
  readonly coordinators: CoordinatorsStorage;
  readonly githubDelivery: Pick<GitHubDeliveryRepository, "read" | "serialize">;
  readonly publicOperations: PublicOperationsStorage;
  readonly diffReviews: StorageRepositories["diffReviews"];
  readonly nodes: NodesStorage;
  readonly coordinatorNotices: CoordinatorNoticesStorage;
  readonly previewServices: PreviewServicesStorage;
  readonly agentAccounts: AgentAccountsStorage;
  readonly agentHandoffs: AgentHandoffsStorage;
  readonly bugReports: BugReportsStorage;
  readonly graphTemplates: GraphTemplatesStorage;
  readonly graphRuns: GraphRunsStorage;
  readonly graphEffects: GraphEffectsStorage;
  readonly graphDescribe: GraphDescribeStorage;
  readonly suborks: SuborksStorage;
  readonly mergeChecks: MergeChecksStorage;
  readonly clientState: ClientStateStorage;
  readonly setupApprovals: SetupApprovalsStorage;
  /** Local environments' port blocks (`environments/isolation.ts`). */
  readonly environmentIsolation: EnvironmentIsolationStorage;
  readonly watchedPullRequests: WatchedPullRequestsStorage;
  /** This machine's load history (`machine-load.ts`, #2287). */
  readonly machineLoadHistory: MachineLoadHistoryStorage;
  readonly plannedStops: PlannedStopsStorage;
  /** What finished builds and Multi Reviews left behind (`work-history.ts`). */
  readonly workHistory: WorkHistoryStorage;
  /** What their tests gave, with the end of each output (`kept-test-results.ts`). */
  readonly keptTestResults: KeptTestResultsStorage;
  /** Status questions Orkestrator asked and their replies (command node). */
  readonly homeStatusRounds: HomeStatusRoundsStorage;
  /** Agent Capabilities: setups, packages, operations, receipts (`capabilities/`). */
  readonly capabilities: CapabilitiesStorage;
  /** In-place edits of queued prompts (`@orkestrator/protocol/prompt-queue-edit`). */
  readonly promptQueueEdits: PromptQueueEditsStorage;
  /** Live composer focus that holds agent mail and queued prompts (`../mail-draft-focus.ts`); in memory only. */
  readonly mailDraftFocus = new MailDraftFocus();

  constructor(
    dataDir: string,
    options: { snapshots?: boolean; onUpgrade?: DatabaseUpgradeListener } = {},
  ) {
    this.context = new StorageContext(dataDir, options);
    this.repos = new StorageRepositories(this.context);
    this.kanban = this.repos.kanban;
    this.ticketSync = this.repos.ticketSync;
    this.linear = this.repos.linear;
    this.githubComments = this.repos.githubComments;
    this.coordinators = this.repos.coordinators;
    this.githubDelivery = this.repos.githubDelivery;
    this.publicOperations = this.repos.publicOperations;
    this.diffReviews = this.repos.diffReviews;
    this.nodes = this.repos.nodes;
    this.coordinatorNotices = this.repos.coordinatorNotices;
    this.previewServices = this.repos.previewServices;
    this.agentAccounts = this.repos.agentAccounts;
    this.agentHandoffs = this.repos.drafts;
    this.bugReports = this.repos.bugReports;
    this.graphTemplates = this.repos.graphTemplates;
    this.graphRuns = this.repos.graphRuns;
    this.graphEffects = this.repos.graphEffects;
    this.graphDescribe = this.repos.graphDescribe;
    this.suborks = this.repos.suborks;
    this.mergeChecks = this.repos.mergeChecks;
    this.clientState = this.repos.clientState;
    this.setupApprovals = this.repos.setupApprovals;
    this.environmentIsolation = this.repos.environmentIsolation;
    this.watchedPullRequests = this.repos.watchedPullRequests;
    this.machineLoadHistory = this.repos.machineLoadHistory;
    this.plannedStops = this.repos.plannedStops;
    this.workHistory = this.repos.workHistory;
    this.keptTestResults = this.repos.keptTestResults;
    this.homeStatusRounds = this.repos.homeStatusRounds;
    this.capabilities = this.repos.capabilities;
    this.promptQueueEdits = this.repos.promptQueueEdits;
  }

  async init(): Promise<void> {
    await this.context.open();
    this.context.startSnapshots();
    await this.repos.config.restrictConfigFileModes();
    await this.repos.config.migrateConfigSchema();
    await this.repos.nativeAgentSessions.migrateNativeAgentSessionOwners();
    this.repos.nativeAgentSessions.loadNativeAgentDisplayTailOccupancy();
  }

  reconcileRetiredLoopedReviews(
    providerFor: (
      target: RetiredLoopedReviewSession,
    ) => Promise<RetirementProvider | typeof RETIRED_REVIEW_ENVIRONMENT_GONE>,
    schedule?: RetirementSchedule,
  ): Promise<void> {
    return reconcileRetiredLoopedReviewSessions(this.context.database, providerFor, schedule);
  }

  /** Closes the database connection. Later calls reopen it. */
  close(): void {
    this.context.close();
  }

  getDataDir(): string {
    return this.context.dataDir;
  }

  getLogDirectory(): string {
    return path.join(this.context.dataDir, "logs");
  }

  /** Installs the gateway's broadcast sink for committed mutations. */
  setResourceChangeListener(listener: ResourceChangeListener | null): void {
    this.context.changes.setResourceChangeListener(listener);
  }

  /** Subscribe backend services without replacing the gateway's broadcast sink. */
  addResourceChangeListener(listener: ResourceChangeListener): () => void {
    return this.context.changes.addResourceChangeListener(listener);
  }

  /** Observe the attention edges environment writes raise (the "agent stopped" signal). */
  addEnvironmentAttentionListener(
    listener: (event: EnvironmentAttentionEvent) => void,
  ): () => void {
    return this.context.changes.addEnvironmentAttentionListener(listener);
  }

  /** Observe coordinators woken for a worker they waited on (the "coordinator report" signal). */
  addCoordinatorWakeListener(listener: (event: CoordinatorWakeAttentionEvent) => void): () => void {
    return this.context.changes.addCoordinatorWakeListener(listener);
  }

  notifyCoordinatorWake(event: CoordinatorWakeAttentionEvent): void {
    this.context.changes.notifyCoordinatorWake(event);
  }

  /**
   * Publish a provider-authoritative projection after its cache is committed.
   * `cause` names the announcing code path (content-free; #1659).
   */
  announceNativeAgentSessionProjection(
    environmentId: string,
    cause: NativeSessionInvalidationCause,
    scope?: { agent: string; logicalSessionKey: string },
  ): void {
    this.context.changes.announce(
      "native-agent-session",
      environmentId,
      undefined,
      scope,
      false,
      cause,
    );
  }

  /** The PR monitor health relayed in node summaries changed (runtime only). */
  announceEnvironmentPrHealth(environmentId: string, projectId: string): void {
    this.context.changes.announce("environment-pr-health", environmentId, projectId);
  }

  /** Publish a content-free hint after the artifact service commits its store. */
  announceTranscriptArtifact(conversationKey: string): void {
    this.context.changes.announce("transcript-artifact", conversationKey);
  }

  /** A tab's user `!` commands changed; the id is the conversation key. */
  announceUserCommands(environmentId: string, tabId: string): void {
    this.context.changes.announce("user-command", `env-${environmentId}:${tabId}`);
  }

  /** The prompts waiting on the user in an environment changed. */
  announceHumanPrompts(environmentId: string): void {
    this.context.changes.announce("human-prompt", environmentId);
  }

  /** A deletion's cleanup ran out of attempts, or is being tried again. */
  announceUnfinishedDeletions(environmentId: string): void {
    this.context.changes.announce("unfinished-deletion", environmentId);
  }

  /** Whether this backend fires schedules changed (its writer lease was lost). */
  announceSchedulerStatus(): void {
    this.context.changes.announce("scheduled-job", "scheduler");
  }

  scheduledJobStore(): ScheduledJobStore {
    return this.repos.scheduledJobs.store();
  }

  automationEventLedger(): EventLedger {
    return this.repos.scheduledJobs.eventLedger();
  }

  /** Orkestrator's own permission rules (todo 0723 (retired)); per machine. */
  permissionRuleStore(): PermissionRuleStore {
    return this.repos.permissionRules.store();
  }

  /** App-owned rich interaction requests, receipts, drafts and deliverable metadata. */
  richInteractionStore(): RichInteractionStore {
    return this.repos.richInteractions.store();
  }

  /** Agent credential records (metadata only; values live in the credential vault). */
  credentialRecordStore(): CredentialRecordStore {
    return this.repos.credentials.store();
  }

  async getResourceSnapshotRevision(
    resource: ResourceManifestKind,
  ): Promise<ResourceSnapshotRevision> {
    return this.context.changes.getResourceSnapshotRevision(resource);
  }

  getResourceGeneration(): string {
    return this.context.changes.getResourceGeneration();
  }

  async getResourceRevisionManifest(
    knownGeneration?: string,
    knownRevisions: Partial<ResourceRevisionMap> = {},
  ): Promise<ResourceRevisionManifest> {
    return this.context.changes.getResourceRevisionManifest(knownGeneration, knownRevisions);
  }

  async getScopedResourceRevisionManifest(
    knownGeneration: string | undefined,
    cursor: number,
    knownRevisions: Partial<ResourceRevisionMap> = {},
    requestedHighWater?: number,
  ): Promise<ScopedResourceRevisionManifest> {
    return this.context.changes.getScopedResourceRevisionManifest(
      knownGeneration,
      cursor,
      knownRevisions,
      requestedHighWater,
    );
  }

  async readConditionalResourceSnapshot<T>(
    resource: ResourceManifestKind,
    knownGeneration: string,
    knownRevision: ResourceSnapshotRevision,
    load: () => Promise<T> | T,
  ): Promise<ConditionalResourceSnapshot<T>> {
    return this.context.changes.readConditionalResourceSnapshot(
      resource,
      knownGeneration,
      knownRevision,
      load,
    );
  }

  /**
   * Inherited global settings from the command node, consulted by
   * `loadConfig`. Set by the backend once its node runtime exists.
   */
  get inheritedGlobalSettings(): ConfigRepository["inheritedGlobalSettings"] {
    return this.repos.config.inheritedGlobalSettings;
  }

  set inheritedGlobalSettings(value: ConfigRepository["inheritedGlobalSettings"]) {
    this.repos.config.inheritedGlobalSettings = value;
  }

  /** Routes agent mail to other nodes; set once the node runtime exists. */
  get nodeMailRouter(): NodesRepository["nodeMailRouter"] {
    return this.repos.nodes.nodeMailRouter;
  }

  set nodeMailRouter(value: NodesRepository["nodeMailRouter"]) {
    this.repos.nodes.nodeMailRouter = value;
  }

  withProjectCreationLock<T>(
    canonicalProjectPath: string,
    operation: () => Promise<T>,
    options?: { acquireTimeoutMs?: number },
  ): Promise<T> {
    return this.repos.projects.withProjectCreationLock(canonicalProjectPath, operation, options);
  }

  readAgentRegistryMembers(projectId?: string) {
    return this.repos.agentRegistryMembership.readAgentRegistryMembers(projectId);
  }

  // ProjectsRepository

  loadProjects(): Promise<Project[]> {
    return this.repos.projects.loadProjects();
  }

  addProject(
    project: Project,
    validate?: (projects: Project[]) => void | Promise<void>,
  ): Promise<Project> {
    return this.repos.projects.addProject(project, validate);
  }

  removeProject(
    projectId: string,
    options?: { expect?: (project: Project) => boolean },
  ): Promise<void> {
    return this.repos.projects.removeProject(projectId, options);
  }

  getProject(projectId: string): Promise<Project | null> {
    return this.repos.projects.getProject(projectId);
  }

  commitProjectMove(
    projectId: string,
    expectedPath: string,
    to: string,
    owners: ReadonlySet<string>,
  ): Promise<{ notifyError?: unknown }> {
    return this.repos.projects.commitProjectMove(projectId, expectedPath, to, owners);
  }

  updateProject(
    projectId: string,
    updates: Partial<Pick<Project, "name" | "gitUrl" | "localPath" | "folder" | "icon">>,
    settings?: Parameters<typeof this.repos.projects.updateProject>[2],
  ): Promise<Project> {
    return this.repos.projects.updateProject(projectId, updates, settings);
  }

  reorderProjects(projectIds: string[]): Promise<Project[]> {
    return this.repos.projects.reorderProjects(projectIds);
  }

  arrangeProjects(
    projectIds: string[],
    folders: Readonly<Record<string, string | null>> = {},
  ): Promise<Project[]> {
    return this.repos.projects.arrangeProjects(projectIds, folders);
  }

  arrangeProjectsByIntent(
    ...args: Parameters<ProjectsRepository["arrangeProjectsByIntent"]>
  ): Promise<Project[]> {
    return this.repos.projects.arrangeProjectsByIntent(...args);
  }

  loadProjectIdsForCleanup(): Promise<Set<string>> {
    return this.repos.projects.loadProjectIdsForCleanup();
  }

  sweepRemovedProjectContent(): Promise<RemovedProjectSweepResult> {
    return this.repos.projects.sweepRemovedProjectContent();
  }

  loadEnvironmentIdsForCleanup(): Promise<Set<string>> {
    return this.repos.projects.loadEnvironmentIdsForCleanup();
  }

  loadEnvironments(): Promise<Environment[]> {
    return this.repos.projects.loadEnvironments();
  }

  /** Read-only, frozen environments shared per store revision; see `ProjectsRepository`. */
  readEnvironmentsSnapshot(): Promise<Environment[]> {
    return this.repos.projects.readEnvironmentsSnapshot();
  }

  getEnvironmentsByProject(projectId: string): Promise<Environment[]> {
    return this.repos.projects.getEnvironmentsByProject(projectId);
  }

  /** Current row for synchronous checks inside a credential dispatch transaction. */
  readEnvironmentRow(environmentId: string): Environment | null {
    return this.repos.projects.readEnvironmentRow(environmentId);
  }

  getEnvironment(
    environmentId: string,
    options?: { unreadable?: "throw" },
  ): Promise<Environment | null> {
    return this.repos.projects.getEnvironment(environmentId, options);
  }

  fenceEmptyProjectForRemoval(projectId: string, operationId?: string): Promise<void> {
    return this.repos.projects.fenceEmptyProjectForRemoval(projectId, operationId);
  }

  assertProjectUnchanged(projectId: string, expect: (project: Project) => boolean): Promise<void> {
    return this.repos.projects.assertProjectUnchanged(projectId, expect);
  }

  releaseProjectRemovalFence(projectId: string, operationId?: string): Promise<void> {
    return this.repos.projects.releaseProjectRemovalFence(projectId, operationId);
  }

  addEnvironment(environment: Environment): Promise<Environment> {
    return this.repos.projects.addEnvironment(environment);
  }

  getFinalEnvironmentPr(environmentId: string) {
    return this.repos.projects.getFinalEnvironmentPr(environmentId);
  }

  removeEnvironment(environmentId: string): Promise<void> {
    return this.repos.projects.removeEnvironment(environmentId);
  }

  updateEnvironment(
    environmentId: string,
    updates: JsonRecord,
    shouldUpdate?: (environment: Readonly<Environment>) => boolean | Promise<boolean>,
  ): Promise<Environment> {
    return this.repos.projects.updateEnvironment(environmentId, updates, shouldUpdate);
  }

  setTabTeardownIntent(
    environmentId: string,
    intent: NonNullable<Environment["tabTeardownIntents"]>[string],
  ): Promise<Environment> {
    return this.repos.projects.setTabTeardownIntent(environmentId, intent);
  }

  recordTabTeardownSessionId(
    environmentId: string,
    tabId: string,
    expectedCreatedAt: string,
    resumableSessionId: string,
  ): Promise<void> {
    return this.repos.projects.recordTabTeardownSessionId(
      environmentId,
      tabId,
      expectedCreatedAt,
      resumableSessionId,
    );
  }

  clearTabTeardownIntent(
    environmentId: string,
    tabId: string,
    expectedCreatedAt: string,
  ): Promise<Environment> {
    return this.repos.projects.clearTabTeardownIntent(environmentId, tabId, expectedCreatedAt);
  }

  armPrRecheckAfterAgentCompletion(
    environmentId: string,
    claim?: {
      onlyIfUnarmed?: boolean;
      autoMergePrUrl?: string;
      autoMergeEnabledAt?: string;
      requestId?: string;
    },
  ): Promise<{
    environment: Environment;
    armedAt: string | null;
    previousArmedAt?: string;
    previousResolve?: PrResolveIdentity;
  }> {
    return this.repos.projects.armPrRecheckAfterAgentCompletion(environmentId, claim);
  }

  disarmPrRecheckAfterAgentCompletion(
    environmentId: string,
    armedAt: string,
    previousArmedAt?: string,
    previousResolve?: PrResolveIdentity,
  ): Promise<Environment> {
    return this.repos.projects.disarmPrRecheckAfterAgentCompletion(
      environmentId,
      armedAt,
      previousArmedAt,
      previousResolve,
    );
  }

  acknowledgeStartupAgentSession(
    environmentId: string,
    providerSessionId: string | undefined,
    startedAt: string | undefined,
  ): Promise<Environment> {
    return this.repos.projects.acknowledgeStartupAgentSession(
      environmentId,
      providerSessionId,
      startedAt,
    );
  }

  recordEnvironmentActivity(environmentId: string, occurredAt: string): Promise<Environment> {
    return this.repos.projects.recordEnvironmentActivity(environmentId, occurredAt);
  }

  recordEnvironmentInteraction(environmentId: string, occurredAt: string): Promise<void> {
    return this.repos.projects.recordEnvironmentInteraction(environmentId, occurredAt);
  }

  setEnvironmentAgentActivity(
    environmentId: string,
    state: AgentActivityState,
    occurredAt: string,
    source: AgentActivitySource = "frontend",
    observerId?: string,
    stale = false,
    options: {
      completionAttention?: boolean;
      completionOutcome?: AgentActivityCompletionOutcome;
      completedWork?: readonly string[];
      failureReason?: FailureReason;
      hasWaitingNativeTab?: boolean;
    } = {},
  ): Promise<Environment> {
    return this.repos.projects.setEnvironmentAgentActivity(
      environmentId,
      state,
      occurredAt,
      source,
      observerId,
      stale,
      options,
    );
  }

  expireFrontendAgentActivityLeases(referenceTime = Date.now()): Promise<string[]> {
    return this.repos.projects.expireFrontendAgentActivityLeases(referenceTime);
  }

  clearFrontendAgentActivity(): Promise<string[]> {
    return this.repos.projects.clearFrontendAgentActivity();
  }

  recordEnvironmentCompletion(environmentId: string, occurredAt: string): Promise<Environment> {
    return this.repos.projects.recordEnvironmentCompletion(environmentId, occurredAt);
  }

  setEnvironmentWaitingTmuxTabs(
    environmentId: string,
    tabs: readonly { tabId: string; since: string }[],
  ): Promise<Environment | undefined> {
    return this.repos.projects.setEnvironmentWaitingTmuxTabs(environmentId, tabs);
  }

  setEnvironmentPendingUserRequests(
    environmentId: string,
    requests: NonNullable<Environment["pendingUserRequests"]>,
  ): Promise<Environment | undefined> {
    return this.repos.projects.setEnvironmentPendingUserRequests(environmentId, requests);
  }

  recordEnvironmentSessionCompletion(
    environmentId: string,
    occurredAt: string,
    reason: Extract<
      EnvironmentUnreadReason,
      "agent_finished" | "agent_failed" | "agent_waiting"
    > = "agent_finished",
    completionKey?: string,
    sessionKey?: string,
    options?: { stopped?: boolean; completed?: CompletedWork; failureReason?: FailureReason },
  ): Promise<Environment> {
    return this.repos.projects.recordEnvironmentSessionCompletion(
      environmentId,
      occurredAt,
      reason,
      completionKey,
      sessionKey,
      options,
    );
  }

  replaceProvenEnvironmentFailures(
    environmentId: string,
    proven: ProvenFailures,
  ): Promise<boolean> {
    return this.repos.projects.replaceProvenEnvironmentFailures(environmentId, proven);
  }

  isEnvironmentCorrectionDone(name: string): boolean {
    return this.repos.projects.isEnvironmentCorrectionDone(name);
  }

  recordEnvironmentCorrectionDone(name: string): void {
    this.repos.projects.recordEnvironmentCorrectionDone(name);
  }

  recordEnvironmentAgentAttention(
    environmentId: string,
    attentionKeys: readonly string[],
    occurredAt: string,
    reason?: "agent_question" | "setup_approval",
    sessionKey?: string,
    options?: { credentialRequest: true },
  ): Promise<{ environment: Environment; recorded: boolean }> {
    return this.repos.projects.recordEnvironmentAgentAttention(
      environmentId,
      attentionKeys,
      occurredAt,
      reason,
      sessionKey,
      options,
    );
  }

  setEnvironmentUnread(
    environmentId: string,
    unread: boolean,
    expectedLastActivityAt?: string | null,
    sessionKeys?: readonly string[],
  ): Promise<Environment> {
    return this.repos.projects.setEnvironmentUnread(
      environmentId,
      unread,
      expectedLastActivityAt,
      sessionKeys,
    );
  }

  reorderEnvironments(
    projectId: string,
    environmentIds: string[],
    move?: { activeId: string; overId: string; side: "before" | "after" },
  ): Promise<Environment[]> {
    return this.repos.projects.reorderEnvironments(projectId, environmentIds, move);
  }

  setAllEnvironmentStatusesForContainer(
    containerId: string,
    status: EnvironmentStatus,
  ): Promise<void> {
    return this.repos.projects.setAllEnvironmentStatusesForContainer(containerId, status);
  }

  // ConfigRepository

  githubHostLoginCompleted() {
    return this.repos.config.githubHostLoginCompleted();
  }

  githubIntent() {
    return this.repos.config.githubIntent();
  }

  ensureGitHubIntent() {
    return this.repos.config.ensureGitHubIntent();
  }

  wakeGitHubDelivery() {
    this.repos.config.onGitHubIntent?.();
  }

  onGitHubIntent(wake: (() => void) | undefined) {
    this.repos.config.onGitHubIntent = wake;
  }

  loadConfig(): Promise<AppConfig> {
    return this.repos.config.loadConfig();
  }

  announceInheritedSettingsChanged(): void {
    return this.repos.config.announceInheritedSettingsChanged();
  }

  loadOwnConfig(): Promise<AppConfig> {
    return this.repos.config.loadOwnConfig();
  }

  /** Authoritative per-page check for Orkestrator home reads on this machine. */
  orkestratorHomeAccessAllowed(): Promise<boolean> {
    return this.repos.config.orkestratorHomeAccessAllowed();
  }

  saveConfig(config: AppConfig, options: { preserveCredentials?: boolean } = {}): Promise<void> {
    return this.repos.config.saveConfig(config, options);
  }

  getAgentModelCatalogCache(): Promise<AgentModelCatalogCache> {
    return this.repos.config.getAgentModelCatalogCache();
  }

  cacheAgentModelCatalog(
    agent: "claude",
    models: ClaudeModelCatalogEntry[],
    source?: AgentModelCatalogSource,
  ): Promise<AgentModelCatalogCache>;

  cacheAgentModelCatalog(
    agent: "codex",
    models: CodexModelCatalogEntry[],
    source?: AgentModelCatalogSource,
  ): Promise<AgentModelCatalogCache>;

  cacheAgentModelCatalog(
    agent: "cursor" | "grok" | "pi" | "antigravity",
    models: AgentModel[],
    source?: AgentModelCatalogSource,
  ): Promise<AgentModelCatalogCache>;

  cacheAgentModelCatalog(
    agent: "claude" | "codex" | "cursor" | "grok" | "pi" | "antigravity",
    models: ClaudeModelCatalogEntry[] | CodexModelCatalogEntry[] | AgentModel[],
    source?: AgentModelCatalogSource,
  ): Promise<AgentModelCatalogCache> {
    return this.repos.config.cacheAgentModelCatalog(agent, models, source);
  }

  getHostModelCatalogChecks(): Promise<HostModelCatalogChecks> {
    return this.repos.config.getHostModelCatalogChecks();
  }

  confirmHostModelCatalog(agent: AgentPlatform, version: string): Promise<void> {
    return this.repos.config.confirmHostModelCatalog(agent, version);
  }

  forgetHostModelCatalogCheck(agent: AgentPlatform): Promise<void> {
    return this.repos.config.forgetHostModelCatalogCheck(agent);
  }

  announceModelCatalogChanged(agent: AgentPlatform): void {
    this.repos.config.announceModelCatalogChanged(agent);
  }

  listOpenCodeModelCatalogScopes(): Promise<string[]> {
    return this.repos.config.listOpenCodeModelCatalogScopes();
  }

  cacheHostOpenCodeModels(
    models: OpenCodeModelCatalogEntry[],
    target: { hostScope: string; projectId?: string },
  ): Promise<boolean> {
    return this.repos.config.cacheHostOpenCodeModels(models, target);
  }

  getOpenCodeModelCatalog(projectId: string): Promise<OpenCodeModelCatalogSnapshot | null> {
    return this.repos.config.getOpenCodeModelCatalog(projectId);
  }

  cacheOpenCodeModelCatalog(
    projectId: string,
    models: OpenCodeModelCatalogEntry[],
    connectedProviderIds?: readonly string[],
  ): Promise<OpenCodeModelCatalogSnapshot> {
    return this.repos.config.cacheOpenCodeModelCatalog(projectId, models, connectedProviderIds);
  }

  getDesktopConnections(): Promise<StoredDesktopConnections> {
    return this.repos.config.getDesktopConnections();
  }

  saveDesktopConnections(desktopConnections: StoredDesktopConnections): Promise<void> {
    return this.repos.config.saveDesktopConnections(desktopConnections);
  }

  mergeRequestEpoch(projectId: string): Promise<string | undefined> {
    return this.repos.config.mergeRequestEpoch(projectId);
  }

  getRepositoryConfig(projectId: string): Promise<RepositoryConfig> {
    return this.repos.config.getRepositoryConfig(projectId);
  }

  updateRepositoryConfig(projectId: string, repoConfig: RepositoryConfig): Promise<AppConfig> {
    return this.repos.config.updateRepositoryConfig(projectId, repoConfig);
  }

  updateRepositorySettings(projectId: string, repoConfig: RepositoryConfig): Promise<AppConfig> {
    return this.repos.config.updateRepositorySettings(projectId, repoConfig);
  }

  patchRepositoryConfig(projectId: string, updates: Partial<RepositoryConfig>): Promise<AppConfig> {
    return this.repos.config.patchRepositoryConfig(projectId, updates);
  }

  updateGlobalConfig(
    globalConfig: AppConfig["global"],
    options: { preserveCredentials?: boolean; preserveInheritedSettings?: boolean } = {},
  ): Promise<AppConfig> {
    return this.repos.config.updateGlobalConfig(globalConfig, options);
  }

  patchGlobalConfig(
    ...args: Parameters<ConfigRepository["patchGlobalConfig"]>
  ): Promise<AppConfig> {
    return this.repos.config.patchGlobalConfig(...args);
  }

  enableAgentPlatforms(
    ...args: Parameters<ConfigRepository["enableAgentPlatforms"]>
  ): Promise<void> {
    return this.repos.config.enableAgentPlatforms(...args);
  }

  globalSettingSources(): ReturnType<ConfigRepository["globalSettingSources"]> {
    return this.repos.config.globalSettingSources();
  }

  resetGlobalSettings(
    ...args: Parameters<ConfigRepository["resetGlobalSettings"]>
  ): ReturnType<ConfigRepository["resetGlobalSettings"]> {
    return this.repos.config.resetGlobalSettings(...args);
  }

  patchRepositorySettings(
    ...args: Parameters<ConfigRepository["patchRepositorySettings"]>
  ): Promise<AppConfig> {
    return this.repos.config.patchRepositorySettings(...args);
  }

  reconcileLogDetailExpiry(
    ...args: Parameters<ConfigRepository["reconcileLogDetailExpiry"]>
  ): ReturnType<ConfigRepository["reconcileLogDetailExpiry"]> {
    return this.repos.config.reconcileLogDetailExpiry(...args);
  }

  updateWorktreeLocations(
    locations: import("@orkestrator/protocol/disk-usage").WorktreeLocationSettings,
  ): Promise<AppConfig> {
    return this.repos.config.updateWorktreeLocations(locations);
  }

  updateMcpManagementRollout(
    settings: import("@orkestrator/protocol/mcp-management").McpManagementRolloutSettings,
  ): Promise<AppConfig> {
    return this.repos.config.updateMcpManagementRollout(settings);
  }

  updateNotificationSoundSettings(settings: unknown): Promise<AppConfig> {
    return this.repos.config.updateNotificationSoundSettings(settings);
  }

  setContainerResourceLimits(
    limits: import("@orkestrator/protocol/container-resources").ContainerResourceLimits | undefined,
  ): Promise<AppConfig> {
    return this.repos.config.setContainerResourceLimits(limits);
  }

  updateAgentAccountAutoSwitchSettings(
    update: (
      current: AppConfig["global"]["agentAccountAutoSwitch"],
    ) => NonNullable<AppConfig["global"]["agentAccountAutoSwitch"]>,
  ): Promise<AppConfig> {
    return this.repos.config.updateAgentAccountAutoSwitchSettings(update);
  }

  setCoordinatorAccountSwitchGrant(
    platform: import("@orkestrator/protocol/agent-accounts").AgentAccountPlatform,
    enabled: boolean,
  ): Promise<AppConfig> {
    return this.repos.config.setCoordinatorAccountSwitchGrant(platform, enabled);
  }

  setGitHubCliReminderDismissed(dismissed: boolean): Promise<AppConfig> {
    return this.repos.config.setGitHubCliReminderDismissed(dismissed);
  }

  setWorkerGitHub(
    token: string | null,
    containers: boolean,
    options?: { owner?: string; onlyIf?: (owner: string | undefined) => boolean },
  ): Promise<boolean> {
    return this.repos.config.setWorkerGitHub(token, containers, options);
  }

  workerGitHubState(): Promise<{ present: boolean; owner?: string }> {
    return this.repos.config.workerGitHubState();
  }

  setGitHubToken(token: string | null): Promise<AppConfig> {
    return this.repos.config.setGitHubToken(token);
  }

  setCursorApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.repos.config.setCursorApiKey(apiKey);
  }

  setAnthropicApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.repos.config.setAnthropicApiKey(apiKey);
  }

  setOpenCodeZenApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.repos.config.setOpenCodeZenApiKey(apiKey);
  }

  // SessionsRepository

  recordAgentUsageTurns(input: RecordUsageTurnsInput): number {
    return this.repos.sessions.recordAgentUsageTurns(input);
  }

  getAgentUsageHistory(query: UsageHistoryQuery = {}): UsageHistoryReport {
    return this.repos.sessions.getAgentUsageHistory(query);
  }

  createSession(
    environmentId: string,
    containerId: string,
    tabId: string,
    sessionType: SessionType,
  ): Promise<Session> {
    return this.repos.sessions.createSession(environmentId, containerId, tabId, sessionType);
  }

  withAutoPipelinePromotion<T>(environmentId: string, operation: () => Promise<T>) {
    return this.repos.drafts.withAutoPipelinePromotion(environmentId, operation);
  }
  deleteAutoPipelineDraftsByEnvironment(environmentId: string) {
    return this.repos.drafts.deleteAutoPipelineDraftsByEnvironment(environmentId);
  }
  latestAutoPipelineDraft(
    environmentId: string,
    tabId: string,
    options?: { includeReviewed?: boolean; promotedOnly?: boolean },
  ) {
    return this.repos.drafts.latestAutoPipelineDraft(environmentId, tabId, options);
  }
  getAutoPipelineDraft(id: string) {
    return this.repos.drafts.getAutoPipelineDraft(id);
  }
  putAutoPipelineDraft(record: import("../auto-pipeline.js").AutoPipelineDraftRecord) {
    this.repos.drafts.putAutoPipelineDraft(record);
  }

  getPaneLayout(environmentId: string): Promise<PersistedPaneLayout | null> {
    return this.repos.sessions.getPaneLayout(environmentId);
  }

  removeMultiReviewTabs(environmentId: string, workflowId: string): Promise<string[]> {
    return this.repos.sessions.removeMultiReviewTabs(environmentId, workflowId);
  }

  loadPaneLayoutsForReconciliation(): Promise<{
    available: boolean;
    layouts: Record<string, PersistedPaneLayout>;
  }> {
    return this.repos.sessions.loadPaneLayoutsForReconciliation();
  }

  savePaneLayout(
    environmentId: string,
    layout: Pick<PersistedPaneLayout, "version" | "containerId" | "activePaneId" | "root">,
    expectedRevision: number,
  ): Promise<PersistedPaneLayout> {
    return this.repos.sessions.savePaneLayout(environmentId, layout, expectedRevision);
  }

  applyPaneLayoutIntent(
    environmentId: string,
    base: PaneLayoutMergeInput,
    desired: PaneLayoutMergeInput,
    selectionIntent?: PaneLayoutSelectionIntent,
  ): Promise<PersistedPaneLayout> {
    return this.repos.sessions.applyPaneLayoutIntent(environmentId, base, desired, selectionIntent);
  }

  applyPaneLayoutSelection(
    ...args: Parameters<StorageRepositories["sessions"]["applyPaneLayoutSelection"]>
  ): ReturnType<StorageRepositories["sessions"]["applyPaneLayoutSelection"]> {
    return this.repos.sessions.applyPaneLayoutSelection(...args);
  }

  markTabAgentHandoffConsumed(environmentId: string, tabId: string, handoffId: string) {
    return this.repos.sessions.markTabAgentHandoffConsumed(environmentId, tabId, handoffId);
  }

  ensureBuildPipelineTab(input: {
    pipelineId: string;
    taskId: string;
    environmentId: string;
    isLocal: boolean;
    activate?: "setup-handoff";
  }): Promise<PersistedPaneLayout> {
    return this.repos.sessions.ensureBuildPipelineTab(input);
  }

  ensureBuildPipelineNotesTab(input: {
    pipelineId: string;
    environmentId: string;
    completionRevision?: number;
  }): Promise<PersistedPaneLayout | null> {
    return this.repos.sessions.ensureBuildPipelineNotesTab(input);
  }

  ensureSetupTab(environmentId: string): Promise<PersistedPaneLayout> {
    return this.repos.sessions.ensureSetupTab(environmentId);
  }

  ensureNativeAgentJobTab(input: {
    environmentId: string;
    tabId: string;
    agent: BuildPipelineAgent;
    providerSessionId?: string;
    title?: string;
    isReviewTab?: boolean;
    reviewTestCoverage?: ReviewTestCoverageMode;
    activate?: boolean;
    completionAction?: NativeAgentJobCompletionAction;
  }): Promise<PersistedPaneLayout> {
    return this.repos.sessions.ensureNativeAgentJobTab(input);
  }

  ensureTerminalJobTab(input: {
    isReviewTab?: boolean;
    environmentId: string;
    tabId: string;
    type: BuildPipelineAgent | "plain" | "claude-tmux";
    title?: string;
    activate?: boolean | "setup-handoff";
    terminalSessionId?: string | null;
    existingOnly?: boolean;
    requireExistingTab?: boolean;
    initialAgentModel?: string;
    initialReasoningEffort?: string;
    initialFastMode?: boolean;
    preventPlanMode?: boolean;
  }): Promise<PersistedPaneLayout> {
    return this.repos.sessions.ensureTerminalJobTab(input);
  }

  clearBackendTerminalSessionIds(environmentId?: string): Promise<number> {
    return this.repos.sessions.clearBackendTerminalSessionIds(environmentId);
  }

  getStartupNativeReservation(environment: Environment): BuildPipelineAgent | undefined {
    return this.repos.sessions.getStartupNativeReservation(environment);
  }

  ensureStartupNativeAgentTab(input: {
    environmentId: string;
    agent: BuildPipelineAgent;
    providerSessionId?: string;
    launchGeneration?: number;
    reserveEarly?: boolean;
    existingOnly?: boolean;
    upgradeOnly?: boolean;
    /**
     * Bind the tab to `agent` even before a provider session exists.
     *
     * Used when the create dialog already submitted an opening prompt: that
     * dispatch is committed, so the user must not be able to switch providers
     * underneath it. Prompt-less launches leave the tab unassigned and only
     * lock once the first send creates a session.
     */
    lockPlatform?: boolean;
    /**
     * Treat this publish like the first provider-session bind for setup
     * focus handoff. Prompt-less launches never bind a session, but they
     * still need to move off the setup terminal once setup is ready.
     */
    activateOnSetupHandoff?: boolean;
    initialAgentPlatform?: BuildPipelineAgent;
    initialAgentModel?: string;
    initialReasoningEffort?: string;
    initialConversationMode?: "build" | "plan";
    initialFastMode?: boolean;
  }): Promise<PersistedPaneLayout | null> {
    return this.repos.sessions.ensureStartupNativeAgentTab(input);
  }

  // ReviewsRepository

  getMultiReviewWorkflow(workflowId: string): Promise<PersistedMultiReviewWorkflow | null> {
    return this.repos.reviews.getMultiReviewWorkflow(workflowId);
  }

  /** Reviewers of reviews in their reviewers' stage, as agent mail workers. */
  listMultiReviewWorkers(
    environmentId?: string,
  ): ReturnType<StorageRepositories["reviews"]["listMultiReviewWorkers"]> {
    return this.repos.reviews.listMultiReviewWorkers(environmentId);
  }

  listMultiReviewWorkflows(environmentId: string): Promise<PersistedMultiReviewWorkflow[]> {
    return this.repos.reviews.listMultiReviewWorkflows(environmentId);
  }

  listAllMultiReviewWorkflows(): Promise<PersistedMultiReviewWorkflow[]> {
    return this.repos.reviews.listAllMultiReviewWorkflows();
  }

  saveMultiReviewWorkflow(
    workflowId: string,
    environmentId: string,
    version: number,
    snapshot: unknown,
    expectedRevision?: number,
    controllerFence?: { ownerId: string; token: string },
    addressFindingsRepair?: PersistedMultiReviewWorkflow["addressFindingsRepair"],
  ): Promise<PersistedMultiReviewWorkflow> {
    return this.repos.reviews.saveMultiReviewWorkflow(
      workflowId,
      environmentId,
      version,
      snapshot,
      expectedRevision,
      controllerFence,
      addressFindingsRepair,
    );
  }

  createMultiReviewWorkflowIfNoActive(
    workflowId: string,
    environmentId: string,
    version: number,
    snapshot: unknown,
  ): Promise<PersistedMultiReviewWorkflow | null> {
    return this.repos.reviews.createMultiReviewWorkflowIfNoActive(
      workflowId,
      environmentId,
      version,
      snapshot,
    );
  }

  claimMultiReviewController(
    workflowId: string,
    ownerId: string,
    leaseMs: number,
  ): Promise<{ granted: boolean; token: string; expiresAt: string }> {
    return this.repos.reviews.claimMultiReviewController(workflowId, ownerId, leaseMs);
  }

  validateMultiReviewController(
    workflowId: string,
    ownerId: string,
    token: string,
  ): Promise<boolean> {
    return this.repos.reviews.validateMultiReviewController(workflowId, ownerId, token);
  }

  releaseMultiReviewController(workflowId: string, ownerId: string, token: string): Promise<void> {
    return this.repos.reviews.releaseMultiReviewController(workflowId, ownerId, token);
  }

  deleteMultiReviewWorkflow(workflowId: string): Promise<void> {
    return this.repos.reviews.deleteMultiReviewWorkflow(workflowId);
  }

  deleteMultiReviewWorkflowsByEnvironment(environmentId: string): Promise<void> {
    return this.repos.reviews.deleteMultiReviewWorkflowsByEnvironment(environmentId);
  }

  // NativeAgentSessionsRepository

  getAgentInteractionResolutionJournal(): Promise<AgentInteractionResolutionJournal> {
    return this.repos.nativeAgentSessions.getAgentInteractionResolutionJournal();
  }

  updateAgentInteractionResolutionJournal(
    update: (journal: AgentInteractionResolutionJournal) => AgentInteractionResolutionJournal,
  ): Promise<AgentInteractionResolutionJournal> {
    return this.repos.nativeAgentSessions.updateAgentInteractionResolutionJournal(update);
  }

  /** Current row for synchronous checks inside a credential dispatch transaction. */
  peekNativeAgentSession(key: string): PersistedNativeAgentSession | undefined {
    return this.repos.nativeAgentSessions.peekNativeAgentSession(key);
  }

  getNativeAgentSession(key: string): Promise<PersistedNativeAgentSession | null> {
    return this.repos.nativeAgentSessions.getNativeAgentSession(key);
  }

  getNativeAgentSessionAfterMutations(key: string): Promise<PersistedNativeAgentSession | null> {
    return this.repos.nativeAgentSessions.getNativeAgentSessionAfterMutations(key);
  }

  listNativeAgentSessions(): Promise<PersistedNativeAgentSession[]> {
    return this.repos.nativeAgentSessions.listNativeAgentSessions();
  }

  /** Read-only, frozen sessions shared per store revision; see `NativeAgentSessionsRepository`. */
  readNativeAgentSessionsSnapshot(): Promise<PersistedNativeAgentSession[]> {
    return this.repos.nativeAgentSessions.readNativeAgentSessionsSnapshot();
  }

  getOrCreateNativeAgentSession(
    input: Pick<
      PersistedNativeAgentSession,
      "key" | "environmentId" | "agent" | "logicalSessionKey"
    > &
      Partial<
        Pick<
          PersistedNativeAgentSession,
          | "origin"
          | "interactionPolicy"
          | "controls"
          | "owner"
          | "executionPolicy"
          | "policy"
          | "initialPromptPresentation"
          | "modelSubstitutionNotice"
        >
      >,
    createProviderSession: () => Promise<string>,
  ): Promise<PersistedNativeAgentSession> {
    return this.repos.nativeAgentSessions.getOrCreateNativeAgentSession(
      input,
      createProviderSession,
    );
  }

  upgradeBugReportSessionPolicy(
    ...args: Parameters<
      StorageService["repos"]["nativeAgentSessions"]["upgradeBugReportSessionPolicy"]
    >
  ): Promise<PersistedNativeAgentSession> {
    return this.repos.nativeAgentSessions.upgradeBugReportSessionPolicy(...args);
  }

  transitionCoordinatorResearchPolicy(
    expected: PersistedNativeAgentSession,
    policy: NonNullable<PersistedNativeAgentSession["policy"]>,
    owner: NonNullable<PersistedNativeAgentSession["owner"]>,
  ): Promise<void> {
    return this.repos.nativeAgentSessions.transitionCoordinatorResearchPolicy(
      expected,
      policy,
      owner,
    );
  }

  adoptNativeAgentSession(
    input: Pick<
      PersistedNativeAgentSession,
      "key" | "environmentId" | "agent" | "logicalSessionKey" | "providerSessionId"
    > &
      Partial<
        Pick<
          PersistedNativeAgentSession,
          | "origin"
          | "interactionPolicy"
          | "controls"
          | "owner"
          | "executionPolicy"
          | "policy"
          | "initialPromptPresentation"
          | "resumeIdentity"
        >
      > & {
        expectedProviderSessionId?: string;
      },
  ): Promise<PersistedNativeAgentSession> {
    return this.repos.nativeAgentSessions.adoptNativeAgentSession(input);
  }

  updateNativeAgentGoal(
    key: string,
    update: (
      goal: NativeAgentGoal | undefined,
      session: PersistedNativeAgentSession,
    ) => NativeAgentGoal | null | undefined,
  ): Promise<PersistedNativeAgentSession | undefined> {
    return this.repos.nativeAgentSessions.updateNativeAgentGoal(key, update);
  }

  updateNativeAgentPlanDecision(
    key: string,
    planId: string,
    decision: PlanDecision | null,
  ): Promise<void> {
    return this.repos.nativeAgentSessions.updateNativeAgentPlanDecision(key, planId, decision);
  }

  dismissNativeAsyncQuestion(
    key: string,
    providerSessionId: string,
    itemId: string,
    retainIds: readonly string[] = [],
  ): Promise<void> {
    return this.repos.nativeAgentSessions.dismissNativeAsyncQuestion(
      key,
      providerSessionId,
      itemId,
      retainIds,
    );
  }

  updateNativeAgentSessionControls(
    key: string,
    expectedProviderSessionId: string,
    update: NativeAgentControlUpdate,
    applyControls?: () => Promise<void>,
  ): Promise<PersistedNativeAgentSession> {
    return this.repos.nativeAgentSessions.updateNativeAgentSessionControls(
      key,
      expectedProviderSessionId,
      update,
      applyControls,
    );
  }

  initializeNativeAgentSessionInferredComposerIfAbsent(
    key: string,
    expectedProviderSessionId: string,
    selection: { modelId: string; reasoningId?: string },
  ): Promise<PersistedNativeAgentSession> {
    return this.repos.nativeAgentSessions.initializeNativeAgentSessionInferredComposerIfAbsent(
      key,
      expectedProviderSessionId,
      selection,
    );
  }

  recordNativeAgentSessionResumeIdentity(
    key: string,
    providerSessionId: string,
    resumableSessionId: string,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.recordNativeAgentSessionResumeIdentity(
      key,
      providerSessionId,
      resumableSessionId,
    );
  }

  recordNativeAgentSessionBackendTitle(
    key: string,
    title: NativeAgentSessionBackendTitle,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.recordNativeAgentSessionBackendTitle(key, title);
  }

  invalidateNativeAgentSession(key: string, providerSessionId: string): Promise<boolean> {
    return this.repos.nativeAgentSessions.invalidateNativeAgentSession(key, providerSessionId);
  }

  nativeAgentDisplayTailStats() {
    return this.repos.nativeAgentSessions.nativeAgentDisplayTailStats();
  }

  getNativeAgentDisplayTail(key: string): Promise<NativeAgentDisplayTail | null> {
    return this.repos.nativeAgentSessions.getNativeAgentDisplayTail(key);
  }

  putNativeAgentDisplayTail(
    key: string,
    tail: NativeAgentDisplayTail,
    options: { fence?: number } = {},
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.putNativeAgentDisplayTail(key, tail, options);
  }

  captureNativeAgentDisplayTailFence(): number {
    return this.repos.nativeAgentSessions.captureNativeAgentDisplayTailFence();
  }

  onNativeAgentDisplayTailDeleted(
    listener: (event: NativeAgentDisplayTailDeletion) => void,
  ): () => void {
    return this.repos.nativeAgentSessions.onNativeAgentDisplayTailDeleted(listener);
  }

  deleteNativeAgentSessionsByEnvironment(environmentId: string): Promise<void> {
    return this.repos.nativeAgentSessions.deleteNativeAgentSessionsByEnvironment(environmentId);
  }

  // NativeAgentDeliveries

  dispatchNativeAgentPromptOnce(
    key: string,
    requestId: string,
    dispatch: (
      session: PersistedNativeAgentSession,
      sending: (turn?: NativeAgentTurnLimits) => void,
    ) => Promise<NativeAgentDispatchOutcome>,
    pendingDispatch?: PersistedNativeAgentPendingDispatch,
    admit?: (session: PersistedNativeAgentSession) => Promise<NativeAgentAdmission>,
  ): Promise<{
    session: PersistedNativeAgentSession;
    dispatched: boolean;
  }> {
    return this.repos.nativeAgentDeliveries.dispatchNativeAgentPromptOnce(
      key,
      requestId,
      dispatch,
      pendingDispatch,
      admit,
    );
  }

  nativeAgentSendingTurn(key: string): NativeAgentTurnLimits | undefined {
    return this.repos.nativeAgentDeliveries.nativeAgentSendingTurn(key);
  }

  confirmNativeAgentDispatch(key: string, requestId: string): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.confirmNativeAgentDispatch(key, requestId);
  }

  recordNativeAgentSignInResend(key: string, resend: PersistedNativeAgentSignInResend) {
    return this.repos.nativeAgentDeliveries.recordNativeAgentSignInResend(key, resend);
  }

  markNativeAgentSignInResendSignedIn(key: string, requestId: string, signedInAt: string) {
    return this.repos.nativeAgentDeliveries.markNativeAgentSignInResendSignedIn(
      key,
      requestId,
      signedInAt,
    );
  }

  updateNativeAgentUsageLimitStop(
    ...args: Parameters<NativeAgentDeliveries["updateNativeAgentUsageLimitStop"]>
  ) {
    return this.repos.nativeAgentDeliveries.updateNativeAgentUsageLimitStop(...args);
  }

  takeNativeAgentSignInResend(key: string, requestId: string) {
    return this.repos.nativeAgentDeliveries.takeNativeAgentSignInResend(key, requestId);
  }

  clearPendingNativeAgentDispatch(
    key: string,
    requestId: string,
    onlyMailRefused = false,
  ): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.clearPendingNativeAgentDispatch(
      key,
      requestId,
      onlyMailRefused,
    );
  }

  retireNativeAgentDispatch(key: string, requestId: string): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.retireNativeAgentDispatch(key, requestId);
  }

  reservePromptQueueSteer(
    key: string,
    messageId: string,
    expectedRunId: string,
    options: { machineFilter?: readonly string[]; interrupt?: boolean } = {},
  ): Promise<PersistedNativeAgentPendingSteer | null> {
    return this.repos.nativeAgentDeliveries.reservePromptQueueSteer(
      key,
      messageId,
      expectedRunId,
      options,
    );
  }

  reconcileNativeAgentSteer(
    key: string,
    requestId: string,
    readStatus: () => Promise<"dispatched" | "waiting" | "absent" | "unknown">,
  ): Promise<"dispatched" | "absent" | undefined> {
    return this.repos.nativeAgentDeliveries.reconcileNativeAgentSteer(key, requestId, readStatus);
  }

  settleWaitingNativeAgentSteers(
    key: string,
    evidence: readonly WaitingSteerEvidence[],
  ): Promise<{ settled: boolean; remaining: number }> {
    return this.repos.nativeAgentDeliveries.settleWaitingNativeAgentSteers(key, evidence);
  }

  recoverPromptQueueSteer(key: string, requestId: string): Promise<void> {
    return this.repos.nativeAgentDeliveries.recoverPromptQueueSteer(key, requestId);
  }

  dispatchNativeAgentSteerOnce(
    key: string,
    pendingSteer: PersistedNativeAgentPendingSteer,
    dispatch: (session: PersistedNativeAgentSession) => Promise<NativeAgentSessionActionOutcome>,
    options: { stillEligible?: () => boolean; requirePending?: boolean; handOffMiss?: string } = {},
  ): Promise<NativeAgentSessionActionOutcome> {
    return this.repos.nativeAgentDeliveries.dispatchNativeAgentSteerOnce(
      key,
      pendingSteer,
      dispatch,
      options,
    );
  }

  handOffWithdrawnNativeAgentSteer(
    key: string,
    requestId: string,
    replacementRequestId: string,
    readStatus: () => Promise<"dispatched" | "waiting" | "absent" | "unknown">,
  ): ReturnType<NativeAgentDeliveries["handOffWithdrawnNativeAgentSteer"]> {
    return this.repos.nativeAgentDeliveries.handOffWithdrawnNativeAgentSteer(
      key,
      requestId,
      replacementRequestId,
      readStatus,
    );
  }

  finishNativeAgentSteerHandoff(key: string, requestId: string): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.finishNativeAgentSteerHandoff(key, requestId);
  }

  confirmNativeAgentSteer(key: string, requestId: string): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.confirmNativeAgentSteer(key, requestId);
  }

  clearPendingNativeAgentSteer(key: string, requestId: string, discard = false): Promise<boolean> {
    return this.repos.nativeAgentDeliveries.clearPendingNativeAgentSteer(key, requestId, discard);
  }

  // NativeAgentSessionsRepository

  setIncompleteTurnNotice(
    key: string,
    providerSessionId: string,
    notice: IncompleteTurnNotice | null,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.setIncompleteTurnNotice(key, providerSessionId, notice);
  }

  runWithLiveEnvironment<T>(
    environmentId: string,
    label: string,
    operation: (environment: Environment) => Promise<T>,
  ): Promise<T> {
    return this.repos.nativeAgentSessions.runWithLiveEnvironment(environmentId, label, operation);
  }

  readNativeAgentPublicationState(
    key: string,
    queueKey: string,
  ): Promise<{
    session: PersistedNativeAgentSession | null;
    queue: PersistedPromptQueue | null;
  }> {
    return this.repos.nativeAgentSessions.readNativeAgentPublicationState(key, queueKey);
  }

  recordNativeAgentActivityTurn(
    expected: PersistedNativeAgentSession,
    state: "active" | "settled",
  ): Promise<void> {
    return this.repos.nativeAgentSessions.recordNativeAgentActivityTurn(expected, state);
  }

  recordNativeAgentTurnOutcome(
    key: string,
    providerSessionId: string,
    outcome: import("../models.js").PersistedNativeAgentTurnOutcome,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.recordNativeAgentTurnOutcome(
      key,
      providerSessionId,
      outcome,
    );
  }

  recordNativeAgentTurnInterrupt(
    key: string,
    providerSessionId: string,
    requestId: string,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.recordNativeAgentTurnInterrupt(
      key,
      providerSessionId,
      requestId,
    );
  }

  // PromptsRepository

  getPromptQueue(queueKey: string): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.getPromptQueue(queueKey);
  }

  listPromptQueues(environmentId: string): Promise<PersistedPromptQueue[]> {
    return this.repos.prompts.listPromptQueues(environmentId);
  }

  listAllPromptQueues(): Promise<PersistedPromptQueue[]> {
    return this.repos.prompts.listAllPromptQueues();
  }

  withEmptyPromptQueueForMail<T>(
    queueKey: string,
    environmentId: string,
    operation: () => Promise<T>,
  ): Promise<{ empty: false } | { empty: true; value: T }> {
    return this.repos.prompts.withEmptyPromptQueueForMail(queueKey, environmentId, operation);
  }

  savePromptQueue(
    queueKey: string,
    environmentId: string,
    messages: unknown[],
    expectedRevision?: number,
  ): Promise<PersistedPromptQueue> {
    return this.repos.prompts.savePromptQueue(queueKey, environmentId, messages, expectedRevision);
  }

  enqueuePromptQueueMessage(
    queueKey: string,
    environmentId: string,
    message: unknown,
  ): Promise<PersistedPromptQueue> {
    return this.repos.prompts.enqueuePromptQueueMessage(queueKey, environmentId, message);
  }

  withNativeAgentJobLaunch<T>(environmentId: string, operation: () => Promise<T>): Promise<T> {
    return this.repos.prompts.withNativeAgentJobLaunch(environmentId, operation);
  }

  reserveNativeAgentJobRequest(
    ...args: Parameters<StorageRepositories["prompts"]["reserveNativeAgentJobRequest"]>
  ) {
    return this.repos.prompts.reserveNativeAgentJobRequest(...args);
  }

  settleNativeAgentJobRequest(
    ...args: Parameters<StorageRepositories["prompts"]["settleNativeAgentJobRequest"]>
  ) {
    return this.repos.prompts.settleNativeAgentJobRequest(...args);
  }

  enqueuePromptQueueMessageIfAbsent(
    queueKey: string,
    environmentId: string,
    message: unknown,
    fingerprint?: string,
    allowNewMessage = true,
  ): Promise<{ status: "queued" | "present" | "consumed"; queue: PersistedPromptQueue | null }> {
    return this.repos.prompts.enqueuePromptQueueMessageIfAbsent(
      queueKey,
      environmentId,
      message,
      fingerprint,
      allowNewMessage,
    );
  }

  removePromptQueueMessage(
    queueKey: string,
    environmentId: string,
    messageId: string,
  ): Promise<{ removed: unknown | null; queue: PersistedPromptQueue | null }> {
    return this.repos.prompts.removePromptQueueMessage(queueKey, environmentId, messageId);
  }

  movePromptQueueMessage(
    queueKey: string,
    environmentId: string,
    messageId: string,
    direction: "up" | "down",
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.movePromptQueueMessage(queueKey, environmentId, messageId, direction);
  }

  reservePromptQueueHeadForDispatch(
    queueKey: string,
    expectedRevision?: number,
  ): Promise<PromptQueueReservation | null> {
    return this.repos.prompts.reservePromptQueueHeadForDispatch(queueKey, expectedRevision);
  }

  acknowledgePromptQueueDispatch(
    queueKey: string,
    requestId: string,
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.acknowledgePromptQueueDispatch(queueKey, requestId);
  }

  markPromptQueueDispatchSubmitting(
    queueKey: string,
    requestId: string,
    stillEligible?: () => boolean,
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.markPromptQueueDispatchSubmitting(queueKey, requestId, stillEligible);
  }

  markPromptQueueDispatchSubmitted(
    queueKey: string,
    requestId: string,
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.markPromptQueueDispatchSubmitted(queueKey, requestId);
  }

  returnUnsentPromptQueueHead(
    queueKey: string,
    requestId: string,
    options?: { nothingTyped?: boolean },
  ): Promise<void> {
    return this.repos.prompts.returnUnsentPromptQueueHead(queueKey, requestId, options);
  }

  failPromptQueueDispatch(
    queueKey: string,
    requestId: string,
    message = "Queued prompt was rejected. Edit it or retry explicitly.",
    options?: { requestIdRetired?: boolean },
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.failPromptQueueDispatch(queueKey, requestId, message, options);
  }

  retryPromptQueueDispatch(
    queueKey: string,
    expected?: PromptQueueRetryExpectation,
  ): Promise<PersistedPromptQueue | null> {
    return this.repos.prompts.retryPromptQueueDispatch(queueKey, expected);
  }

  async deletePromptQueuesByEnvironment(environmentId: string): Promise<string[]> {
    await this.diffReviews.delete(environmentId);
    return this.repos.prompts.deletePromptQueuesByEnvironment(environmentId);
  }

  // BuildPipelinesRepository

  setBuildPipelineTranscriptFaults(faults: BuildPipelineTranscriptFaults | null): void {
    return this.repos.buildPipelines.setBuildPipelineTranscriptFaults(faults);
  }

  setBuildPipelineTranscriptLimits(limits: Partial<BuildPipelineTranscriptLimits>): void {
    return this.repos.buildPipelines.setBuildPipelineTranscriptLimits(limits);
  }

  buildPipelineTranscriptFault(
    stage: BuildPipelineTranscriptFaultStage,
    key: string,
  ): Promise<void> {
    return this.repos.buildPipelines.buildPipelineTranscriptFault(stage, key);
  }

  buildPipelineTranscriptStats(): BuildPipelineTranscriptStats {
    return this.repos.buildPipelines.buildPipelineTranscriptStats();
  }

  getBuildPipelineEnvironmentId(pipelineId: string): Promise<string | undefined> {
    return this.repos.buildPipelines.getBuildPipelineEnvironmentId(pipelineId);
  }

  getBuildPipeline(pipelineId: string): Promise<PersistedBuildPipeline | null> {
    return this.repos.buildPipelines.getBuildPipeline(pipelineId);
  }

  /** The record plus its detail fingerprint (`get_build_pipeline`'s renderer reads). */
  getBuildPipelineWithDetailFingerprint(
    pipelineId: string,
  ): Promise<{ record: PersistedBuildPipeline; detailFingerprint: string | null } | null> {
    return this.repos.buildPipelines.getBuildPipelineWithDetailFingerprint(pipelineId);
  }

  listBuildPipelines(projectId: string): Promise<PersistedBuildPipeline[]> {
    return this.repos.buildPipelines.listBuildPipelines(projectId);
  }

  listBuildPipelineSummaries(
    projectId: string,
  ): Promise<Array<{ record: PersistedBuildPipeline; detailFingerprint: string | null }>> {
    return this.repos.buildPipelines.listBuildPipelineSummaries(projectId);
  }

  listAllBuildPipelines(): Promise<PersistedBuildPipeline[]> {
    return this.repos.buildPipelines.listAllBuildPipelines();
  }

  /** Each pipeline's workers (`pipelineWorkers`), optionally one environment's. */
  listBuildPipelineWorkers(
    environmentId?: string,
  ): ReturnType<StorageRepositories["buildPipelines"]["listBuildPipelineWorkers"]> {
    return this.repos.buildPipelines.listBuildPipelineWorkers(environmentId);
  }

  /** Where every build pipeline stands, without copying a record. */
  listBuildPipelineStates(): ReturnType<
    StorageRepositories["buildPipelines"]["listBuildPipelineStates"]
  > {
    return this.repos.buildPipelines.listBuildPipelineStates();
  }

  /** The environments whose build pipeline stopped before it had a pull request. */
  environmentsAwaitingPullRequest(): Promise<Set<string>> {
    return this.repos.buildPipelines.environmentsAwaitingPullRequest();
  }

  /** The build pipeline store's committed revision, read without loading it. */
  buildPipelineStoreRevision(): number | null {
    return this.repos.buildPipelines.buildPipelineStoreRevision();
  }

  listBuildPipelinesForEnvironment(
    projectId: string,
    environmentId: string,
  ): Promise<PersistedBuildPipeline[]> {
    return this.repos.buildPipelines.listBuildPipelinesForEnvironment(projectId, environmentId);
  }

  saveBuildPipeline(
    pipelineId: string,
    projectId: string,
    environmentId: string,
    version: number,
    snapshot: unknown,
    expectedRevision?: number,
  ): Promise<PersistedBuildPipeline> {
    return this.repos.buildPipelines.saveBuildPipeline(
      pipelineId,
      projectId,
      environmentId,
      version,
      snapshot,
      expectedRevision,
    );
  }

  deleteBuildPipeline(pipelineId: string): Promise<void> {
    return this.repos.buildPipelines.deleteBuildPipeline(pipelineId);
  }

  deleteBuildPipelinesByEnvironment(
    environmentId: string,
    linkedPipelineId?: string,
  ): Promise<string[]> {
    return this.repos.buildPipelines.deleteBuildPipelinesByEnvironment(
      environmentId,
      linkedPipelineId,
    );
  }

  deleteBuildPipelineTranscriptsFor(pipelineId: string): Promise<void> {
    return this.repos.buildPipelines.deleteBuildPipelineTranscriptsFor(pipelineId);
  }

  commitBuildPipelineTranscript(input: TranscriptCommitInput): Promise<TranscriptCommitResult> {
    return this.repos.buildPipelines.commitBuildPipelineTranscript(input);
  }

  readBuildPipelineTranscript(
    pipelineId: string,
    session: Pick<PipelineSession, "sessionKey" | "transcript" | "messages" | "messageRevision">,
    window: TranscriptReadWindow = {},
  ): Promise<TranscriptRead> {
    return this.repos.buildPipelines.readBuildPipelineTranscript(pipelineId, session, window);
  }

  /** Graph activation transcripts (item 211), in the build-pipeline transcript store. */
  commitGraphRunTranscript(
    input: Parameters<BuildPipelinesRepository["commitGraphRunTranscript"]>[0],
  ): Promise<PipelineTranscriptReference | null> {
    return this.repos.buildPipelines.commitGraphRunTranscript(input);
  }

  describeGraphRunTranscript(
    runId: string,
    activationKey: string,
  ): Promise<{ reference: PipelineTranscriptReference; fingerprint: string } | null> {
    return this.repos.buildPipelines.describeGraphRunTranscript(runId, activationKey);
  }

  readGraphRunTranscript(
    runId: string,
    activationKey: string,
    reference: PipelineTranscriptReference,
    window: TranscriptReadWindow = {},
  ): Promise<TranscriptRead> {
    return this.repos.buildPipelines.readGraphRunTranscript(
      runId,
      activationKey,
      reference,
      window,
    );
  }

  migrateBuildPipelineTranscripts(
    options: { maxPipelinesPerBatch?: number; shouldContinue?: () => boolean } = {},
  ): Promise<BuildPipelineTranscriptMigrationReport> {
    return this.repos.buildPipelines.migrateBuildPipelineTranscripts(options);
  }

  sweepBuildPipelineTranscripts(
    options: { graceMs?: number } = {},
  ): Promise<{ orphans: number; removedChunks: number; complete: boolean }> {
    return this.repos.buildPipelines.sweepBuildPipelineTranscripts(options);
  }

  // DraftsRepository

  getComposeDraft(draftKey: string): Promise<PersistedComposeDraft | null> {
    return this.repos.drafts.getComposeDraft(draftKey);
  }

  /** Environments owning at least one compose draft; their drafts are not read. */
  composeDraftEnvironmentIds(): Promise<string[]> {
    return this.repos.drafts.composeDraftEnvironmentIds();
  }

  listComposeDrafts(
    ownerType: "environment" | "project",
    ownerId: string,
  ): Promise<PersistedComposeDraft[]> {
    return this.repos.drafts.listComposeDrafts(ownerType, ownerId);
  }

  saveComposeDraft(
    draftKey: string,
    ownerType: "environment" | "project",
    ownerId: string,
    value: unknown,
    expectedRevision?: number,
    expectedValue?: { value: unknown },
  ): Promise<PersistedComposeDraft> {
    return this.repos.drafts.saveComposeDraft(
      draftKey,
      ownerType,
      ownerId,
      value,
      expectedRevision,
      expectedValue,
    );
  }

  deleteComposeDraft(draftKey: string, expectedRevision?: number): Promise<void> {
    return this.repos.drafts.deleteComposeDraft(draftKey, expectedRevision);
  }

  deleteComposeDraftsByEnvironment(environmentId: string): Promise<void> {
    return this.repos.drafts.deleteComposeDraftsByEnvironment(environmentId);
  }

  deleteComposeDraftsByProject(projectId: string): Promise<void> {
    return this.repos.drafts.deleteComposeDraftsByProject(projectId);
  }

  getFileDraft(draftKey: string): Promise<PersistedFileDraft | null> {
    return this.repos.drafts.getFileDraft(draftKey);
  }

  saveFileDraft(
    draftKey: string,
    environmentId: string,
    filePath: string,
    content: string,
    originalContent: string,
    expectedRevision?: number,
  ): Promise<PersistedFileDraft> {
    return this.repos.drafts.saveFileDraft(
      draftKey,
      environmentId,
      filePath,
      content,
      originalContent,
      expectedRevision,
    );
  }

  deleteFileDraft(draftKey: string, expectedRevision?: number): Promise<void> {
    return this.repos.drafts.deleteFileDraft(draftKey, expectedRevision);
  }

  deleteFileDraftsByEnvironment(environmentId: string): Promise<void> {
    return this.repos.drafts.deleteFileDraftsByEnvironment(environmentId);
  }

  getAgentHandoff(handoffId: string): Promise<PersistedAgentHandoff | null> {
    return this.repos.drafts.getAgentHandoff(handoffId);
  }

  saveAgentHandoff(
    handoffId: string,
    environmentId: string,
    version: number,
    snapshot: unknown,
  ): Promise<PersistedAgentHandoff> {
    return this.repos.drafts.saveAgentHandoff(handoffId, environmentId, version, snapshot);
  }

  deleteAgentHandoff(handoffId: string, environmentId: string): Promise<boolean> {
    return this.repos.drafts.deleteAgentHandoff(handoffId, environmentId);
  }

  pruneAgentHandoffs(environmentId: string, referencedHandoffIds: string[]): Promise<string[]> {
    return this.repos.drafts.pruneAgentHandoffs(environmentId, referencedHandoffIds);
  }

  deleteAgentHandoffsByEnvironment(environmentId: string): Promise<string[]> {
    return this.repos.drafts.deleteAgentHandoffsByEnvironment(environmentId);
  }

  deletePaneLayout(environmentId: string, expectedRevision?: number): Promise<void> {
    return this.repos.drafts.deletePaneLayout(environmentId, expectedRevision);
  }

  getSession(sessionId: string): Promise<Session | null> {
    return this.repos.drafts.getSession(sessionId);
  }

  getSessionsByEnvironment(environmentId: string): Promise<Session[]> {
    return this.repos.drafts.getSessionsByEnvironment(environmentId);
  }

  updateSession(sessionId: string, updates: Partial<Session>): Promise<Session> {
    return this.repos.drafts.updateSession(sessionId, updates);
  }

  removeSession(sessionId: string): Promise<void> {
    return this.repos.drafts.removeSession(sessionId);
  }

  removeSessionsByEnvironment(environmentId: string): Promise<string[]> {
    return this.repos.drafts.removeSessionsByEnvironment(environmentId);
  }

  disconnectEnvironmentSessions(environmentId: string): Promise<Session[]> {
    return this.repos.drafts.disconnectEnvironmentSessions(environmentId);
  }

  reorderSessions(environmentId: string, sessionIds: string[]): Promise<Session[]> {
    return this.repos.drafts.reorderSessions(environmentId, sessionIds);
  }

  saveSessionBuffer(sessionId: string, buffer: string): Promise<void> {
    return this.repos.drafts.saveSessionBuffer(sessionId, buffer);
  }

  loadSessionBuffer(sessionId: string): Promise<string | null> {
    return this.repos.drafts.loadSessionBuffer(sessionId);
  }

  deleteSessionBuffer(sessionId: string): Promise<void> {
    return this.repos.drafts.deleteSessionBuffer(sessionId);
  }

  cleanupOrphanedBuffers(): Promise<string[]> {
    return this.repos.drafts.cleanupOrphanedBuffers();
  }

  // AgentMailRepository

  setAgentMailRuntimeProvider(provider: AgentMailboxDirectory["agentMailRuntimeProvider"]): void {
    return this.repos.agentMailboxes.setAgentMailRuntimeProvider(provider);
  }

  setCoordinatorMailResolver(resolver: AgentMailRepository["coordinatorMailResolver"]): void {
    return this.repos.agentMail.setCoordinatorMailResolver(resolver);
  }

  resolveAgentMailRecipientTab(sender: AgentMailSender, environmentId: string): Promise<string> {
    return this.repos.agentMailboxes.resolveAgentMailRecipientTab(sender, environmentId);
  }

  resolveUniqueAgentMailPullTabId(environmentId: string): Promise<string | null> {
    return this.repos.agentMailboxes.resolveUniqueAgentMailPullTabId(environmentId);
  }

  listAgentMailPullTabIds(
    environmentId: string,
    options: { includePipelineWorkers?: boolean; sharedConnection?: boolean } = {},
  ): Promise<string[]> {
    return this.repos.agentMailboxes.listAgentMailPullTabIds(environmentId, options);
  }

  agentMailTabState(environmentId: string, tabId: string): Promise<"ready" | "none" | "never"> {
    return this.repos.agentMailboxes.agentMailTabState(environmentId, tabId);
  }

  /** Whether a build pipeline's workers changed since the mailbox directory last synced. */
  agentMailPipelineWorkersStale(): Promise<boolean> {
    return this.repos.agentMailboxes.pipelineWorkerMailboxesStale();
  }

  synchronizeAgentMailboxes(): Promise<void> {
    return this.repos.agentMailboxes.synchronizeAgentMailboxes();
  }

  /** Resynchronizes when any of these environments' tabs or pipeline workers changed. */
  ensureAgentMailDirectoryFresh(environmentIds: string[]): Promise<void> {
    return this.repos.agentMailboxes.ensureAgentMailDirectoryFresh(environmentIds);
  }

  listAgentMailboxes(
    options: {
      projectId?: string;
      allowCrossProject?: boolean;
      q?: string;
      offset?: number;
      limit?: number;
      includeTombstoned?: boolean;
      currentEnvironmentId?: string;
      environmentId?: string;
      /** The config the caller already read for this pass; read here when absent. */
      config?: AppConfig;
    } = {},
  ): Promise<{ mailboxes: MailboxDescriptor[]; total: number; offset: number; limit: number }> {
    return this.repos.agentMailboxes.listAgentMailboxes(options);
  }

  getAgentMailSummary(): Promise<AgentMailSummarySnapshot> {
    return this.repos.agentMailboxes.getAgentMailSummary();
  }

  getAgentMailMailbox(
    environmentId: string,
    tabId: string,
    options: {
      unreadOnly?: boolean;
      offset?: number;
      limit?: number;
      incarnationId?: string;
    } = {},
  ): Promise<AgentMailMailboxSnapshot> {
    return this.repos.agentMailboxes.getAgentMailMailbox(environmentId, tabId, options);
  }

  deliveredWorkflowNotices(
    environmentId: string,
    tabId: string,
    incarnationId: string,
    resourceKind: string,
  ): Promise<Array<{ state: string; body: string; deliveredAt: string }>> {
    return this.repos.agentMailboxes.deliveredWorkflowNotices(
      environmentId,
      tabId,
      incarnationId,
      resourceKind,
    );
  }

  getAgentMailMailboxes(
    addresses: Array<{ environmentId: string; tabId: string }>,
  ): Promise<AgentMailMailboxBatchSnapshot> {
    return this.repos.agentMailboxes.getAgentMailMailboxes(addresses);
  }

  getAgentMailInboxSnapshot(): Promise<AgentMailInboxSnapshot> {
    return this.repos.agentMailboxes.getAgentMailInboxSnapshot();
  }

  hasUndeliveredCoordinatorRequest(
    workerEnvironmentId: string,
    workerTabId: string,
  ): Promise<boolean> {
    return this.repos.agentMail.hasUndeliveredCoordinatorRequest(workerEnvironmentId, workerTabId);
  }

  getAgentMailMessage(
    environmentId: string,
    tabId: string,
    messageId: string,
  ): Promise<AgentMailMessage> {
    return this.repos.agentMail.getAgentMailMessage(environmentId, tabId, messageId);
  }

  withAgentMailWorkerAdmission<T>(environmentId: string, operation: () => Promise<T>): Promise<T> {
    return this.repos.agentMail.withAgentMailWorkerAdmission(environmentId, operation);
  }

  replayAgentMail(
    sender: AgentMailSender,
    input: AgentMailSendInput,
  ): Promise<AgentMailMessage | null> {
    return this.repos.agentMail.replayAgentMail(sender, input);
  }

  sendAgentMail(
    sender: AgentMailSender,
    input: AgentMailSendInput,
    options: {
      /** Backend-only cancellation fence under the mail writer lease. */
      isStillWanted?: () => boolean;
      /** Backend-only expected merge identity, fenced at admission. */
      mergeNoticeUrl?: string;
      newDelegation?: boolean;
      nodePrefix?: string;
      fallbackNotice?: string;
      nodeParent?: { id: string; threadId: string; hopCount: number };
      /** Structured facts for a workflow notice; ignored for any other sender. */
      notice?: AgentMailNotice;
      /**
       * Budget a workflow status notice as this stand-in sender
       * (`agentMailStatusBudgetKey`). Ignored for any other sender.
       */
      statusBudgetKey?: string;
      /**
       * Hold a scheduled wake this long so notices that land together are
       * delivered as one batch. A notice joins a window already open for the
       * recipient rather than starting its own.
       */
      coalesceMs?: number;
      /** File it for its reader without a wake, under this placement reason. */
      keepWithoutWake?: string;
      /** Deliver it with the next batch another message starts; never a wake of its own. */
      rideAlong?: boolean;
      /** The state this notice reports; it retires waiting riders with an older report of it. */
      stateReport?: AgentMailStateReport;
      /** A notice a leaf sent up the coordinator hierarchy: no pair budget. */
      relayedNotice?: boolean;
      /** The item of another node's outbox this delivers; see `settleOutboxRecords`. */
      outboxItem?: AgentMailOutboxItem;
      /** Backend-only: the delegation this worker's late report answers; no other may hold it. */
      answersDelegation?: string;
      /** Backend-only: the replied-to message, kept in case the store has removed it. */
      replyParent?: AgentMailMessageSummary;
      /**
       * The coordinator's `deliverNow`: if the message is scheduled for
       * delivery, mark its pending entry `steerRequested`, exactly as Deliver
       * now does, so a recipient mid-turn has it steered into that turn.
       * Honoured only for a coordinator sender: one on this node, or a
       * command node's coordinator whose mail its node link delivered.
       */
      steer?: boolean;
    } = {},
  ): Promise<AgentMailMessage> {
    return this.repos.agentMail.sendAgentMail(sender, input, options);
  }

  resolveAgentMailRecipient(
    sender: AgentMailSender,
    input: AgentMailSendInput,
  ): Promise<{ environmentId: string; tabId: string }> {
    return this.repos.agentMail.resolveAgentMailRecipient(sender, input);
  }

  startRemoteWorkerBudget(
    coordinator: { environmentId: string; tabId: string },
    worker: { nodeId: string; environmentId: string; tabId: string },
  ): Promise<void> {
    return this.repos.agentMailBudgets.startRemoteWorkerBudget(coordinator, worker);
  }

  resetAgentMailBudgetForSession(
    environmentId: string,
    logicalSessionKey: string,
  ): Promise<boolean> {
    return this.repos.agentMailBudgets.resetAgentMailBudgetForSession(
      environmentId,
      logicalSessionKey,
    );
  }

  releaseHourlyHeldAgentMail(): Promise<number> {
    return this.repos.agentMailBudgets.releaseHourlyHeldAgentMail();
  }

  replyAgentMail(
    sender: Extract<AgentMailSender, { kind: "tab" }>,
    parentMessageId: string,
    requestId: string,
    body: string,
    subject?: string,
    needsUser?: true,
  ): Promise<AgentMailMessage> {
    return this.repos.agentMail.replyAgentMail(
      sender,
      parentMessageId,
      requestId,
      body,
      subject,
      needsUser,
    );
  }

  ackAgentMail(environmentId: string, tabId: string, messageId: string): Promise<AgentMailMessage> {
    return this.repos.agentMail.ackAgentMail(environmentId, tabId, messageId);
  }

  markAgentMailSeen(
    environmentId: string,
    tabId: string,
    messageId: string,
  ): Promise<AgentMailMessage> {
    return this.repos.agentMail.markAgentMailSeen(environmentId, tabId, messageId);
  }

  promoteStoredAgentMailForMailbox(environmentId: string, tabId: string): Promise<number> {
    return this.repos.agentMailInjects.promoteStoredAgentMailForMailbox(environmentId, tabId);
  }

  hasDelegationHeldAgentMail(
    associationId: string,
    coordinatorEnvironmentId: string,
    coordinatorTabId: string,
    workerEnvironmentId: string,
    workerTabId: string,
    options?: { includeClosedMailbox?: boolean },
  ): Promise<boolean> {
    return this.repos.agentMailInjects.hasDelegationHeldAgentMail(
      associationId,
      coordinatorEnvironmentId,
      coordinatorTabId,
      workerEnvironmentId,
      workerTabId,
      options,
    );
  }

  moveClosedCoordinatorMail(
    coordinatorId: string,
    to: { environmentId: string; tabId: string },
    owedDelegations: ReadonlySet<string>,
  ): Promise<number> {
    return this.repos.agentMailInjects.moveClosedCoordinatorMail(
      coordinatorId,
      to,
      owedDelegations,
    );
  }

  releaseOrphanedDelegationHolds(owed: ReadonlySet<string>): Promise<number> {
    return this.repos.agentMailInjects.releaseOrphanedDelegationHolds(owed);
  }

  releaseDelegationHeldAgentMail(
    associationId: string,
    coordinatorEnvironmentId: string,
    coordinatorTabId: string,
    workerEnvironmentId: string,
    workerTabId: string,
  ): Promise<number> {
    return this.repos.agentMailInjects.releaseDelegationHeldAgentMail(
      associationId,
      coordinatorEnvironmentId,
      coordinatorTabId,
      workerEnvironmentId,
      workerTabId,
    );
  }

  clearAgentMailSteerRequest(
    environmentId: string,
    tabId: string,
    messageId: string,
  ): Promise<boolean> {
    return this.repos.agentMailInjects.clearAgentMailSteerRequest(environmentId, tabId, messageId);
  }

  retryAgentMailInject(
    environmentId: string,
    tabId: string,
    messageId: string,
    options: { steer?: boolean } = {},
  ): Promise<AgentMailMessage> {
    return this.repos.agentMailInjects.retryAgentMailInject(
      environmentId,
      tabId,
      messageId,
      options,
    );
  }

  discardAgentMail(
    environmentId: string,
    tabId: string,
    messageId: string,
  ): Promise<AgentMailMessage> {
    return this.repos.agentMail.discardAgentMail(environmentId, tabId, messageId);
  }

  updateAgentMailboxPolicy(
    environmentId: string,
    tabId: string,
    updates: {
      inject?: "inherit" | "off" | "idle";
      mutedInbound?: boolean;
      mutedOutbound?: boolean;
    },
  ): Promise<MailboxDescriptor> {
    return this.repos.agentMailboxes.updateAgentMailboxPolicy(environmentId, tabId, updates);
  }

  getAgentMailStatus(messageId: string): Promise<AgentMailMessageSummary> {
    return this.repos.agentMail.getAgentMailStatus(messageId);
  }

  listPendingAgentMailInjects(
    limit = 100,
    options: {
      includeDeferred?: boolean;
      includeCoalescing?: boolean;
      includeVerifying?: boolean;
    } = {},
  ): Promise<PendingAgentMailInject[]> {
    return this.repos.agentMailInjects.listPendingAgentMailInjects(limit, options);
  }

  /** Expire ride-along notices that waited too long for a batch to join. */
  expireStaleAgentMailRiders(): Promise<number> {
    return this.repos.agentMailInjects.expireStaleAgentMailRiders();
  }

  resetAgentMailInjectBackoff(mailboxId: string): Promise<void> {
    return this.repos.agentMailInjects.resetAgentMailInjectBackoff(mailboxId);
  }

  listInterruptedAgentMailInjects(): Promise<PendingAgentMailInject[]> {
    return this.repos.agentMailInjects.listInterruptedAgentMailInjects();
  }

  listAgentMailSentByMailbox(
    environmentId: string,
    tabId: string,
  ): Promise<AgentMailMessageSummary[]> {
    return this.repos.agentMail.listAgentMailSentByMailbox(environmentId, tabId);
  }

  latestCoordinatorMailTo(environmentId: string, coordinatorId: string): Promise<string | null> {
    return this.repos.agentMail.latestCoordinatorMailTo(environmentId, coordinatorId);
  }

  listUserSentAgentMail(): Promise<AgentMailMessageSummary[]> {
    return this.repos.agentMail.listUserSentAgentMail();
  }

  listAgentMailConversations(
    options: { participant?: string } = {},
  ): Promise<AgentMailConversationList> {
    return this.repos.agentMail.listAgentMailConversations(options);
  }

  getAgentMailConversation(
    a: string,
    b: string,
    options: { limit?: number } = {},
  ): Promise<AgentMailConversation> {
    return this.repos.agentMail.getAgentMailConversation(a, b, options);
  }

  markAgentMailConversationSeen(a: string, b: string, messageIds: string[]): Promise<number> {
    return this.repos.agentMail.markAgentMailConversationSeen(a, b, messageIds);
  }

  claimAgentMailWorkerStart(environmentId: string, messageId: string): Promise<boolean> {
    return this.repos.agentMailInjects.claimAgentMailWorkerStart(environmentId, messageId);
  }

  beginAgentMailInject(
    mailboxId: string,
    messageId: string,
    incarnationId: string,
    verificationRequestId?: string,
    options: { joinCoalescing?: boolean; steerRequestId?: string; verifyNow?: boolean } = {},
  ): Promise<AgentMailMessage | null> {
    return this.repos.agentMailInjects.beginAgentMailInject(
      mailboxId,
      messageId,
      incarnationId,
      verificationRequestId,
      options,
    );
  }

  recordAgentMailInjectRequest(
    mailboxId: string,
    messageIds: readonly string[],
    requestId: string,
  ): Promise<void> {
    return this.repos.agentMailInjects.recordAgentMailInjectRequest(
      mailboxId,
      messageIds,
      requestId,
    );
  }

  finishAgentMailInject(
    mailboxId: string,
    messageId: string,
    outcome:
      /** `via: "steer"`: it landed in the recipient's running turn. */
      | { outcome: "accepted"; via?: "steer"; requestId?: string }
      | { outcome: "held"; reason: string }
      | { outcome: "failed"; reason: "ambiguous" | "rejected" }
      /** Refused before it reached the agent: queue it again after a delay. */
      | { outcome: "retry"; reason: string }
      /**
       * Outcome unknown: confirm `requestId` against the journal before
       * resending — the steer journal when `steer` is set.
       */
      | { outcome: "verify"; requestId: string; steer?: true; waiting?: true },
  ): Promise<AgentMailMessage | null> {
    return this.repos.agentMailInjects.finishAgentMailInject(mailboxId, messageId, outcome);
  }

  recoverInterruptedAgentMailInjects(): Promise<number> {
    return this.repos.agentMailInjects.recoverInterruptedAgentMailInjects();
  }

  deleteAgentMailByProject(projectId: string): Promise<void> {
    return this.repos.agentMail.deleteAgentMailByProject(projectId);
  }

  deleteAgentMailByEnvironment(environmentId: string): Promise<void> {
    return this.repos.agentMail.deleteAgentMailByEnvironment(environmentId);
  }

  settleOutboxRecords(nodeId: string, outstanding: ReadonlySet<number>): Promise<void> {
    return this.repos.agentMail.settleOutboxRecords(nodeId, outstanding);
  }

  outboxRecordNodeIds(): Promise<string[]> {
    return this.repos.agentMail.outboxRecordNodeIds();
  }

  pruneAgentMail(retentionDays: number): Promise<void> {
    return this.repos.agentMail.pruneAgentMail(retentionDays);
  }
}
