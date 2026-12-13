/**
 * Graph runs: launch from a compiled plan, read, cancel, pause and resume,
 * driven by the keyed `graph-run` supervisor (plan P2.2, P2.3).
 *
 * The run record is the authority (invariant 1). Every pass reads its run
 * from storage under the run's lock and saves with compare-and-swap; nothing
 * a pass needs lives only in memory except observation timing, which a
 * restart rebuilds (every admitted activation is recovered once). The view,
 * the CLI and the coordinator rehydrate from the stored record; closing a
 * view never cancels a run.
 *
 * Bounded: one key per run with an obligation (`maxKeys` of the supervisor),
 * at most 8 passes at once sharing the `workflow-provider` admission pool,
 * per-run limits from the plan, the 200 live-activation cap and the record's
 * own bounds (item 201). Logs carry run ids, codes and counts only.
 *
 * Launch surfaces (item 214) compile a template against the launch
 * environment, resolve role bindings and parameters, and call {@link
 * GraphRunService.create}. Executors for each node kind (204–208) register on
 * {@link GraphRunService.executors}. Restart and code rewind (item 210) are
 * {@link GraphRunService.restart}, {@link GraphRunService.previewCodeRewind}
 * and {@link GraphRunService.rewindCode} (`run-rewind.ts`).
 */
import { randomUUID } from "node:crypto";
import type { CompiledGraphPlan } from "@orkestrator/protocol/graphs/compile";
import { GRAPH_LAUNCH_BOUNDS } from "@orkestrator/protocol/graphs/launch";
import {
  GRAPH_RUN_FORMAT,
  GRAPH_RUN_FORMAT_VERSION,
  GRAPH_RUN_INPUT_PRODUCER,
  graphNodeBranches,
  graphNodeItemsAxis,
  type GraphFanOutItem,
  isGraphRunTerminal,
  replaceGraphActivation,
  type GraphRun,
  type GraphRunBindings,
  type GraphRunLaunchInfo,
  type GraphRunTemplateRef,
  type NodeActivation,
} from "@orkestrator/protocol/graphs/run";
import type { GraphMockRunOptions } from "@orkestrator/protocol/graphs/mock";
import { GraphTypeLibrary, validateGraphArtifactValue } from "@orkestrator/protocol/graphs/types";
import type { GraphArtifactStore } from "./artifacts.js";
import type { GraphBranchWorktreeJanitor } from "./branch-worktrees.js";
import { GraphStorageError, isGraphStorageError } from "./run-errors.js";
import { GraphNodeExecutorRegistry } from "./run-executors.js";
import {
  GRAPH_RUN_HUMAN_WAIT_MS,
  GRAPH_RUN_OBSERVATION_MS,
  GRAPH_RUN_PROGRESS_MS,
  GraphRunMemory,
  GraphRunPassFencedError,
  graphRunLockedWorkspace,
  runGraphRunPass,
  type GraphRunPassDependencies,
  type GraphRunPassOptions,
  type GraphRunPassStats,
  type GraphRunProvisioner,
} from "./run-pass.js";
import { GraphWorkspaceLocks, graphRunWorkspaceHold } from "./run-scheduling.js";
import {
  GraphRunResultKeys,
  boundedGraphSummary,
  type GraphDiscoverySummary,
  createGraphRunSupervisor,
  discoverGraphRuns,
  graphRunObligation,
  graphRunTarget,
  type GraphRunObligation,
} from "./run-supervisor.js";
import { isGraphActivationAdmitted, transitionGraphRun } from "./run-transitions.js";
import { planGraphRunRetry, planGraphRunSkip } from "./run-user-actions.js";
import {
  GraphRunRewindError,
  GraphRunRewinds,
  graphRunPendingCodeRewind,
  type GraphRewindOptions,
} from "./run-rewind.js";
import type {
  GraphRunCodeRewindPreview,
  GraphRunRestartResult,
} from "@orkestrator/protocol/graphs/run-rewind";
import type { Environment } from "../models.js";
import type { EnvironmentGit } from "../workspace-code-rewind.js";
import { reviewFanoutConcurrency, type ReviewFanoutConcurrency } from "../review/index.js";
import type { ResourceChangeListener, GraphRunsStorage } from "../storage/index.js";
import type { GraphCardExpectation } from "../rich-interactions/index.js";
import {
  keyedSchedulingEnabled,
  type KeyedWorkflowOwner,
  type KeyedWorkflowServiceOptions,
  type KeyedWorkflowSupervisor,
  type WorkflowPass,
  type WorkflowReconcileReport,
  type WorkflowResultAcceptance,
  type WorkflowSupervisorStatus,
  type WorkflowWakeReason,
} from "../workflows/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("graph");

/** Runs whose latest pass counts are kept for diagnostics and the benchmark. */
const MAX_RETAINED_PASS_STATS = 256;

/** The item a launch check crosses an `items` axis with (item 401): only its roles matter. */
const GRAPH_LAUNCH_STAND_IN_ITEM: GraphFanOutItem = {
  key: "item.launch-check",
  index: 1,
  id: "launch-check",
  artifact: "0".repeat(64),
};

export type GraphRunServiceErrorCode =
  /** The `graph-run` domain is rolled back (`ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK`). */
  | "disabled"
  /** The launch request does not fit the plan (inputs, roles, parameters). */
  | "invalid-launch"
  | "not-found"
  /** The run's status does not allow the action. */
  | "invalid-state"
  /** A command's arguments are malformed (the run view's commands, item 211). */
  | "invalid-request";

export class GraphRunServiceError extends Error {
  constructor(
    readonly code: GraphRunServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GraphRunServiceError";
  }
}

/** What a launch surface hands over (item 214 builds it). */
export interface GraphRunLaunch {
  /** Defaults to a fresh UUID. */
  id?: string;
  projectId: string;
  /**
   * Absent: the run provisions its environment first (D7, `provisioning`),
   * except a mock run, which never provisions one and runs without it.
   */
  environmentId?: string;
  template: GraphRunTemplateRef;
  /** A plan compiled for this launch; frozen into the run. */
  plan: CompiledGraphPlan;
  roles: GraphRunBindings["roles"];
  /** Parameter values; missing ones take the plan's defaults. */
  params?: GraphRunBindings["params"];
  /** Run input values by name, stored as `$input` value artifacts. */
  inputs?: Record<string, unknown>;
  /** A mock run (item 213): mock executors only, no sessions, no side effects. */
  mock?: boolean;
  /** Who launched it and how (item 214): ids only. */
  launch?: GraphRunLaunchInfo;
  /** Mock runs only: the effective pins and step delay, frozen on the run. */
  mockOptions?: GraphMockRunOptions;
}

export interface GraphRunServiceOptions extends KeyedWorkflowServiceOptions {
  /** Stores and verifies run inputs and node outputs. */
  artifacts: GraphArtifactStore;
  executors?: GraphNodeExecutorRegistry;
  /** Creates the environment of a run launched without one (207/214). */
  provisioner?: GraphRunProvisioner | null;
  /** Per-pass executor-call caps; defaults 4 starting, 8 observing, 4 per provider. */
  concurrency?: Partial<ReviewFanoutConcurrency>;
  observationIntervalMs?: number;
  progressIntervalMs?: number;
  /** Git in a run's worktree, for code rewinds (item 210); absent: unavailable. */
  environmentGit?: EnvironmentGit;
  /**
   * Holds a run's environment exclusively while a code rewind's reset commits
   * and refuses while another workflow may write to it (item 210).
   */
  codeRewindReservation?: <T>(run: GraphRun, operation: () => Promise<T>) => Promise<T>;
  /**
   * Removes isolated branch worktrees their activations no longer need, and
   * a finished run's branches (item 403, `branch-worktrees.ts`). Runs
   * under the run's lock after each saved record.
   */
  branchWorktrees?: Pick<GraphBranchWorktreeJanitor, "wants" | "reconcile">;
  /**
   * What Build Pipelines and bespoke Multi Reviews hold on a run's workspace
   * (D3 across engines, `workspace-writers.ts`); absent: not consulted.
   */
  externalWorkspace?: GraphRunPassDependencies["externalWorkspace"];
  /** False: no supervisor; callers drive passes with `advanceNow` (tests). */
  autoAdvance?: boolean;
  /**
   * Finished runs kept per environment (invariant 6); default
   * `GRAPH_LAUNCH_BOUNDS.maxFinishedRunsPerEnvironment` (100).
   */
  runHistoryPerEnvironment?: number;
  clock?: () => Date;
}

type GraphRunStorage = {
  graphRuns: GraphRunsStorage;
  addResourceChangeListener?(listener: ResourceChangeListener): () => void;
  /** A run's environment, for its pull request state (restart refusals). */
  getEnvironment?(id: string): Promise<Environment | null>;
};

function launchError(message: string): GraphRunServiceError {
  return new GraphRunServiceError("invalid-launch", message);
}

export class GraphRunService implements KeyedWorkflowOwner {
  readonly executors: GraphNodeExecutorRegistry;
  /** Whether the `graph-run` domain is enabled (not rolled back). */
  readonly enabled: boolean;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly memories = new Map<string, GraphRunMemory>();
  private readonly workspaceLocks = new GraphWorkspaceLocks();
  private readonly resultKeys = new GraphRunResultKeys();
  private readonly passDeps: GraphRunPassDependencies;
  private supervisor: KeyedWorkflowSupervisor<GraphRunObligation> | null = null;
  private unsubscribeStorage: (() => void) | null = null;
  private stopController = new AbortController();
  private stopped = false;
  /** Startup recovery seeded every stored run's workspace holds. */
  private workspaceSeeded = false;
  private discoverySummary?: GraphDiscoverySummary;
  /** Runs a pass has touched since start; recovery seeding never overwrites them. */
  private readonly passed = new Set<string>();
  /**
   * Runs whose pass is executing now. Only a pass reserves workspace before
   * saving, so only these hold a newer view than the store; any other locked
   * operation (cleanup, a command) leaves discovery's stored view authoritative.
   */
  private readonly passing = new Set<string>();
  /** Counts of the latest pass per run (the efficiency benchmark reads them). */
  private readonly lastStats = new Map<string, GraphRunPassStats>();
  /** Restarts and code rewinds (item 210). */
  private readonly rewinds: GraphRunRewinds;
  /** Run-history prunes in flight, per environment; `again` reruns once after. */
  private readonly pruning = new Map<string, { done: Promise<string[]>; again: boolean }>();

  constructor(
    private readonly storage: GraphRunStorage,
    private readonly options: GraphRunServiceOptions,
  ) {
    this.executors = options.executors ?? new GraphNodeExecutorRegistry();
    this.enabled = options.keyedScheduling ?? keyedSchedulingEnabled("graph-run");
    const schedulerNow = options.schedulerClock?.now ?? (() => performance.now());
    this.passDeps = {
      storage: storage.graphRuns,
      artifacts: options.artifacts,
      executors: this.executors,
      locks: this.workspaceLocks,
      workspaceKnown: () => this.workspaceSeeded,
      provisioner: options.provisioner ?? null,
      concurrency: reviewFanoutConcurrency(options.concurrency),
      observationIntervalMs: options.observationIntervalMs ?? GRAPH_RUN_OBSERVATION_MS,
      progressIntervalMs: options.progressIntervalMs ?? GRAPH_RUN_PROGRESS_MS,
      monotonic: schedulerNow,
      clock: options.clock ?? (() => new Date()),
      memory: (runId) => this.memory(runId),
      wake: (runId) => this.wake(runId, "explicit"),
      // A released lock lets another run's ready work in: wake the runs that may have some.
      released: (environmentId) =>
        this.supervisor?.wakeTarget(
          environmentId,
          "explicit",
          (obligation) => obligation === "advance" || obligation === "observe",
        ),
      prepare: (run) => this.finishPendingCodeRewind(run),
      ...(options.externalWorkspace ? { externalWorkspace: options.externalWorkspace } : {}),
    };
    this.rewinds = new GraphRunRewinds({
      storage: storage.graphRuns,
      artifacts: options.artifacts,
      executors: this.executors,
      clock: this.passDeps.clock,
      locked: (runId, operation) => this.withLock(runId, operation),
      signal: () => this.stopController.signal,
      wake: (runId) => this.wake(runId, "explicit"),
      ...(storage.getEnvironment
        ? { environment: (id: string) => storage.getEnvironment!(id) }
        : {}),
      ...(options.environmentGit ? { git: options.environmentGit } : {}),
      ...(options.codeRewindReservation ? { reserve: options.codeRewindReservation } : {}),
    });
  }

  // ------------------------------------------------------------ lifecycle

  /**
   * Starts the keyed driver. Non-blocking: the first discovery runs on the
   * scheduler, recovers every run with an obligation and seeds the workspace
   * locks. Disabled (rolled back) or `autoAdvance: false`: nothing runs.
   */
  async init(): Promise<void> {
    this.stopped = false;
    this.stopController = new AbortController();
    if (!this.enabled || this.options.autoAdvance === false || this.supervisor) {
      // Driven by hand: there is no recovery pass to wait for.
      if (this.options.autoAdvance === false) this.workspaceSeeded = true;
      return;
    }
    this.workspaceSeeded = false;
    this.discoverySummary = undefined;
    this.supervisor = createGraphRunSupervisor({
      discover: () => this.discover(),
      advance: (pass) => this.advancePass(pass),
      nextDelayMs: (key) => this.memories.get(key)?.nextDelayMs,
      progressIntervalMs: this.passDeps.progressIntervalMs,
      ...(this.options.discoveryIntervalMs !== undefined
        ? { discoveryIntervalMs: this.options.discoveryIntervalMs }
        : {}),
      admission: this.options.workflowAdmission ?? null,
      ...(this.options.schedulerClock ? { schedulerClock: this.options.schedulerClock } : {}),
    });
    this.unsubscribeStorage =
      this.storage.addResourceChangeListener?.((change) => {
        if (change.resource === "graph-run" && change.deleted) this.forgetRun(change.id);
      }) ?? null;
    this.supervisor.start();
  }

  /** Stops scheduling, aborts executor calls in flight and waits for running passes. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    this.supervisor?.stop();
    this.supervisor = null;
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    this.stopController.abort();
    while (this.locks.size > 0 || this.pruning.size > 0) {
      await Promise.allSettled([
        ...this.locks.values(),
        ...Array.from(this.pruning.values(), (entry) => entry.done),
      ]);
    }
  }

  private async discover() {
    const previous = this.discoverySummary;
    this.discoverySummary = undefined;
    const { runs, full, stamp, unresolved, complete } =
      this.storage.graphRuns.readGraphRunDiscovery(previous);
    if (!complete) log.warn("discovery.store-unreadable", {});
    const finished = new Map<string, number>();
    const overLimit = full ? new Set<string>() : previous!.overLimit;
    const ids = new Set<string>();
    const active = new Set<string>();
    const locked = new Set(this.locks.keys());
    const result = discoverGraphRuns(runs, (run) => {
      if (isGraphRunTerminal(run.status)) {
        if (full && run.environmentId !== undefined) {
          finished.set(run.environmentId, (finished.get(run.environmentId) ?? 0) + 1);
        }
        this.scheduleBranchCleanup(run, ids);
        return;
      }
      active.add(run.id);
      ids.add(run.id);
      this.scheduleBranchCleanup(run);
      this.resultKeys.note(run);
      // A pass can reserve workspace before saving. Never overwrite that
      // reservation with an older stored view.
      if (!this.passed.has(run.id) && !this.passing.has(run.id)) {
        this.workspaceLocks.set(run.id, graphRunLockedWorkspace(run), graphRunWorkspaceHold(run));
      }
    });
    // Another writer may have completed or deleted a run without a wake.
    // Only a confirmed absence releases: a record this build cannot read, or
    // a store it cannot assemble, may still belong to a live run.
    const keep = (id: string) =>
      !complete || active.has(id) || unresolved.has(id) || locked.has(id) || this.passed.has(id);
    this.workspaceLocks.retain(keep);
    this.resultKeys.retain(keep);
    for (const id of Array.from(this.memories.keys())) {
      if (!keep(id)) this.memories.delete(id);
    }
    this.workspaceSeeded = true;
    this.passed.clear();
    for (const [environmentId, count] of finished) {
      if (count > this.historyLimit()) overLimit.add(environmentId);
    }
    // A failed prune, or one that spared a run still owed cleanup, leaves the
    // revision unchanged. Retry until a new scan establishes that the
    // environment is back within its limit.
    for (const environmentId of overLimit) this.schedulePrune(environmentId);
    if (stamp !== null) this.discoverySummary = boundedGraphSummary({ stamp, ids, overLimit });
    return result;
  }

  // ------------------------------------------------------------ run history

  private historyLimit(): number {
    return (
      this.options.runHistoryPerEnvironment ?? GRAPH_LAUNCH_BOUNDS.maxFinishedRunsPerEnvironment
    );
  }

  /**
   * Deletes the environment's oldest finished runs beyond the history bound
   * (invariant 6), with their artifacts, effects and transcripts; running,
   * waiting and paused runs are never touched. Calls for one environment
   * share one prune, and a call while one runs makes it run once more.
   * Returns the ids the prune this call joined removed.
   */
  pruneRunHistory(environmentId: string): Promise<string[]> {
    const pending = this.pruning.get(environmentId);
    if (pending) {
      pending.again = true;
      return pending.done;
    }
    const entry = { done: Promise.resolve<string[]>([]), again: false };
    // A run still owed branch cleanup outlives the bound: its record is
    // what the cleanup retry reads. Discovery keeps retrying the prune.
    const janitor = this.options.branchWorktrees;
    const options = janitor ? { retain: (run: GraphRun) => janitor.wants(run) } : {};
    entry.done = (async () => {
      const removed: string[] = [];
      do {
        entry.again = false;
        removed.push(
          ...(await this.storage.graphRuns.pruneFinishedGraphRuns(
            environmentId,
            this.historyLimit(),
            options,
          )),
        );
      } while (entry.again && !this.stopped);
      if (removed.length > 0) {
        // Their sealed reference files live in the workspace (best effort).
        const files = await this.options.artifacts.removeRunFiles(environmentId, removed);
        log.info("history.pruned", {
          environmentId,
          removed: removed.length,
          limit: this.historyLimit(),
          artifactDirectoriesLeft: files.failed,
        });
      }
      return removed;
    })().finally(() => {
      if (this.pruning.get(environmentId) === entry) this.pruning.delete(environmentId);
    });
    this.pruning.set(environmentId, entry);
    return entry.done;
  }

  /** Prunes in the background after a run of the environment finished; never rejects. */
  private schedulePrune(environmentId: string | undefined): void {
    if (environmentId === undefined || this.stopped) return;
    void this.pruneRunHistory(environmentId).catch((error: unknown) => {
      const code = error instanceof GraphStorageError ? error.code : "error";
      log.warn("history.prune-failed", {
        environmentId,
        code,
        error: formatLogError(error, { message: false }),
      });
    });
  }

  /** After a save: a run that is now finished may push its environment past the history bound. */
  private afterSave(run: GraphRun): void {
    this.noteRecord(run);
    if (isGraphRunTerminal(run.status)) this.schedulePrune(run.environmentId);
  }

  // ------------------------------------------------------------ KeyedWorkflowOwner

  /**
   * Scoped wakeup for an environment's runs. `result-accepted` is ignored
   * here: {@link resultAccepted} wakes exactly the owning run.
   */
  wakeEnvironment(environmentId: string, reason: WorkflowWakeReason): void {
    if (reason === "result-accepted") return;
    this.supervisor?.wakeTarget(environmentId, reason);
  }

  schedulingStatus(): WorkflowSupervisorStatus | null {
    return this.supervisor?.status() ?? null;
  }

  async reconcileScheduling(): Promise<WorkflowReconcileReport | null> {
    return this.supervisor ? this.supervisor.reconcileNow() : null;
  }

  /** Wakes one run. */
  wake(runId: string, reason: WorkflowWakeReason = "explicit"): void {
    this.supervisor?.wake(runId, reason);
  }

  /**
   * Observes one activation at the run's next pass and wakes the run: a
   * human answer arrived (208), or an executor learned that its work moved.
   */
  requestObservation(runId: string, activationKey: string): void {
    this.memory(runId).flagged.add(activationKey);
    this.wake(runId, "explicit");
  }

  /**
   * A workflow result slot was accepted. Wakes only the run whose admitted
   * activation owns the slot, and marks that activation for observation.
   */
  resultAccepted(event: WorkflowResultAcceptance): void {
    // Graph activations open only `graph-output` slots: any other kind is
    // another workflow's result, and never costs a store read here.
    if (!this.supervisor || event.kind !== "graph-output") return;
    const owner = this.resultKeys.owner(event.resultKey);
    if (owner) {
      this.noteAcceptedResult(owner.runId, owner.activationKey);
      this.supervisor.wake(owner.runId, "result-accepted", event.environmentId);
      return;
    }
    // Not indexed (recorded by another process, or before this process saw
    // the run): look in the environment's stored runs.
    void this.storage.graphRuns
      .listGraphRuns(event.environmentId)
      .then((runs) => {
        for (const run of runs) {
          const found = GraphRunResultKeys.find(run, event.resultKey);
          if (!found) continue;
          this.resultKeys.note(run);
          this.noteAcceptedResult(found.runId, found.activationKey);
          this.supervisor?.wake(found.runId, "result-accepted", event.environmentId);
          return;
        }
      })
      .catch(() => undefined);
  }

  /**
   * Observes the activation at the run's next pass and, while it still
   * reports running, follows it at the settle cadence for one observation
   * interval: the turn that submitted the result ends silently (#2131).
   */
  private noteAcceptedResult(runId: string, activationKey: string): void {
    const memory = this.memory(runId);
    memory.flagged.add(activationKey);
    memory.settleUntil.set(
      activationKey,
      this.passDeps.monotonic() + this.passDeps.observationIntervalMs,
    );
  }

  // ------------------------------------------------------------ reads

  /**
   * The run and admitted activation whose current request owns a result slot
   * key, from the stored record (an activation's tools resolve their
   * activation this way; item 204). Null when no admitted activation of a run
   * in the environment owns it.
   */
  async activationForResultKey(
    environmentId: string,
    resultKey: string,
  ): Promise<{ run: GraphRun; activation: NodeActivation } | null> {
    const owner = this.resultKeys.owner(resultKey);
    const indexed = owner ? await this.storage.graphRuns.getGraphRun(owner.runId) : null;
    const candidates =
      indexed && GraphRunResultKeys.find(indexed, resultKey)
        ? [indexed]
        : await this.storage.graphRuns.listGraphRuns(environmentId);
    for (const run of candidates) {
      if (run.environmentId !== environmentId) continue;
      const found = GraphRunResultKeys.find(run, resultKey);
      if (!found) continue;
      const activation = run.activations.find((entry) => entry.key === found.activationKey);
      if (activation) return { run, activation };
    }
    return null;
  }

  async get(runId: string): Promise<GraphRun | null> {
    const run = await this.storage.graphRuns.getGraphRun(runId);
    if (run) this.noteRecord(run);
    return run;
  }

  async list(environmentId: string): Promise<GraphRun[]> {
    return this.storage.graphRuns.listGraphRuns(environmentId);
  }

  /**
   * What graph runs hold on an environment's checkout, for another engine
   * about to use it (D3 across engines). Null until startup recovery seeded
   * the lock table: the caller waits rather than guess.
   */
  workspaceHold(environmentId: string): { writers: number; readers: number } | null {
    if (!this.workspaceSeeded) return null;
    // An isolated branch already counts as a reader of the run's workspace.
    const hold = this.workspaceLocks.others(environmentId, "");
    return { writers: hold.writers, readers: hold.readers };
  }

  /** Counts of the latest pass over a run in this process (content-free). */
  passStats(runId: string): GraphRunPassStats | undefined {
    return this.lastStats.get(runId);
  }

  // ------------------------------------------------------------ commands

  /**
   * Creates a run from a compiled plan and its bindings, stores its inputs
   * and wakes it. Refuses a launch that does not fit the plan, and every
   * launch while the domain is rolled back.
   */
  async create(launch: GraphRunLaunch): Promise<GraphRun> {
    if (!this.enabled) {
      throw new GraphRunServiceError(
        "disabled",
        "Graph runs are disabled (ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK)",
      );
    }
    const plan = launch.plan;
    const inputs = this.checkLaunch(launch);
    const params = { ...launch.params };
    for (const parameter of plan.parameters) {
      if (params[parameter.key] === undefined && parameter.default !== undefined) {
        params[parameter.key] = parameter.default;
      }
    }
    if (launch.mockOptions !== undefined && !launch.mock) {
      throw launchError("Only a mock run takes mock options");
    }
    const id = launch.id ?? randomUUID();
    const at = this.passDeps.clock().toISOString();
    // A mock run never provisions an environment: without one it runs at once.
    const running = launch.environmentId !== undefined || launch.mock === true;
    const draft: GraphRun = {
      format: GRAPH_RUN_FORMAT,
      formatVersion: GRAPH_RUN_FORMAT_VERSION,
      id,
      projectId: launch.projectId,
      ...(launch.environmentId !== undefined ? { environmentId: launch.environmentId } : {}),
      template: { ...launch.template },
      plan,
      bindings: { roles: structuredClone(launch.roles), params, inputs: {} },
      ...(launch.launch ? { launch: structuredClone(launch.launch) } : {}),
      status: running ? "running" : "provisioning",
      mock: launch.mock ?? false,
      ...(launch.mock && launch.mockOptions
        ? { mockOptions: structuredClone(launch.mockOptions) }
        : {}),
      activations: [],
      rewinds: [],
      loopIterations: Object.fromEntries(plan.loops.map((loop) => [loop.id, 1])),
      usage: { agentSessions: 0, tokens: 0 },
      revision: 0,
      createdAt: at,
      updatedAt: at,
      ...(running ? { startedAt: at } : {}),
    };
    const created = await this.withLock(id, async () => {
      let run = await this.storage.graphRuns.createGraphRun(draft);
      if (inputs.length === 0) return run;
      const ids: Record<string, string> = {};
      try {
        for (const input of inputs) {
          const artifact = await this.options.artifacts.putValue({
            runId: id,
            type: input.type,
            producer: {
              nodeId: GRAPH_RUN_INPUT_PRODUCER,
              activation: GRAPH_RUN_INPUT_PRODUCER,
              port: input.name,
            },
            value: input.value,
          });
          ids[input.name] = artifact.id;
        }
      } catch (error) {
        const code = isGraphStorageError(error) ? error.code : "invalid-artifact";
        run = await this.storage.graphRuns.saveGraphRun(
          transitionGraphRun(run, "failed", this.passDeps.clock().toISOString(), {
            error: `A run input was refused (${code})`,
            cause: "system-error",
          }),
          run.revision,
        );
        this.afterSave(run);
        throw launchError(`A run input was refused (${code})`);
      }
      return this.storage.graphRuns.saveGraphRun(
        { ...run, bindings: { ...run.bindings, inputs: ids } },
        run.revision,
      );
    });
    this.noteRecord(created);
    this.wake(created.id, "start");
    return created;
  }

  /** Validates a launch against its plan; returns the inputs to store. */
  private checkLaunch(launch: GraphRunLaunch): { name: string; type: string; value: unknown }[] {
    const plan = launch.plan;
    const library = new GraphTypeLibrary(plan.types);
    const given = launch.inputs ?? {};
    const declared = new Set(plan.inputs.map((input) => input.name));
    for (const name of Object.keys(given)) {
      if (!declared.has(name)) throw launchError(`The plan has no run input ${name}`);
    }
    const inputs: { name: string; type: string; value: unknown }[] = [];
    for (const input of plan.inputs) {
      if (!(input.name in given)) {
        // A run that creates its environment stores its empty `workspace@1`
        // inputs from that environment's HEAD once it exists (item 214).
        const deferred = launch.environmentId === undefined && input.type === "workspace@1";
        if (input.required && !deferred) {
          throw launchError(`The run input ${input.name} is required`);
        }
        continue;
      }
      const resolution = library.resolve(input.type);
      if (!resolution.ok || resolution.type.kind !== "named") {
        throw launchError(`The run input ${input.name} has a type the plan does not resolve`);
      }
      const definition = resolution.type.definition;
      if (definition.storage !== "value") {
        throw launchError(`The run input ${input.name} needs a reference artifact`);
      }
      const issues = validateGraphArtifactValue(definition, given[input.name]);
      if (issues.length > 0) {
        throw launchError(
          `The run input ${input.name} fails its type: ${issues
            .slice(0, 4)
            .map((issue) => `${issue.path}:${issue.code}`)
            .join(", ")}`,
        );
      }
      inputs.push({ name: input.name, type: input.type, value: given[input.name] });
    }
    for (const node of plan.nodes) {
      if (node.kind !== "agent") continue;
      let branches;
      try {
        // An `items` axis expands at run time (item 401); one stand-in item
        // checks the roles its other axes run on.
        branches = graphNodeBranches(
          node,
          launch.roles,
          graphNodeItemsAxis(node) ? [GRAPH_LAUNCH_STAND_IN_ITEM] : undefined,
        );
      } catch (error) {
        throw launchError(error instanceof Error ? error.message : "Unsupported replication");
      }
      const roles = branches ? branches.map((branch) => branch.role) : [node.role];
      for (const role of roles) {
        if (launch.roles[role] === undefined) throw launchError(`The role ${role} is not bound`);
      }
      if (branches && branches.length === 0 && node.fanOut.min > 0) {
        throw launchError(`The node ${node.id} has no branches to run`);
      }
    }
    return inputs;
  }

  private checkCardExpectation(current: GraphRun, expected?: GraphCardExpectation): void {
    if (!expected) return;
    if (current.environmentId !== expected.environmentId)
      throw new GraphRunServiceError("invalid-state", "The run belongs to another environment");
    if (current.revision !== expected.revision)
      throw new GraphRunServiceError(
        "invalid-state",
        "The run advanced; refresh the card before acting",
      );
    if (
      !current.activations.some(
        (activation) =>
          activation.key === expected.activationKey && activation.nodeId === expected.nodeId,
      )
    )
      throw new GraphRunServiceError(
        "invalid-state",
        "The selected graph activation is unavailable",
      );
  }

  /** Requests cancellation: admitted work is stopped by its executors on the next pass. */
  async cancel(runId: string, expected?: GraphCardExpectation): Promise<GraphRun> {
    const run = await this.mutate(runId, (current, at) => {
      this.checkCardExpectation(current, expected);
      if (isGraphRunTerminal(current.status) || current.status === "cancelling") return null;
      return transitionGraphRun(current, "cancelling", at);
    });
    this.wake(runId, "cancel");
    // Rolled back: no driver will pass over it, so stop it now.
    if (!this.supervisor && this.enabled === false) await this.advanceNow(runId);
    return run;
  }

  /** Stops admitting new work; admitted activations keep being observed until they settle. */
  async pause(runId: string): Promise<GraphRun> {
    return this.mutate(runId, (current, at) => {
      if (current.status === "paused") return null;
      if (current.status !== "running" && current.status !== "waiting") {
        throw new GraphRunServiceError("invalid-state", `A ${current.status} run cannot be paused`);
      }
      return transitionGraphRun(current, "paused", at);
    });
  }

  async resume(runId: string): Promise<GraphRun> {
    const run = await this.mutate(runId, (current, at) => {
      if (current.status !== "paused") {
        if (current.status === "running" || current.status === "waiting") return null;
        throw new GraphRunServiceError(
          "invalid-state",
          `A ${current.status} run cannot be resumed`,
        );
      }
      return transitionGraphRun(current, "running", at);
    });
    this.wake(runId, "resume");
    return run;
  }

  /**
   * Reruns one failed node position as a new attempt (item 211; see
   * `run-user-actions.ts`): a `restart` rewind the user requested,
   * saved with its artifact marks in one transaction, then the run is woken.
   */
  async retry(
    runId: string,
    activationKey: string,
    expected?: GraphCardExpectation,
  ): Promise<GraphRun> {
    const artifacts = await this.options.artifacts.list(runId);
    const run = await this.withLock(runId, async () => {
      const current = await this.storage.graphRuns.getGraphRun(runId);
      if (!current) throw new GraphRunServiceError("not-found", "The graph run does not exist");
      this.checkCardExpectation(current, expected);
      if (expected && expected.activationKey !== activationKey)
        throw new GraphRunServiceError("invalid-state", "The selected graph activation changed");
      const planned = planGraphRunRetry(current, artifacts, activationKey, {
        rewindId: randomUUID(),
        at: this.passDeps.clock().toISOString(),
      });
      if (!planned.ok) throw new GraphRunServiceError(planned.code, planned.message);
      return this.storage.graphRuns.saveGraphRun(planned.run, current.revision, {
        supersede: {
          rewindId: planned.rewind.id,
          artifactIds: planned.rewind.superseded.artifacts,
        },
      });
    });
    this.noteRecord(run);
    this.wake(runId, "explicit");
    return run;
  }

  /** Settles a `waiting` or `ready` activation as `skipped` (item 211) and wakes the run. */
  async skip(runId: string, activationKey: string): Promise<GraphRun> {
    const run = await this.mutate(runId, (current, at) => {
      const planned = planGraphRunSkip(current, activationKey, at);
      if (!planned.ok) throw new GraphRunServiceError(planned.code, planned.message);
      return planned.run;
    });
    this.wake(runId, "explicit");
    return run;
  }

  /**
   * A locked read-modify-write of one admitted activation from outside a pass:
   * an agent's `ask_human` question and its answer (item 204; 208 shares the
   * answer path). `change` returns the next activation, or null for nothing to
   * do; it may not move the activation's state, outputs or identity, and an
   * activation that is no longer admitted is refused. The run is then woken to
   * observe the activation. Returns the stored activation.
   */
  async updateActivation(
    runId: string,
    activationKey: string,
    change: (activation: NodeActivation, run: GraphRun) => NodeActivation | null,
  ): Promise<NodeActivation> {
    let updated: NodeActivation | undefined;
    await this.mutate(runId, (current) => {
      const activation = current.activations.find((entry) => entry.key === activationKey);
      if (!activation) {
        throw new GraphRunServiceError("not-found", "The run has no such activation");
      }
      if (!isGraphActivationAdmitted(activation.state)) {
        throw new GraphRunServiceError(
          "invalid-state",
          `A ${activation.state} activation cannot be changed`,
        );
      }
      const next = change(activation, current);
      if (!next) {
        updated = activation;
        return null;
      }
      if (
        next.key !== activation.key ||
        next.state !== activation.state ||
        JSON.stringify(next.outputs) !== JSON.stringify(activation.outputs)
      ) {
        throw new GraphRunServiceError(
          "invalid-state",
          "Only a pass moves an activation or records its outputs",
        );
      }
      const replaced = replaceGraphActivation(current, activationKey, () => next);
      if (!replaced.ok) throw new GraphRunServiceError("invalid-state", replaced.message);
      updated = next;
      return replaced.run;
    });
    this.requestObservation(runId, activationKey);
    return updated!;
  }

  /**
   * Restarts one activation (item 210): it, everything that depended on it
   * and their artifacts are superseded, and the next pass reruns it with the
   * same inputs as a new attempt. A finished run reopens. A repeated request
   * is a no-op; see `run-rewind.ts` for every rule. Throws a
   * `GraphRunRewindError`.
   */
  async restart(
    runId: string,
    activationKey: string,
    options: GraphRewindOptions = {},
  ): Promise<GraphRunRestartResult> {
    this.requireEnabled();
    // A rerun re-verifies the sealed files it reads, as a bespoke restart does.
    this.options.artifacts.revokeFilePermits(runId);
    return this.afterRewind(await this.rewinds.restart(runId, activationKey, options));
  }

  /** What "Rewind code to here" on an activation would do, and why it cannot now (item 210). */
  async previewCodeRewind(
    runId: string,
    activationKey: string,
  ): Promise<GraphRunCodeRewindPreview> {
    return this.rewinds.previewCodeRewind(runId, activationKey);
  }

  /**
   * Resets the run's worktree to the activation's input commit and restarts
   * it (item 210). `expectedHead` is the HEAD the confirmed preview showed.
   */
  async rewindCode(
    runId: string,
    activationKey: string,
    expectedHead: string,
    options: GraphRewindOptions = {},
  ): Promise<GraphRunRestartResult> {
    this.requireEnabled();
    try {
      return this.afterRewind(
        await this.rewinds.rewindCode(runId, activationKey, expectedHead, options),
      );
    } catch (error) {
      // A journaled rewind whose reset did not finish is stored: schedule it,
      // so the next pass finishes the reset.
      const stored = await this.get(runId).catch(() => null);
      if (stored && graphRunPendingCodeRewind(stored)) this.wake(runId, "explicit");
      throw error;
    }
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new GraphRunRewindError(
        "unavailable",
        "Graph runs are disabled (ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK)",
      );
    }
  }

  private afterRewind(result: GraphRunRestartResult): GraphRunRestartResult {
    this.noteRecord(result.run);
    if (!result.repeated) {
      // Superseded activations hold nothing any more: let waiting work in.
      const environmentId = result.run.environmentId;
      const released = this.workspaceLocks.set(
        result.run.id,
        environmentId,
        graphRunWorkspaceHold(result.run),
      );
      if (released && environmentId) this.passDeps.released(environmentId, result.run.id);
      this.wake(result.run.id, "explicit");
    }
    return result;
  }

  /**
   * Before a pass: finishes a code rewind whose reset a crash interrupted,
   * before a running run plans again. Null (skip the pass; retried in 30 s)
   * while it cannot finish. A paused or stopping run passes as usual.
   */
  private async finishPendingCodeRewind(run: GraphRun): Promise<GraphRun | null> {
    if (!graphRunPendingCodeRewind(run)) return run;
    if (run.status !== "running" && run.status !== "waiting") return run;
    try {
      return await this.rewinds.finishPending(run, { strict: true });
    } catch (error) {
      const code = error instanceof GraphRunRewindError ? error.code : "error";
      log.warn("rewind.waiting", {
        runId: run.id,
        code,
        error: formatLogError(error, { message: false }),
      });
      this.memory(run.id).nextDelayMs = GRAPH_RUN_HUMAN_WAIT_MS;
      return null;
    }
  }

  /** Runs a pass now, under the run's lock (explicit commands, tests and benchmarks). */
  async advanceNow(runId: string): Promise<GraphRun | null> {
    return this.pass(runId, { signal: this.stopController.signal });
  }

  // ------------------------------------------------------------ internals

  private memory(runId: string): GraphRunMemory {
    let memory = this.memories.get(runId);
    if (!memory) {
      memory = new GraphRunMemory();
      this.memories.set(runId, memory);
    }
    return memory;
  }

  private forgetRun(runId: string): void {
    this.supervisor?.forget(runId);
    this.memories.delete(runId);
    this.resultKeys.forget(runId);
    this.workspaceLocks.release(runId);
    this.lastStats.delete(runId);
  }

  /**
   * Isolated branch cleanup after a saved record (item 403): under the run's
   * lock, against the stored record, so it never races a pass creating a
   * worktree. Failures are retried after the next save; never rejects.
   */
  private scheduleBranchCleanup(run: GraphRun, pending?: Set<string>): void {
    const janitor = this.options.branchWorktrees;
    if (!janitor || this.stopped || !janitor.wants(run)) return;
    pending?.add(run.id);
    const candidates = pending ? new WeakRef(pending) : undefined;
    const runId = run.id;
    void this.withLock(runId, async () => {
      if (this.stopped) return;
      const current = await this.storage.graphRuns.getGraphRun(runId);
      if (!current) return;
      await janitor.reconcile(current);
      // A stopped environment or a partial failure can resolve without
      // finishing. Only retire this sweep's candidate on confirmed success.
      if (candidates && isGraphRunTerminal(current.status) && !janitor.wants(current)) {
        candidates.deref()?.delete(runId);
      }
    }).catch((error: unknown) => {
      log.warn("worktree.cleanup-failed", {
        runId,
        error: formatLogError(error, { message: false }),
      });
    });
  }

  /** Keeps the keyed index, the result-key index and the locks current after a read or write. */
  private noteRecord(run: GraphRun): void {
    this.resultKeys.note(run);
    this.scheduleBranchCleanup(run);
    if (isGraphRunTerminal(run.status)) {
      this.memories.delete(run.id);
      this.workspaceLocks.release(run.id);
      this.supervisor?.note(run.id, null);
      return;
    }
    this.supervisor?.note(run.id, graphRunObligation(run), graphRunTarget(run));
  }

  private withLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(runId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.catch(() => undefined);
    this.locks.set(runId, tail);
    void tail.then(() => {
      if (this.locks.get(runId) === tail) this.locks.delete(runId);
    });
    return run;
  }

  /** A locked read-modify-write of one run; `change` returns null for "nothing to do". */
  private async mutate(
    runId: string,
    change: (run: GraphRun, at: string) => GraphRun | null,
  ): Promise<GraphRun> {
    const run = await this.withLock(runId, async () => {
      const current = await this.storage.graphRuns.getGraphRun(runId);
      if (!current) throw new GraphRunServiceError("not-found", "The graph run does not exist");
      const next = change(current, this.passDeps.clock().toISOString());
      if (!next) return current;
      return this.storage.graphRuns.saveGraphRun(next, current.revision);
    });
    this.afterSave(run);
    return run;
  }

  private async advancePass(pass: WorkflowPass<GraphRunObligation>): Promise<void> {
    if (this.stopped) return;
    await this.pass(pass.key, {
      signal: pass.signal,
      ...(pass.lease ? { lease: pass.lease } : {}),
      isCurrent: () => pass.isCurrent() && !this.stopped,
    });
  }

  private pass(runId: string, options: GraphRunPassOptions): Promise<GraphRun | null> {
    return this.withLock(runId, async () => {
      if (!this.workspaceSeeded) this.passed.add(runId);
      this.passing.add(runId);
      try {
        const { run, stats } = await runGraphRunPass(this.passDeps, runId, options);
        if (stats) {
          this.lastStats.delete(runId);
          this.lastStats.set(runId, stats);
          // Bounded: the oldest run's counts go first.
          if (this.lastStats.size > MAX_RETAINED_PASS_STATS) {
            this.lastStats.delete(this.lastStats.keys().next().value!);
          }
        }
        if (run) this.afterSave(run);
        else this.forgetRun(runId);
        return run;
      } catch (error) {
        return await this.passFailed(runId, error);
      } finally {
        this.passing.delete(runId);
      }
    });
  }

  /**
   * A pass that could not finish. A conflicting save or a fence leaves the
   * key on its cadence; an unreadable record is dropped from scheduling; a
   * record that reached a storage bound fails the run with that bound named.
   */
  private async passFailed(runId: string, error: unknown): Promise<GraphRun | null> {
    if (error instanceof GraphRunPassFencedError) return null;
    if (isGraphStorageError(error, "invalid-run") || isGraphStorageError(error, "newer-format")) {
      log.warn("run.unreadable", { runId, code: error.code });
      this.supervisor?.note(runId, null);
      return null;
    }
    if (isGraphStorageError(error, "run-not-found")) {
      this.forgetRun(runId);
      return null;
    }
    const code = error instanceof GraphStorageError ? error.code : "error";
    // A revision conflict carries the revisions as limit/actual, but it is a
    // lost race, not a bound: the next pass starts from the stored record.
    if (
      error instanceof GraphStorageError &&
      error.limit !== undefined &&
      error.code !== "revision-conflict"
    ) {
      const failed = await this.failOnBound(runId, error).catch(() => null);
      if (failed) return failed;
    }
    log.warn("run.pass-failed", { runId, code, error: formatLogError(error, { message: false }) });
    throw error;
  }

  private async failOnBound(runId: string, error: GraphStorageError): Promise<GraphRun | null> {
    const current = await this.storage.graphRuns.getGraphRun(runId);
    if (!current || isGraphRunTerminal(current.status) || current.status === "cancelling") {
      return current;
    }
    const admitted = current.activations.some((activation) =>
      isGraphActivationAdmitted(activation.state),
    );
    const next = transitionGraphRun(
      current,
      admitted ? "cancelling" : "failed",
      this.passDeps.clock().toISOString(),
      { error: `The run reached its ${error.code} bound`, cause: "budget-exceeded" },
    );
    const saved = await this.storage.graphRuns.saveGraphRun(next, current.revision);
    this.afterSave(saved);
    return saved;
  }
}
