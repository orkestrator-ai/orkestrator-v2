import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { isRecordedProcessAlive, processStartIdentity } from "../process-identity.js";
import type { OperationName } from "@orkestrator/protocol/public-api";
import type { Environment } from "../models.js";
import { isSetupReady } from "./actions-environments.js";
import type { PublicOperationRecord } from "./operation-ledger.js";
import { abandonedPromptTransfer, isPromptTransferExecuting } from "./prompt-transfer-executors.js";
import { PROJECT_REMOVE_EFFECTS, publicEnvironmentSummary } from "./summaries.js";
import type { OperationPatch, PublicActionContext } from "./types.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { recurringWorkMetrics } from "../recurring/index.js";

const log = createLogger("public-api");

/**
 * Backend-owned completion and recovery of public operations.
 *
 * Operations whose work outlives their request (environment setup, deletion,
 * prompt runs, exec workers) are advanced here from authoritative state —
 * storage, lifecycle records, dispatch journals — whether or not any client
 * is observing. After a backend restart, work that was in flight is settled
 * from positive evidence where it exists; otherwise it is marked
 * `interrupted` (or left `unknown` for prompts) and is never re-executed.
 */

export type ReconcileFunction = (
  record: PublicOperationRecord,
  context: PublicActionContext,
) => Promise<OperationPatch | null>;

const reconcilers = new Map<OperationName, ReconcileFunction>();

export function registerReconciler(action: OperationName, reconcile: ReconcileFunction): void {
  reconcilers.set(action, reconcile);
}

const STALE_ADMISSION_MS = 24 * 60 * 60 * 1000;

function interrupted(reason: string): OperationPatch {
  return { state: "interrupted", error: { code: "run-interrupted", message: reason } };
}

function fromPreviousGeneration(
  record: PublicOperationRecord,
  context: PublicActionContext,
): boolean {
  return record.generation !== context.generation;
}

async function environmentOf(
  record: PublicOperationRecord,
  context: PublicActionContext,
): Promise<Environment | null> {
  const id = record.resources.environmentId;
  return id ? context.command.storage.getEnvironment(id) : null;
}

/** Start/recreate: finished when setup is ready or failed. */
const reconcileStart: ReconcileFunction = async (record, context) => {
  const environment = await environmentOf(record, context);
  if (!environment) {
    return {
      state: "failed",
      error: { code: "not-found", message: "The environment was deleted before setup finished" },
    };
  }
  if (record.stage === "setup") {
    if (isSetupReady(environment)) {
      return {
        state: "succeeded",
        stage: "completed",
        result: {
          environmentId: environment.id,
          setup: environment.setupOverride ? "overridden" : "ready",
          environment: publicEnvironmentSummary(environment),
        },
      };
    }
    if (environment.setupPhase === "failed" || environment.status === "error") {
      return {
        state: "failed",
        error: {
          code: "setup-failed",
          message: environment.lifecycleError ?? "Environment setup failed",
        },
      };
    }
    // An explicit stop ended this setup; it cannot finish in this or any later
    // generation, and leaving it active would refuse every later start as busy.
    if (environment.status === "stopped") {
      return interrupted("The environment was stopped before setup finished; start it again");
    }
    if (fromPreviousGeneration(record, context) && environment.status !== "running") {
      return interrupted("The backend restarted during setup; start the environment again");
    }
    return null;
  }
  if (fromPreviousGeneration(record, context)) {
    if (isSetupReady(environment)) {
      return { state: "succeeded", stage: "completed", result: { environmentId: environment.id } };
    }
    return interrupted("The backend restarted while the environment was starting; start it again");
  }
  return null;
};

const reconcileStop: ReconcileFunction = async (record, context) => {
  if (!fromPreviousGeneration(record, context)) return null;
  const environment = await environmentOf(record, context);
  if (environment?.status === "stopped") {
    return { state: "succeeded", stage: "completed", result: { environmentId: environment.id } };
  }
  return interrupted("The backend restarted before the stop finished; stop the environment again");
};

const reconcileDelete: ReconcileFunction = async (record, context) => {
  const environment = await environmentOf(record, context);
  if (!environment) {
    return {
      state: "succeeded",
      stage: "completed",
      result: { environmentId: record.resources.environmentId ?? null },
    };
  }
  if (!fromPreviousGeneration(record, context)) return null;
  // The backend re-admits recorded deletions at startup; keep observing while
  // the environment still carries its deletion tombstone and that recovery
  // may still be running. A recovery that stopped with a recorded error and
  // is no longer in flight in this process has settled: leaving the record
  // active would hold every project removal busy behind it forever.
  if (environment.lifecycleOperation === "deleting" || environment.deletionRequestedAt) {
    if (
      environment.deletionError &&
      !context.command.runtime.environments.isDeleting(environment.id)
    )
      return interrupted("Cleanup stopped with an error; delete the environment again");
    return null;
  }
  return interrupted("The backend restarted before cleanup finished; delete the environment again");
};

const reconcileCreate: ReconcileFunction = async (record, context) => {
  if (!fromPreviousGeneration(record, context)) return null;
  const projectId = record.resources.projectId;
  const environment = projectId
    ? (await context.command.storage.getEnvironmentsByProject(projectId)).find(
        (candidate) => candidate.controlRequestId === `public:${record.requestKey}`,
      )
    : undefined;
  if (environment) {
    return {
      state: "succeeded",
      stage: "completed",
      resources: { environmentId: environment.id },
      result: { environment: publicEnvironmentSummary(environment) },
    };
  }
  return interrupted(
    "The backend restarted before the environment record was written; nothing was created",
  );
};

const reconcileGenericInFlight: ReconcileFunction = async (record, context) => {
  if (!fromPreviousGeneration(record, context)) return null;
  if (record.action === "session.steer" && record.dispatch?.recoverable === true) return null;
  return interrupted(
    "The backend restarted while this operation was in progress; its effect is not confirmed",
  );
};

/**
 * Removal, with or without cascade. A project that is gone was removed; one
 * that survives a restart has its removal fence lifted so it stays usable.
 * Environments a cascade already deleted stay deleted (each deletion has its
 * own durable cleanup ledger); the caller retries with a new request ID.
 */
const reconcileProjectRemove: ReconcileFunction = async (record, context) => {
  if (!fromPreviousGeneration(record, context)) return null;
  if (record.state === "admitted")
    return interrupted("Removal never started. Review the project again.");
  const projectId = record.resources.projectId ?? "";
  if (!(await context.command.storage.getProject(projectId))) {
    return {
      state: "succeeded",
      stage: "completed",
      result: { ...record.result, removed: projectId, effects: PROJECT_REMOVE_EFFECTS },
    };
  }
  await context.command.storage.releaseProjectRemovalFence(projectId, record.operationId);
  return {
    ...interrupted(
      "The backend restarted before the removal finished; the project was kept. Retry with a new request ID",
    ),
    ...(record.result ? { result: record.result } : {}),
  };
};

registerReconciler("environment.start", reconcileStart);
registerReconciler("environment.recreate", reconcileStart);
registerReconciler("environment.stop", reconcileStop);
registerReconciler("environment.delete", reconcileDelete);
registerReconciler("environment.create", reconcileCreate);
// A transfer from an earlier process, or one of this process whose executor
// returned without settling it (a stage write failed after admission), is
// settled for review. Neither repeats an interrupt.
registerReconciler("prompt.transfer", async (record, context) =>
  fromPreviousGeneration(record, context) || !isPromptTransferExecuting(record.requestKey)
    ? abandonedPromptTransfer(record.stage)
    : null,
);
registerReconciler("project.remove", reconcileProjectRemove);
for (const action of [
  "environment.fork",
  "environment.rename",
  "project.add",
  "project.create",
  "project.init",
  "project.update",
  "project.config.set",
  "environment.config.set",
  "session.config.set",
  "session.resume",
  "session.fork",
  "session.rewind",
  "session.branch",
  "session.steer",
  "session.stop",
  "session.interaction.resolve",
  "session.interaction.hold",
  "session.goal.pause",
  "session.goal.resume",
  "session.goal.clear",
  "run.discard",
  "run.cancel",
  "pr.close",
  "pr.reopen",
  "pr.ready",
  "pr.draft",
  "pr.comment",
  "pr.comment.edit",
  "pr.review",
  "pr.review.comment",
  "pr.thread.reply",
  "pr.thread.resolve",
  "pr.file.viewed",
  "pr.reviewers",
  "pr.label",
] as const) {
  registerReconciler(action, reconcileGenericInFlight);
}

/**
 * Request keys of settings saves this process has admitted (or is admitting)
 * and is still executing. Registered before admission, so a reader can never
 * see an admitted row of this process that is missing from the set while its
 * execution is still to come.
 */
const liveSettingsRequests = new Map<string, number>();

/** Mark a settings request as executing here; call the returned release when it settles. */
export function holdSettingsRequest(requestKey: string): () => void {
  liveSettingsRequests.set(requestKey, (liveSettingsRequests.get(requestKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (liveSettingsRequests.get(requestKey) ?? 1) - 1;
    if (count > 0) liveSettingsRequests.set(requestKey, count);
    else liveSettingsRequests.delete(requestKey);
  };
}

/**
 * A settings save this very process owns but no longer executes: its
 * progress write or its settlement failed. Nothing will settle it, and an
 * active row keeps its target busy, so settle it here.
 */
function abandonedSettingsSave(record: PublicOperationRecord): boolean {
  if (!record.scope.startsWith("settings:")) return false;
  const { ownerPid, ownerStart } = record.resolved ?? {};
  return (
    ownerPid === process.pid &&
    ownerStart === processStartIdentity(process.pid) &&
    !liveSettingsRequests.has(record.requestKey)
  );
}

async function settleAbandonedSettingsSave(
  record: PublicOperationRecord,
  context: PublicActionContext,
): Promise<PublicOperationRecord> {
  const updated = await context.command.storage.publicOperations.updatePublicOperation(
    record.operationId,
    (current) => {
      if (!["admitted", "running", "unknown"].includes(current.state)) return null;
      // An admitted row never started. A running one may have written its
      // fields, so its outcome is not established either way.
      return {
        ...current,
        ...(current.state === "admitted"
          ? {
              state: "failed",
              stage: "rejected",
              error: {
                code: "run-interrupted",
                message: "Admitted but never started; nothing was saved",
              },
            }
          : {
              state: "interrupted",
              error: {
                code: "run-interrupted",
                message: "The save stopped before its outcome was recorded; review saved values",
              },
            }),
        completedAt: new Date(context.now()).toISOString(),
      };
    },
  );
  return updated ?? record;
}

// Never infer that a previous owner's in-flight start or prompt is safe to repeat.
const reconcileWorkspaceLifecycle: ReconcileFunction = async (record, context) => {
  const previous = fromPreviousGeneration(record, context);
  const kind = record.resolved?.workspaceLifecycle;
  if (record.stage === "setup" || record.stage === "opening-agent") {
    const env = await environmentOf(record, context);
    if (env?.setupApprovalRequired && env.status === "running") return null;
    // A failed opening attempt that keeps `pendingAgentLaunch` is being
    // retried by the backend (launch-activity-reconciler); only an error with
    // no launch left pending is the final outcome.
    if (
      !env ||
      env.status === "stopped" ||
      env.status === "error" ||
      env.setupPhase === "failed" ||
      (record.resolved?.agent &&
        env.startupAgentSession?.status === "error" &&
        !env.pendingAgentLaunch)
    ) {
      const cause = !env
        ? "The environment no longer exists."
        : env.status === "stopped"
          ? "The environment was stopped before startup finished."
          : record.resolved?.agent && env.startupAgentSession?.status === "error"
            ? (env.startupAgentSession.error ?? "The opening agent did not start.")
            : (env.lifecycleError ?? "Setup did not finish.");
      return {
        state: "failed",
        error: {
          code: "operation-failed",
          message: `${cause} Review startup and setup before continuing.`,
        },
      };
    }
    if (isSetupReady(env)) {
      if (
        record.resolved?.agent &&
        (env.pendingAgentLaunch || env.startupAgentSession?.status === "starting")
      ) {
        if (previous)
          return interrupted("Review the opening session before sending another prompt.");
        return record.stage === "opening-agent" ? null : { stage: "opening-agent" };
      }
      return { state: "succeeded", stage: "completed", result: { environmentId: env.id } };
    }
    return previous ? interrupted("Review setup before continuing.") : null;
  }
  if (!previous) return null;
  if (kind === "delete" && record.stage === "deleting") return reconcileDelete(record, context);
  if ((kind === "create" || kind === "fork") && record.resources.projectId) {
    const env = await environmentOf(record, context);
    if (env?.launchRequest?.operationId === record.operationId) {
      const resources = { environmentId: env.id };
      if (!record.resolved?.start)
        return { state: "succeeded", stage: "completed", resources, result: resources };
      return {
        ...interrupted("Review the stopped environment before starting it."),
        stage: "starting",
        resources,
      };
    }
  }
  return interrupted("Review the environment before requesting another lifecycle change.");
};

/** Reconcile one active record; returns the updated record when it changed. */
export async function reconcileOperation(
  record: PublicOperationRecord,
  context: PublicActionContext,
): Promise<PublicOperationRecord> {
  if (!["admitted", "running", "unknown"].includes(record.state)) return record;
  // Fleet rows use the command node runner, never the single host job reconciler.
  if (record.scope === "fleet" && record.action === "host.update.apply") {
    context.command.fleetUpdate?.wake();
    return record;
  }
  if (abandonedSettingsSave(record)) return settleAbandonedSettingsSave(record, context);
  // These workspace adapters finish at dispatch, before any subsequent turn.
  // Never reconcile them as a CLI run, or retry an uncertain external effect.
  if (record.scope.startsWith("workspace-tab:")) {
    if (!fromPreviousGeneration(record, context) || record.state === "unknown") return record;
    const { ownerPid, ownerStart } = record.resolved ?? {};
    if (
      typeof ownerPid === "number" &&
      isRecordedProcessAlive(ownerPid, typeof ownerStart === "string" ? ownerStart : null)
    )
      return record;
    const ledger = context.command.storage.publicOperations;
    const { environmentId, tabId } = record.resources;
    const agent = record.resolved?.agent;
    const session =
      environmentId &&
      tabId &&
      isAgentPlatform(agent) &&
      record.action === "session.prompt" &&
      record.resolved?.kind !== "tmux-address"
        ? await context.command.storage.getNativeAgentSession(
            nativeAgentSessionStorageKey(
              environmentId,
              agent,
              nativeTabLogicalSessionKey(environmentId, tabId),
            ),
          )
        : null;
    const submitted = session?.dispatchedRequestIds?.includes(record.operationId);
    return (
      (await ledger.updatePublicOperation(record.operationId, (current) => {
        if (current.revision !== record.revision || current.generation !== record.generation)
          return null;
        const pending =
          current.action === "session.fork" && ledger.pendingFork(current.operationId);
        return {
          ...current,
          state: submitted ? "succeeded" : "interrupted",
          stage: submitted
            ? "submitted"
            : pending
              ? "adoption-pending"
              : ["admitted", "reclaimed", "preparing", "waiting-ready", "controls"].includes(
                    current.stage,
                  )
                ? "not-submitted"
                : "inspect-before-retrying",
          completedAt: new Date(context.now()).toISOString(),
        };
      })) ?? record
    );
  }
  const workspace = record.resolved?.workspaceLifecycle;
  // Owner-bound records (a removal, design launch or prompt transfer, a settings save, any
  // record that names the process which admitted it, or a workspace lifecycle
  // operation) are kept while that process lives and handled by their
  // reconciler or closed out once it is gone. The named actions also skip the
  // stale-admission close-out below.
  const ownerBound =
    record.action === "project.remove" ||
    record.action === "design.launch" ||
    record.action === "prompt.transfer" ||
    record.scope.startsWith("settings:");
  const ownedByProcess = typeof record.resolved?.ownerPid === "number" && !record.dispatch;
  if ((workspace || ownerBound || ownedByProcess) && fromPreviousGeneration(record, context)) {
    const { ownerPid, ownerStart } = record.resolved ?? {};
    if (
      typeof ownerPid === "number" &&
      isRecordedProcessAlive(ownerPid, typeof ownerStart === "string" ? ownerStart : null)
    )
      return record;
  }
  if (!workspace && record.state === "admitted" && !ownerBound) {
    // Nothing ran for an admitted record. A replay of its key in a later
    // generation runs it; one left unclaimed for a day is closed out so it
    // cannot pin its namespace forever. One whose recorded owner process is
    // gone (checked above) is closed out at once: it may hold an
    // environment's workflow reservation, and a toolbar client cannot replay
    // a request key it kept only in memory.
    if (
      fromPreviousGeneration(record, context) &&
      (typeof record.resolved?.ownerPid === "number" ||
        context.now() - Date.parse(record.createdAt) > STALE_ADMISSION_MS)
    ) {
      const updated = await context.command.storage.publicOperations.updatePublicOperation(
        record.operationId,
        (current) =>
          current.state === "admitted"
            ? {
                ...current,
                state: "interrupted",
                error: {
                  code: "run-interrupted",
                  message: "Admitted but never started; nothing was executed",
                },
                completedAt: new Date(context.now()).toISOString(),
              }
            : null,
      );
      return updated ?? record;
    }
    return record;
  }
  const reconcile = workspace ? reconcileWorkspaceLifecycle : reconcilers.get(record.action);
  if (!reconcile) return record;
  let patch: OperationPatch | null;
  try {
    patch = await reconcile(record, context);
  } catch (error) {
    log.warn("operation.reconcile-failed", {
      operationId: record.operationId,
      error: formatLogError(error),
    });
    return record;
  }
  if (!patch) return record;
  const updated = await context.command.storage.publicOperations.updatePublicOperation(
    record.operationId,
    (current) => {
      if (workspace && current.revision !== record.revision) return null;
      if (!["admitted", "running", "unknown"].includes(current.state)) return null;
      return {
        ...current,
        ...patch,
        resources: { ...current.resources, ...patch.resources },
        generation: current.state === "admitted" ? current.generation : context.generation,
        ...(patch.state && !["admitted", "running", "unknown"].includes(patch.state)
          ? { completedAt: new Date(context.now()).toISOString() }
          : {}),
      };
    },
  );
  if (updated?.completedAt && record.action.startsWith("host.")) {
    const id = record.result?.jobId ?? record.result?.taskId;
    if (typeof id === "string") context.command.hostMaintenance?.releaseOutcome(id);
  }
  return updated ?? record;
}

const RECONCILE_INTERVAL_MS = 15_000;
/**
 * The periodic pass observes every active run, settled or not, at least this
 * often. Between full passes a settled run is re-observed when its record
 * changes, when its environment is gone, or when a client reads it.
 */
export const RECONCILE_FULL_PASS_MS = 10 * 60 * 1000;

/**
 * One reconciler per storage instance: a startup pass, a pass whenever an
 * environment changes, and a bounded periodic sweep. Collection of retired
 * namespaces runs on the same timer at the retention cadence.
 *
 * A run whose last observation found its turn ended with a later turn in its
 * session (`markRunSettled` in `run-observer.ts`) cannot change while its
 * record and environment stay as they were, so passes skip it between full
 * passes. Every skip is counted as a `public-operation-reconcile` cache hit,
 * every observed record as a miss.
 */
export class PublicOperationReconciler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private pendingEnvironments = new Set<string>();
  private lastCollection = 0;
  private lastFullPass = Number.NEGATIVE_INFINITY;
  private unsubscribe: (() => void) | null = null;

  constructor(private context: PublicActionContext) {}

  updateContext(context: PublicActionContext): void {
    this.context = context;
  }

  start(): void {
    if (this.timer) return;
    this.unsubscribe = this.context.command.storage.addResourceChangeListener((change) => {
      if (change.resource !== "environment") return;
      this.pendingEnvironments.add(change.id);
      this.schedule();
    });
    this.timer = setInterval(() => this.schedule(true), RECONCILE_INTERVAL_MS);
    this.timer.unref?.();
    this.schedule(true);
  }

  /** Stop scheduling and wait for an in-flight pass to finish. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.pendingEnvironments.clear();
    await this.running?.catch(() => undefined);
  }

  private schedule(all = false): void {
    if (!this.timer) return;
    recurringWorkMetrics.requested("public-operation-reconcile");
    if (this.running) {
      recurringWorkMetrics.coalesced("public-operation-reconcile");
      if (all) this.pendingEnvironments.add("*");
      return;
    }
    const environments = all ? null : new Set(this.pendingEnvironments);
    this.pendingEnvironments.clear();
    this.running = recurringWorkMetrics
      .observe("public-operation-reconcile", () => this.pass(environments))
      .catch((error: unknown) => {
        log.warn("reconcile.pass-failed", { error: formatLogError(error) });
      })
      .finally(() => {
        this.running = null;
        if (this.pendingEnvironments.size > 0) {
          const everything = this.pendingEnvironments.has("*");
          this.schedule(everything);
        }
      });
  }

  async pass(environments: Set<string> | null = null): Promise<void> {
    const context = this.context;
    const reconciliations = context.command.runtime.publicApi;
    const active = await context.command.storage.publicOperations.listActivePublicOperations();
    const full =
      environments === null && context.now() - this.lastFullPass >= RECONCILE_FULL_PASS_MS;
    if (full) {
      this.lastFullPass = context.now();
      reconciliations.retainSettledRuns(new Set(active.map((record) => record.operationId)));
    }
    const present = new Map<string, Promise<boolean>>();
    const environmentPresent = (id: string): Promise<boolean> => {
      let known = present.get(id);
      if (!known) {
        known = context.command.storage.getEnvironment(id).then((environment) => !!environment);
        present.set(id, known);
      }
      return known;
    };
    for (const record of active) {
      const environmentId = record.resources.environmentId;
      if (environments && !(environmentId && environments.has(environmentId))) continue;
      if (
        !full &&
        reconciliations.isRunSettled(record) &&
        // A pass for a changed environment still settles the runs of one
        // that is gone; a Coordinator has no environment row, so its runs
        // are skipped only by the periodic pass.
        (environments === null || (environmentId && (await environmentPresent(environmentId))))
      ) {
        recurringWorkMetrics.cacheHit("public-operation-reconcile");
        continue;
      }
      recurringWorkMetrics.cacheMiss("public-operation-reconcile");
      await reconcileOperation(record, context);
    }
    if (context.now() - this.lastCollection > 60 * 60 * 1000) {
      this.lastCollection = context.now();
      await context.command.storage.publicOperations.collectPublicOperations(context.now());
    }
  }
}

const reconcilersByStorage = new WeakMap<object, PublicOperationReconciler>();

export function ensureReconciler(context: PublicActionContext): PublicOperationReconciler {
  const storage = context.command.storage;
  let reconciler = reconcilersByStorage.get(storage);
  if (!reconciler) {
    reconciler = new PublicOperationReconciler(context);
    reconcilersByStorage.set(storage, reconciler);
    reconciler.start();
  } else {
    reconciler.updateContext(context);
  }
  return reconciler;
}

/** Stop and forget the reconciler of one storage instance (tests, shutdown). */
export async function stopReconciler(storage: object): Promise<void> {
  const reconciler = reconcilersByStorage.get(storage);
  reconcilersByStorage.delete(storage);
  await reconciler?.stop();
}
