import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  AgentToolConnection,
  StateSignalCredential,
  WorktreeSignalReason,
} from "../agent-tools.js";
import type { BuildPipelineService } from "../build-pipeline/service.js";
import type { BackendRuntime } from "../backend-runtime.js";
import type { EnvironmentLifecycleTaskTracker } from "../environments/index.js";
import type { JsonRecord, StorageService } from "../storage/index.js";
import type { MultiReviewService } from "../review/service.js";
import type { NativeAgentSuborkService } from "../native-agent/suborks.js";
import type { NativeAgentService } from "../native-agent/service.js";
import type { FeaturePlanningService } from "../features/index.js";
import type {
  ControlMcpSettings,
  CoordinatorControlConnection,
  CoordinatorControlScope,
} from "../control-mcp/index.js";
import { type CoordinatorService } from "../coordinator/index.js";
import type { ProjectGitService } from "../project-git-service.js";

export type { BackendEmit, BackendEventSink } from "../backend-emit.js";
import type { BackendEmit } from "../backend-emit.js";

export type CommandContext = {
  design?: import("../design/index.js").DesignService;
  previews?: import("../previews/index.js").PreviewRuntime;
  mcpManagement?: import("../mcp-management/index.js").McpManagementService;
  /** Agent Capabilities: library, setups, reconciliation and this machine's executor. */
  capabilities?: import("../capabilities/index.js").CapabilityService;
  /** A leaf's container staging and environment cards under the command node (`environment-authority.ts`). */
  capabilityEnvironments?: import("../capabilities/index.js").CapabilityEnvironmentAuthority;
  webAnnotations?: import("../web-annotations/index.js").WebAnnotationService;
  /** App-owned rich interactions (docs/architecture/rich-interactions.md). */
  richInteractions?: import("../rich-interactions/index.js").RichInteractionService;
  /** Transcript artifacts: durable revisions, receipts and publications. */
  transcriptArtifacts?: import("../transcript-artifacts/index.js").TranscriptArtifactService;
  /** Backend rollout switch for web annotations (enabled / read-only / disabled). */
  webAnnotationRollout?: import("../web-annotations/index.js").WebAnnotationRollout;
  storage: StorageService;
  /** The notification a planned stop's cut-off turns raise, until a window takes it. */
  interruptionNotice?: import("../interruption-notice.js").InterruptionNotice;
  emit: BackendEmit;
  appRoot: string;
  resourceRoot: string;
  runtimeFlavor?: "production" | "development" | "agent-test";
  worktreeDir?: string;
  dockerImage?: string;
  strictDockerOwner?: boolean;
  credentialSources?: ReadonlySet<AgentPlatform>;
  environmentLifecycleTasks: EnvironmentLifecycleTaskTracker;
  /** State owned by this backend instance; reach it through the context at call time. */
  runtime: BackendRuntime;
  /**
   * Exclusive right to mutate this registry's containers. Held by the backend
   * process; absent only in embedded command fixtures, which own a private
   * data directory.
   */
  registryWriterLease?: import("../registry-writer-lease.js").RegistryWriter;
  toolchainBinDir?: string;
  /**
   * The explicit `--toolchain-bin-dir` this backend moved on from when a repair
   * switched sets. Searched after `toolchainBinDir`, for the Bun runtime and on
   * the PATH of terminals and bridges only: agents run the pinned set's tools.
   */
  suppliedToolchainBinDir?: string;
  /**
   * The automatic install attempt that is still due, in the form a failed
   * repair records it (`AutomaticToolInstaller.pendingRetry`).
   */
  pendingToolInstallRetry?: () => Record<string, unknown> | undefined;
  agentTools?: {
    connection(
      environmentId: string,
      projectId: string,
      target: "host" | "container",
      tabId?: string,
      options?: { credentialsDisabled: true },
      conversation?: string | null,
    ): AgentToolConnection;
    workflowResultConnection?(
      environmentId: string,
      projectId: string,
      target: "host" | "container",
      resultKey: string,
      provider?: AgentPlatform,
    ): AgentToolConnection;
    revokeEnvironment(environmentId: string): void;
    revokeTab?(environmentId: string, tabId: string): void;
    /** Port containers call back to; the network policy allows exactly it. */
    servicePort?(): number | null;
    /** Doorbell credential for the Claude terminal state signal. */
    issueStateSignal?(onSignal: () => void): StateSignalCredential | null;
    /** Doorbell credential for a container worktree watcher (`containers/worktree-signal.ts`). */
    issueWorktreeSignal?(
      onSignal: (reason: WorktreeSignalReason) => void,
    ): StateSignalCredential | null;
    /** Doorbell credential for a container's claude-tmux hook script (`tmux/hook-signal.ts`). */
    issueTmuxHookSignal?(onSignal: () => void): StateSignalCredential | null;
  };
  /** Container → host agent tools reachability checks (startup, bridges, preflight). */
  containerHostReachability?: import("../containers/index.js").ContainerHostReachabilityService;
  buildPipelines?: BuildPipelineService;
  /** Set only by the build supervisor's in-process Kanban invoker. */
  buildKanbanWrite?: { admissionPipelineId?: string };
  nativeAgents?: NativeAgentService;
  /** The push event layer (`core/push/`): its metrics; the subscribe command is the gateway's. */
  push?: import("../push/index.js").BackendPush;
  suborks?: NativeAgentSuborkService;
  multiReviews?: MultiReviewService;
  resetWorkflowProviders?: (environmentId: string) => void;
  /** Auto-merge of ready pull requests (`git/pr-auto-merge.ts`); absent in fixtures. */
  prAutoMerge?: import("../git/pr-auto-merge.js").PrAutoMergeController;
  featurePlanning?: FeaturePlanningService;
  workflowResults?: import("../workflows/index.js").WorkflowResultService;
  /** How this backend was started, which decides how it is restarted. Absent in fixtures. */
  runsAs?: "desktop" | "service" | "manual";
  /** How Orkestrator is set up here (`node-setup.ts`), for this machine's diagnostics. */
  readSetup?: () => Promise<import("@orkestrator/protocol/contract/domains/nodes").NodeSetup>;
  /** Remote-initiated Orkestrator updates of this host. */
  hostMaintenance?: import("../host-maintenance.js").HostMaintenanceService;
  /** Environment deletion: drops the environment's workflow result slots. */
  deleteWorkflowResultsByEnvironment?: (environmentId: string) => Promise<unknown>;
  workflowResultRollout?: import("../workflows/index.js").WorkflowResultRollout;
  coordinators?: CoordinatorService;
  /** Whether a pull request may merge while GitHub's checks are not required. */
  mergeDecisions?: import("../merge-decisions/index.js").MergeDecisionService;
  /** Agent credentials: connections, requests, grants and their uses (credentials/). */
  credentials?: import("../credentials/index.js").CredentialService;
  /** User `!` commands run from agent composers (user-commands.ts). */
  userCommands?: import("../user-commands.js").UserCommandService;
  /** Shell prompts waiting on the user, from every detector (human-prompt-registry.ts). */
  humanPrompts?: import("../human-prompt-registry.js").HumanPromptRegistry;
  /** Keeps the end of test output past its environment (work-history/kept-test-output.ts). */
  keptTestOutput?: import("../work-history/index.js").KeptTestOutputReader;
  /** This machine's rolling CPU and RAM averages, read through `get_machine_load`. */
  machineLoad?: import("../machine-load.js").MachineLoadSampler;
  /** What this machine can run, its disks and its busiest processes. Absent in fixtures. */
  machineCondition?: import("../machine-condition/index.js").MachineConditionReader;
  /** Health, database and metrics figures for the Debug settings and the bundle. */
  diagnostics?: import("../backend-diagnostics.js").BackendDiagnostics;
  /** Operator-confirmed updates of selected machines. */
  fleetUpdate?: import("./fleet-update.js").FleetUpdateCoordinator;
  /** Remote shell policy and live sessions on this machine. */
  remoteAccess?: import("../nodes/index.js").RemoteAccess;
  /** Command-node registry and leaf attachments (docs/architecture/command-nodes.md). */
  nodes?: import("../nodes/index.js").NodeService;
  /** Portal read model, routing and workspaces (command node); client grants (leaf). */
  nodePortal?: import("../nodes/index.js").NodePortal;
  /** Leaf mail, the outbox and user-approved action requests. */
  nodeCoordination?: import("../nodes/index.js").NodeCoordination;
  /** Hands out Orkestrator's status questions and combines the replies (command node). */
  homeStatus?: import("./home-status-sender.js").HomeStatusSender;
  /** Shared usage readings with the nodes this one controls; see `nodes/node-usage-sync.ts`. */
  usageSync?: { noteLocalChange(): void };
  /** Automatic account switching; see `agent-accounts/auto-switch.ts`. */
  accountAutoSwitch?: import("../agent-accounts/index.js").AgentAccountAutoSwitcher;
  projectGit?: ProjectGitService;
  controlMcp?: {
    getSettings(): ControlMcpSettings;
    rotateToken(): Promise<ControlMcpSettings>;
    createCredential(
      input: import("../control-mcp/index.js").CreateControlMcpCredentialInput,
    ): Promise<ControlMcpSettings>;
    rotateCredential(credentialId: string): Promise<ControlMcpSettings>;
    revokeCredential(credentialId: string): Promise<ControlMcpSettings>;
    issueCoordinatorCredential(scope: CoordinatorControlScope): CoordinatorControlConnection;
    revokeCoordinatorCredentials(coordinatorId: string, conversationId?: string): void;
  };
  notifyAgentTurnCompleted?: (environmentId: string) => Promise<void>;
  probeAgentCreatedPullRequest?: (environmentId: string) => Promise<void>;
  drainAgentMail?: () => Promise<void>;
  /** Durable, backend-timed scheduled jobs (docs/architecture/scheduled-jobs.md). */
  scheduledJobs?: import("../scheduled-jobs/index.js").ScheduledJobService;
  /** Experimental self-improvement runs (docs/architecture/self-improvement.md). */
  selfImprovement?: import("../self-improvement/index.js").SelfImprovementService;
  /** Every agent tab in the app and what it is doing; see agent-registry.ts. */
  agentRegistry?: import("../agent-registry.js").AgentRegistry;
  /** The graph template library: scopes, trust and per-project ceilings (item 109). */
  graphTemplates?: import("../graph/index.js").GraphTemplateService;
  /** Graph runs: launch, read, cancel, pause and resume (items 202, 203; launch surfaces 214). */
  graphRuns?: import("../graph/index.js").GraphRunService;
  /** Launches a saved graph template from every surface (item 214). */
  graphLaunches?: import("../graph/index.js").GraphRunLaunchService;
  /** Agent `ask_human` questions and their answers (item 204; `graph_run_answer`). */
  graphQuestions?: import("../graph/index.js").GraphAgentQuestions;
  /** "Describe a graph" jobs, one per environment (item 215). */
  graphDescribe?: import("../graph/index.js").GraphDescribeService;
  /** Mock run launches and their retention (item 213; `graph_run_mock`). */
  graphMock?: import("../graph/index.js").GraphMockRuns;
  /** Human node answers (item 208; `graph_run_answer`'s human-node form). */
  graphHumanAnswers?: import("../graph/index.js").GraphHumanAnswers;
};

/**
 * The contract fields of one call's invoke envelope (`{ command, args, domain?,
 * version?, critical? }`, docs/architecture/version-compatibility.md, "Tolerant
 * reader and critical fields"), as a transport decoded them. Absent for an
 * older client that sends only `command` and `args`, and for in-process calls.
 *
 * `signal` is not an envelope field: it is the call's own cancellation, set by
 * the gateway when the client that sent the call goes away and by in-process
 * callers that bound their wait (`ControlMcpInvoker`'s `options.signal`). A
 * handler may honour it; most do not, and a call without one runs as before.
 */
export type CommandInvocation = {
  /** Verified on the private control listener. Never decoded from the envelope. */
  readonly desktopRemoteAccess?: true;
  readonly shellProof?: import("../nodes/index.js").ShellProof;
  readonly diagnosticsLink?: import("../nodes/index.js").DiagnosticsLink;
  /**
   * This machine's own coordinator reads its diagnostics, in process. Like the
   * link proof it is never decoded from the envelope: only the Control MCP
   * invoker sets it.
   */
  readonly ownDiagnostics?: { readonly redactGateway: (text: string) => string };
  readonly domain?: string;
  readonly version?: number;
  readonly critical?: readonly string[];
  readonly signal?: AbortSignal;
};

/**
 * A registered command's handler. `invocation` reaches the registry's own
 * wrapper (which checks the version range and the critical fields); handlers
 * and wrapping registrars may ignore it, or read its `signal` to stop work the
 * caller no longer waits for. A wrapper must pass it on unchanged.
 */
export type CommandHandler = (
  args: JsonRecord,
  context: CommandContext,
  invocation?: CommandInvocation,
) => Promise<unknown> | unknown;
