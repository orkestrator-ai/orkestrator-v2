import type { LogPolicyService } from "./log-policy-service.js";
import {
  AgentAccountsRuntime,
  type AgentAccountsRuntimeOptions,
} from "./agent-accounts/runtime.js";
import {
  type ContainerLifecycleListener,
  ContainerLogService,
  type ContainerLogServiceOptions,
  ContainerOomEvents,
  type ContainerOomEventsOptions,
  ContainerUsageSampler,
  type ContainerWorktreeSignalInstaller,
  DockerAvailabilityCache,
  type DockerAvailabilityCacheOptions,
  DockerCleanupGrants,
  DockerContainerStateCache,
} from "./containers/index.js";
import { CoordinatorRequestFlights } from "./coordinator/index.js";
import { DiffStatsTracking } from "./diff-stats-tracking.js";
import { EnvironmentOperations } from "./environments/index.js";
import { FeatureBuildTasks } from "./features/index.js";
import { GitHubCliSelection, GitHubSignInCheck, type GitHubCliConfigSource } from "./git/index.js";
import { PrMonitorRuntime, type PrMonitorRuntimeOptions } from "./git/pr-monitor-runtime.js";
import { IntegrationLocks } from "./integration-locks.js";
import { GitHubCompletionComments } from "./github-completion-comments.js";
import {
  LinearCompletionComments,
  LinearMergedLabels,
  type LinearDrainClock,
  type LinearMergedLabelsOptions,
} from "./linear/index.js";
import { LocalServerRuntime, type LocalServerRuntimeOptions } from "./local-server-runtime.js";
import { PublicApiReconciliations } from "./public-api/index.js";
import { TerminalRuntime, type TerminalRuntimeOptions } from "./terminals/index.js";
import { TmuxRuntime, type TmuxRuntimeOptions } from "./tmux/index.js";
import type { ChangeTrackingService } from "./change-tracking/index.js";
import type { BackendEmit } from "./backend-emit.js";

export type BackendRuntimeOptions = {
  gitHubConfig?: GitHubCliConfigSource;
  /** Read at emit time, so a caller may pass a closure over a gateway that does not exist yet. */
  emit: BackendEmit;
  /** Docker-backed container worktree signal; absent in fixtures. */
  worktreeSignal?: ContainerWorktreeSignalInstaller | null;
  /** An agent-test profile's container tree bound; absent everywhere else. */
  containerTreeMaxAgeMs?: () => number;
  terminals?: TerminalRuntimeOptions;
  localServers?: LocalServerRuntimeOptions;
  /** The backend and command fixtures pass `scheduleMergeCleanup`; see `PrMonitorRuntimeOptions`. */
  prMonitor?: PrMonitorRuntimeOptions;
  /** The backend passes the local Claude config directory and the Docker doorbell. */
  tmux?: TmuxRuntimeOptions;
  /** The backend passes its login keeper's refreshers. */
  accounts?: AgentAccountsRuntimeOptions;
  /** Test seam: the OOM follower's `docker events` spawn. */
  containerOom?: ContainerOomEventsOptions;
  /** Test seams: the log followers' `docker logs -f` spawn and lease clock. */
  containerLogs?: ContainerLogServiceOptions;
  /** The backend passes the `check_docker` probe; fixtures leave it out. */
  dockerAvailability?: DockerAvailabilityCacheOptions;
  /** Test seams: the Linear call and the retry clock of the merged-label queue. */
  linearMergedLabels?: LinearMergedLabelsOptions;
  /** Test seam: the retry clock of the completion-comment queue. */
  linearCompletionComments?: LinearDrainClock;
  /** Test seam: the retry clock of the GitHub completion-comment queue. */
  githubCompletionComments?: LinearDrainClock;
};

/**
 * Process state owned by one backend instance.
 *
 * Each cluster is a class that owns its maps privately
 * (docs/architecture/backend-runtime.md). The
 * backend constructs one in `index.ts` and passes it as
 * `CommandContext.runtime`; command fixtures build a fresh one per context, so
 * two backends in one process never share state.
 *
 * Always reach it through the context at call time. Destructuring it at module
 * load would freeze one instance's state into every later caller.
 */
export class BackendRuntime {
  readonly tabLaunchShutdown = new AbortController();
  /** The `gh` this backend runs: its toolchain's pin, or the latest channel's release. */
  readonly gitHubCli = new GitHubCliSelection();
  /** Whether github.com still takes the stored credential, with the last answer. */
  readonly gitHubSignIn = new GitHubSignInCheck();
  readonly diffStats: DiffStatsTracking;
  readonly terminals: TerminalRuntime;
  readonly localServers: LocalServerRuntime;
  readonly environments: EnvironmentOperations;
  readonly prMonitor: PrMonitorRuntime;
  /** claude-tmux sessions, interactive panes, Claude state polls and the orphan sweep. */
  readonly tmux: TmuxRuntime;
  /** Account mutations, sign-ins, usage caches and container login state; see AgentAccountsRuntime. */
  readonly accounts: AgentAccountsRuntime;
  /** The short-lived `docker ps` snapshot shared by status reads. */
  readonly containerStates = new DockerContainerStateCache();
  /** This machine's Docker availability, relayed in node summaries. */
  readonly dockerAvailability: DockerAvailabilityCache;
  /** This backend's container usage sample (owner-filtered, so not host-wide). */
  readonly containerUsage = new ContainerUsageSampler();
  /** The `docker events` OOM follower, started by the backend once it knows its owner. */
  readonly containerOom: ContainerOomEvents;
  private readonly lifecycleListeners = new Set<ContainerLifecycleListener>();
  /** `docker logs -f` followers behind the log subscriptions. */
  readonly containerLogs: ContainerLogService;
  /** Reviewed Docker cleanup selection tokens. */
  readonly dockerCleanupGrants = new DockerCleanupGrants();
  /** GitHub and Linear write serialisation. */
  readonly integrationLocks = new IntegrationLocks();
  /** The `merged` label owed to Linear issues whose build's pull request merged, and its retries. */
  readonly linearMergedLabels: LinearMergedLabels;
  /** Completion comments of Linear-sourced builds still to be posted, and their retries. */
  readonly linearCompletionComments: LinearCompletionComments;
  /** Completion comments of GitHub-issue builds still to be posted, and their retries. */
  readonly githubCompletionComments: GitHubCompletionComments;
  /** Feature-build ticket resolutions and title refinements in flight. */
  readonly featureBuilds = new FeatureBuildTasks();
  /** Public API operation reconciliations in flight. */
  readonly publicApi = new PublicApiReconciliations();
  /** Coordinator receipt attempts and AGENTS.md pull request runs in flight. */
  readonly coordinatorRequests = new CoordinatorRequestFlights();
  /**
   * Backend change tracking (docs/architecture/change-tracking.md). Attached
   * by the backend once storage exists; absent in lightweight command
   * fixtures, where the `changes_*` commands report it unavailable.
   */
  changeTracking: ChangeTrackingService | null = null;
  /**
   * Live logging settings (docs/architecture/logging.md). Attached by the backend
   * once storage exists; absent in lightweight command fixtures.
   */
  logPolicy: LogPolicyService | null = null;

  constructor(options: BackendRuntimeOptions) {
    this.diffStats = new DiffStatsTracking({
      github: options.gitHubConfig && { storage: options.gitHubConfig, gitHubCli: this.gitHubCli },
      emit: options.emit,
      onScanEvent: (event) => this.changeTracking?.onDiffScanEvent(event),
      worktreeSignal: options.worktreeSignal,
      ...(options.containerTreeMaxAgeMs
        ? { containerTreeMaxAgeMs: options.containerTreeMaxAgeMs }
        : {}),
    });
    this.terminals = new TerminalRuntime(options.terminals);
    this.localServers = new LocalServerRuntime(options.localServers);
    this.environments = new EnvironmentOperations();
    this.dockerAvailability = new DockerAvailabilityCache(options.dockerAvailability);
    this.linearMergedLabels = new LinearMergedLabels(options.linearMergedLabels);
    this.linearCompletionComments = new LinearCompletionComments(
      this.integrationLocks,
      options.linearCompletionComments,
    );
    this.githubCompletionComments = new GitHubCompletionComments(
      this.integrationLocks,
      options.githubCompletionComments,
    );
    this.prMonitor = new PrMonitorRuntime({
      ...options.prMonitor,
      gitHubCli: this.gitHubCli,
      mergeObserver: this.linearMergedLabels,
    });
    this.tmux = new TmuxRuntime(options.tmux);
    this.accounts = new AgentAccountsRuntime(options.accounts);
    this.containerOom = new ContainerOomEvents(
      options.containerOom?.spawn,
      (containerId, action) => {
        this.containerStates.invalidate();
        for (const listener of Array.from(this.lifecycleListeners)) listener(containerId, action);
      },
    );
    this.containerLogs = new ContainerLogService(
      options.containerLogs?.spawn,
      options.containerLogs?.now,
    );
  }

  /**
   * Container start and end events from the `docker events` follower, after
   * the state snapshot is invalidated. Listeners must not throw.
   */
  onContainerLifecycle(listener: ContainerLifecycleListener): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
    };
  }

  attachChangeTracking(service: ChangeTrackingService): void {
    this.changeTracking = service;
  }

  /**
   * Releases everything the runtime owns synchronously; called once on backend
   * shutdown. Owned local servers are terminated by the backend's awaited
   * shutdown through `localServers.shutdown()`, after lifecycle work drains.
   * tmux sessions outlive the backend; only this backend's poll and pane
   * timers stop. The OOM and log followers are observers: stopping them never
   * touches a container.
   */
  shutdown(): void {
    this.accounts.hostLogins.shutdown();
    // Its `gh auth login` child would outlive the backend, waiting for approval.
    this.localServers.gitHubCliLogin.cancel();
    this.tabLaunchShutdown.abort();
    this.diffStats.shutdown();
    this.changeTracking?.shutdown();
    this.terminals.shutdown();
    this.prMonitor.shutdown();
    this.linearMergedLabels.shutdown();
    this.linearCompletionComments.shutdown();
    this.githubCompletionComments.shutdown();
    this.tmux.shutdown();
    this.containerOom.stop();
    this.containerLogs.shutdown();
  }
}
