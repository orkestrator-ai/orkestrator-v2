/**
 * ChangeTrackingService: composition root of backend change tracking.
 *
 * One instance per backend. It owns the ledger, the object and evidence
 * stores, the worktree registry, and every service that turns evidence and
 * captures into measurements and projections. Background work (evidence
 * pulls, captures, finalization, retention) runs here, independent of any
 * mounted client.
 *
 * See docs/architecture/change-tracking.md.
 */

import type { ChangeEvidencePosition } from "@orkestrator/protocol/session-activity-batch";
import type { BackendEmit } from "../backend-emit.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ChangeEvidenceAckRequest,
  ChangeEvidenceReadResponse,
} from "@orkestrator/protocol/change-evidence";
import {
  parseChangeResourceKey,
  type CanonicalToolPresentation,
  type CanonicalTurnPresentation,
  type ChangeHistoryEntry,
  type ChangeProjection,
  type ChangesGetHistoryResult,
  type ChangesRefreshResult,
  type ChangeViewResult,
} from "@orkestrator/protocol/change-resources";
import type { DiffScanEvent } from "../diff-stats-service.js";
import type { NativeAgentChangeTrackingHooks } from "../native-agent/service-shared.js";
import type { StorageDatabase } from "../storage/index.js";
import { recurringDiagnosticsRegistry, recurringWorkMetrics } from "../recurring/index.js";
import { encodePath } from "./capture.js";
import { ChangeLedger, TERMINAL_TURN_LIFECYCLES, type VolumeInputWrite } from "./change-ledger.js";
import { DiffBodyService } from "./diff-bodies.js";
import { EnvironmentChangeProjector } from "./environment-projector.js";
import { EvidenceBodyStore } from "./evidence-body-store.js";
import { GitScopeService, gitScopeResourceKey, isGitScope } from "./git-scopes.js";
import { scanAttributesClean } from "./git-scope-inputs.js";
import { HunkStagingService } from "./hunk-staging.js";
import { ProviderEvidenceIngress, type IngestResult } from "./evidence-ingestion.js";
import { ChangeHandoffSerializer } from "./handoff.js";
import type { WorktreeActivity } from "./inert-hints.js";
import {
  operationIdFor,
  operationVolumeResourceKey,
  providerTurnIdFor,
  threadIdFor,
  toolResourceKeys,
  turnResourceKeys,
} from "./identities.js";
import { ChangeMeasurementService } from "./measurement-service.js";
import { OperationVolumeCache, VolumeAccumulator, type VolumeItem } from "./operation-volume.js";
import { ObjectStore } from "./object-store.js";
import { ChangeTrackingPolicyRegistry, type ChangeTrackingPolicy } from "./policy-registry.js";
import { ChangeProjectionService } from "./projection-service.js";
import { ChangeResourcePublisher } from "./publisher.js";
import { TurnEndRecoveryScheduler } from "./end-recovery.js";
import {
  ChangeRestoreService,
  restoreCaptureDeadlineMs,
  restorePreflightDeadlineMs,
} from "./restore.js";
import { ChangeRetentionService, type RetentionReport } from "./retention.js";
import {
  reconcileDeletedEnvironments,
  type DeletedEnvironmentReconcileResult,
} from "./deleted-environment-reconcile.js";
import {
  TurnBoundaryService,
  turnIdFor,
  type TurnContext,
  type TurnStartResult,
} from "./turn-boundaries.js";
import { RemoteSlots, WorktreeRegistry, type WorktreeTarget } from "./worktree-owner.js";
import type { DatabaseRetentionSummary } from "@orkestrator/protocol/backend-diagnostics";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("change-tracking");

const MUTATING_TOOL_KINDS = new Set([
  "shell",
  "file-edit",
  "file-write",
  "file-delete",
  "file-move",
  "notebook-edit",
  "other",
]);
const EVIDENCE_UNSUPPORTED_RECHECK_MS = 5 * 60_000;
const RETENTION_INTERVAL_MS = 60 * 60_000;
/** The first retention pass, soon after start so a backlog is not left for an hour. */
const FIRST_RETENTION_DELAY_MS = 2 * 60_000;
/** A pass soon after an environment is deleted, so its content does not wait for the hour. */
const PURGE_RETENTION_DELAY_MS = 30_000;

/** One producer of canonical evidence (a bridge connection). */
export interface EvidenceSource {
  /** Physical producer identity; a new connection identity resets the cursor. */
  sourceKey: string;
  environmentId: string;
  provider: string;
  read(cursor: number, epoch: string | null): Promise<ChangeEvidenceReadResponse | "unsupported">;
  body(id: string): Promise<Uint8Array | null>;
  ack(request: ChangeEvidenceAckRequest): Promise<void>;
}

export interface ChangeTrackingServiceOptions {
  dataDir: string;
  database: () => StorageDatabase;
  emit: BackendEmit;
  /** Resolve an environment to the worktree its agents write. */
  environmentTarget: (environmentId: string) => Promise<WorktreeTarget | null>;
  /** Map a provider conversation to the logical session (tab) that owns it. */
  threadForConversation?: (
    environmentId: string,
    provider: string,
    conversationId: string,
  ) => string | null;
  /** Ask the environment scan owner for a fresh observation. */
  requestEnvironmentRefresh?: (environmentId: string) => void;
  /**
   * The same, for a user's manual refresh: the owner may also refresh what the
   * scan compares against (a container's remote). Falls back to
   * `requestEnvironmentRefresh`.
   */
  requestExplicitEnvironmentRefresh?: (environmentId: string) => void;
  /** The branch an environment's pull request targets (pull-request scope). */
  prBaseBranch?: (environmentId: string) => Promise<string | null>;
  /**
   * Every environment id the environment store holds, from a read that throws
   * rather than answer incompletely (`loadEnvironmentIdsForCleanup`). With it,
   * the first retention pass after start first requests a purge for each
   * environment the ledger names but the store no longer holds: ones deleted
   * before purges were recorded, or whose delete never reached that step.
   */
  liveEnvironmentIds?: () => Promise<ReadonlySet<string>>;
  policy?: Partial<ChangeTrackingPolicy>;
  durable?: boolean;
  /** Disable timers (tests drive work explicitly). */
  manualScheduling?: boolean;
}

export class ChangeTrackingService {
  readonly ledger: ChangeLedger;
  readonly objects: ObjectStore;
  readonly bodies: EvidenceBodyStore;
  readonly policies: ChangeTrackingPolicyRegistry;
  readonly registry: WorktreeRegistry;
  readonly ingestion: ProviderEvidenceIngress;
  readonly measurements: ChangeMeasurementService;
  /** Each turn's recorded edit activity items, until the ledger writes one of their inputs. */
  readonly volumeItems = new OperationVolumeCache();
  private readonly segmentVolumePrefixes = new Map<
    string,
    {
      threadId: string;
      ordinal: number;
      volume: VolumeAccumulator;
    }
  >();
  /** Membership rows visited on segment publication, for efficiency checks. */
  segmentVolumeTurnsVisited = 0;
  segmentVolumeItemsVisited = 0;
  readonly projections: ChangeProjectionService;
  readonly publisher: ChangeResourcePublisher;
  readonly environments: EnvironmentChangeProjector;
  readonly turns: TurnBoundaryService;
  readonly endRecovery: TurnEndRecoveryScheduler;
  readonly diffBodies: DiffBodyService;
  readonly handoff: ChangeHandoffSerializer;
  readonly restore: ChangeRestoreService;
  readonly retention: ChangeRetentionService;
  readonly gitScopes: GitScopeService;
  readonly hunkStaging: HunkStagingService;
  readonly generation = randomUUID();
  private readonly pulls = new Map<string, Promise<number>>();
  /** Last evidence source seen per environment and provider, for turn-end pulls. */
  private readonly sources = new Map<string, EvidenceSource>();
  private readonly unsupported = new Map<string, number>();
  /**
   * Evidence-source ownership rows (`environmentId\0sourceKey`) this process
   * has committed. The row is a value-only upsert with no timestamp and no
   * liveness reader, so a pull that finds its key here skips the write
   * (efficiency S-11, maintainer sign-off 2026-12-06). Bounded like `sources`;
   * an evicted key is simply written again on its next pull.
   */
  private readonly recordedEvidenceSources = new Set<string>();
  /**
   * Per source, the last `epoch\0upTo` the producer accepted an
   * acknowledgment for in this process. An acknowledgment releases every
   * entry at or below `upTo`, and the spool only issues sequence numbers
   * above its cursor, so repeating an accepted one releases nothing (todo
   * #2131: it was a third bridge request on every activity sweep read).
   */
  private readonly acknowledged = new Map<string, string>();
  private readonly turnFinalizations = new Map<string, Promise<string[]>>();
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private retentionOutcome: { at: number; report: RetentionReport | null } | null = null;
  private retentionFailures = 0;
  private firstRetentionTimer: ReturnType<typeof setTimeout> | null = null;
  private purgeRetentionTimer: ReturnType<typeof setTimeout> | null = null;
  /** Late events for these are dropped, so they cannot write rows a purge just removed. */
  private readonly deletedEnvironments = new Set<string>();
  private readonly closeListeners: Array<() => void> = [];
  private readonly startListeners: Array<() => void> = [];
  private started = false;
  private stopped = false;

  constructor(private readonly options: ChangeTrackingServiceOptions) {
    const root = path.join(options.dataDir, "change-tracking");
    this.ledger = new ChangeLedger(options.database);
    this.ledger.observeVolumeInputs((write) => this.noteVolumeWrite(write));
    this.objects = new ObjectStore({
      root: path.join(root, "objects"),
      durable: options.durable,
      hardBudgetBytes: () => this.policies.policy.snapshotHardBudgetBytes,
      orphanGraceMs: () => this.policies.policy.orphanGraceMs,
    });
    this.bodies = new EvidenceBodyStore(
      path.join(root, "evidence-bodies"),
      options.durable ?? true,
    );
    this.policies = new ChangeTrackingPolicyRegistry(options.policy);
    const policy = () => this.policies.policy;
    this.registry = new WorktreeRegistry({
      ledger: this.ledger,
      store: this.objects,
      remoteSlots: new RemoteSlots(policy().remoteCaptureSlots),
      idleGraceMs: policy().idleOwnerGraceMs,
      limits: {
        maxCandidates: policy().captureMaxCandidates,
        maxFileBytes: policy().captureMaxFileBytes,
        maxCaptureBytes: policy().captureMaxBytes,
        readers: policy().captureReaders,
        stableReadAttempts: policy().stableReadAttempts,
      },
    });
    this.ingestion = new ProviderEvidenceIngress(this.ledger, this.bodies);
    this.measurements = new ChangeMeasurementService(this.ledger, this.bodies, this.objects, {
      fileRowCap: () => policy().measurementFileRowCap,
      onSupersededBacklog: (owner) => this.retention.drainOwner(owner),
    });
    this.projections = new ChangeProjectionService(this.ledger, this.generation, {
      restoreEnabled: policy().restoreEnabled,
    });
    this.publisher = new ChangeResourcePublisher(this.ledger, this.projections, options.emit);
    this.turns = new TurnBoundaryService({
      ledger: this.ledger,
      registry: this.registry,
      measurements: this.measurements,
      policies: this.policies,
      onPublished: () => this.publisher.drainOutbox(),
    });
    this.endRecovery = new TurnEndRecoveryScheduler({
      ledger: this.ledger,
      turns: this.turns,
      policies: this.policies,
      writersSettled: (turnId) => this.writersSettled(turnId),
      environmentDeleted: (environmentId) => this.deletedEnvironments.has(environmentId),
      onRecovered: () => this.publisher.drainOutbox(),
      automatic: !options.manualScheduling,
    });
    this.environments = new EnvironmentChangeProjector({
      measurements: this.measurements,
      projections: this.projections,
      registry: this.registry,
      announcer: this.publisher,
      liveBodyCoalesceMs: policy().liveBodyCoalesceMs,
      onWorktreeActivity: (environmentId, activity) =>
        this.noteWorktreeActivity(environmentId, activity),
    });
    this.diffBodies = new DiffBodyService({
      ledger: this.ledger,
      store: this.objects,
      bodies: this.bodies,
      measurements: this.measurements,
      projections: this.projections,
      registry: this.registry,
      environmentTarget: options.environmentTarget,
      batchBytes: policy().diffBatchBytes,
    });
    this.handoff = new ChangeHandoffSerializer(this.ledger);
    this.gitScopes = new GitScopeService({
      measurements: this.measurements,
      projections: this.projections,
      registry: this.registry,
      environmentTarget: options.environmentTarget,
      prBaseBranch: options.prBaseBranch,
      announce: (resourceKey) => this.publisher.announce(resourceKey),
      resetView: (resourceKey) => this.publisher.reset(resourceKey),
      demandTtlMs: () => policy().gitScopeDemandTtlMs,
    });
    let indexContentGeneration = 0;
    this.hunkStaging = new HunkStagingService({
      ledger: this.ledger,
      store: this.objects,
      registry: this.registry,
      environmentTarget: options.environmentTarget,
      // Staging moves the index, which no workspace scan observes.
      onIndexChanged: (environmentId, pathId) => {
        this.gitScopes.invalidate(environmentId);
        const generation = ++indexContentGeneration;
        for (const scope of ["staged", "unstaged"] as const) {
          this.publisher.contentInvalidated(
            gitScopeResourceKey(scope, environmentId),
            [pathId],
            generation,
          );
        }
      },
    });
    this.retention = new ChangeRetentionService({
      ledger: this.ledger,
      store: this.objects,
      bodies: this.bodies,
      policies: this.policies,
      readerPins: () => this.diffBodies.readerPins.keys(),
      onPurgeFinished: (id) => {
        this.deletedEnvironments.delete(id);
        this.forgetRecordedEvidenceSources(id);
      },
    });
    this.restore = new ChangeRestoreService({
      ledger: this.ledger,
      store: this.objects,
      registry: this.registry,
      enabled: () => policy().restoreEnabled,
      tokenTtlMs: () => policy().restoreTokenTtlMs,
      preflightDeadlineMs: (paths) => restorePreflightDeadlineMs(paths, policy()),
      captureDeadlineMs: (paths) => restoreCaptureDeadlineMs(paths, policy()),
      beforeCheckpoint: (worktreeId) => this.endRecovery.cancelForRestore(worktreeId),
      onApplied: (_worktreeId, environmentId) => {
        if (environmentId) options.requestEnvironmentRefresh?.(environmentId);
      },
    });
    this.closeListeners.push(recurringDiagnosticsRegistry.addCacheSource("change-tracking", this));
  }

  /**
   * Cache gauges for recurring diagnostics (`change-tracking`): live worktree
   * owners and the per-environment maps that a deletion or purge must empty.
   * Memory only; ledger counts stay in {@link diagnostics}.
   */
  cacheGauges(): Record<string, number> {
    return {
      worktreeOwners: this.registry.activeOwners(),
      evidenceSources: this.sources.size,
      unsupportedSources: this.unsupported.size,
      pendingPulls: this.pulls.size,
      turnFinalizations: this.turnFinalizations.size,
      deletedEnvironments: this.deletedEnvironments.size,
    };
  }

  /** Startup reconciliation, outbox recovery and the retention timer. */
  start(): void {
    if (this.started) return;
    this.started = true;
    try {
      // Before reconciliation, which reads the open tool windows through one of them.
      this.retention.purges.ensureIndexes();
      this.ledger.transaction(() => this.ledger.recoverRestoreOperations());
      this.turns.reconcileAfterRestart();
      this.publisher.drainOutbox();
      for (const purge of this.retention.purges.pendingPurges())
        this.deletedEnvironments.add(purge.environmentId);
    } catch (error) {
      log.warn("startup.reconcile-failed", { error: formatLogError(error) });
    }
    for (const listener of this.startListeners.splice(0)) listener();
    try {
      this.endRecovery.resume();
    } catch (error) {
      log.warn("startup.reconcile-failed", { error: formatLogError(error) });
    }
    if (!this.options.manualScheduling) {
      const retain = () => this.retainNow();
      this.firstRetentionTimer = setTimeout(() => this.firstRetention(), FIRST_RETENTION_DELAY_MS);
      this.firstRetentionTimer.unref?.();
      this.retentionTimer = setInterval(retain, RETENTION_INTERVAL_MS);
      this.retentionTimer.unref?.();
    }
  }

  private retainNow(): void {
    void this.runRetentionPass();
    this.registry.sweepIdle();
  }

  /** The first pass after start, preceded by the one reconcile of deleted environments. */
  private firstRetention(): void {
    if (!this.options.liveEnvironmentIds) {
      this.retainNow();
      return;
    }
    void this.reconcileDeletedEnvironments().finally(() => {
      if (!this.stopped) this.retainNow();
    });
  }

  /**
   * Requests a purge for every environment the ledger names but `live` does
   * not hold (to-do 5821 task 5; see `deleted-environment-reconcile.ts`).
   * `live` defaults to the service's own strict owner read. A failed read
   * purges nothing more and is logged; the result is null then, and also when
   * there is no owner read to compare with.
   */
  async reconcileDeletedEnvironments(
    live: (() => Promise<ReadonlySet<string>>) | undefined = this.options.liveEnvironmentIds,
  ): Promise<DeletedEnvironmentReconcileResult | null> {
    if (!live) return null;
    try {
      const result = await reconcileDeletedEnvironments({
        ledgerEnvironmentIds: (after) => this.retention.purges.ledgerEnvironmentIdPage(after),
        liveEnvironmentIds: live,
        purgePending: (environmentId) => this.deletedEnvironments.has(environmentId),
        requestPurge: (environmentId) => this.environmentDeleted(environmentId),
        stopped: () => this.stopped,
      });
      if (result.kind === "reconciled" && result.requested.length > 0) {
        log.info("deleted-environments.purge-requested", {
          ledgerEnvironments: result.ledgerEnvironments,
          requested: result.requested.length,
        });
      }
      return result;
    } catch (error) {
      if (!this.stopped) {
        log.warn("deleted-environments.reconcile-failed", {
          error: formatLogError(error, { message: false }),
        });
      }
      return null;
    }
  }

  /** One pass shortly, for a purge that should not wait for the hourly one. */
  private scheduleRetentionSoon(): void {
    if (this.options.manualScheduling || this.stopped || this.purgeRetentionTimer) return;
    this.purgeRetentionTimer = setTimeout(() => {
      this.purgeRetentionTimer = null;
      this.retainNow();
    }, PURGE_RETENTION_DELAY_MS);
    this.purgeRetentionTimer.unref?.();
  }

  /**
   * An environment was deleted: tombstone the worktrees only it used and record
   * the purge durably. The retention pass deletes its rows in bounded batches, so
   * deletion never holds the write lock for a large ledger, and a crash or restart
   * resumes the purge. A checkout other environments still use stays live.
   */
  environmentDeleted(environmentId: string): void {
    const { purges } = this.retention;
    purges.ensureIndexes();
    this.deletedEnvironments.add(environmentId);
    this.forgetRecordedEvidenceSources(environmentId);
    const worktreeIds = purges
      .environmentWorktrees(environmentId)
      .filter((worktreeId) => !purges.worktreeUsedElsewhere(worktreeId, environmentId));
    for (const worktreeId of worktreeIds) this.registry.tombstone(worktreeId);
    const sourceKeys = this.ledger.evidenceSources(environmentId);
    for (const [key, source] of Array.from(this.sources)) {
      if (source.environmentId !== environmentId) continue;
      sourceKeys.push(source.sourceKey);
      this.sources.delete(key);
    }
    purges.requestPurge({
      environmentId,
      requestedAt: new Date().toISOString(),
      worktreeIds,
      sourceKeys,
    });
    this.scheduleRetentionSoon();
  }

  shutdown(): void {
    this.stopped = true;
    this.endRecovery.stop();
    this.retention.stop();
    this.gitScopes.stop();
    this.clearVolumePrefixes();
    if (this.firstRetentionTimer) clearTimeout(this.firstRetentionTimer);
    this.firstRetentionTimer = null;
    if (this.purgeRetentionTimer) clearTimeout(this.purgeRetentionTimer);
    this.purgeRetentionTimer = null;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener();
      } catch {
        // Closing is best effort.
      }
    }
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  onStart(listener: () => void): void {
    if (this.started) listener();
    else this.startListeners.push(listener);
  }

  /** Adapter for `NativeAgentServiceOptions.changeTracking`. */
  nativeAgentHooks(): NativeAgentChangeTrackingHooks {
    return {
      prepareTurnStart: (context) => this.prepareTurnStart(context),
      markTurnDispatched: (environmentId, logicalSessionKey, requestId, outcome) =>
        this.markTurnDispatched(environmentId, logicalSessionKey, requestId, outcome),
      noteProviderObserved: (provider, environmentId, position) => {
        const source = provider.changeEvidenceSource?.(environmentId);
        if (source) void this.pullEvidence(source, position);
      },
      noteFork: (input) => this.noteFork(input),
    };
  }

  /** Listener for the environment scan owner (`DiffStatsService.onScanEvent`). */
  readonly onDiffScanEvent = (event: DiffScanEvent): void => {
    if (this.stopped) return;
    // A deleted environment still hears `removed`, which tells clients it is gone.
    if (event.kind !== "removed" && this.deletedEnvironments.has(event.target.environmentId))
      return;
    this.environments.handle(event);
    if (event.kind === "scanned")
      this.gitScopes.invalidate(event.target.environmentId, scanAttributesClean(event.result));
    else if (event.kind === "removed") this.gitScopes.forget(event.environmentId);
  };

  /** Compute on-demand resources (Git scopes) before their first read. */
  async ensureResource(resourceKey: string): Promise<void> {
    const parts = parseChangeResourceKey(resourceKey);
    if (!parts || !isGitScope(parts.scope)) return;
    if (this.ledger.selection(resourceKey) && parts.selector === "pinned") return;
    await this.gitScopes.ensure(resourceKey);
    this.publisher.drainOutbox();
  }

  private noteWorktreeActivity(environmentId: string, activity: WorktreeActivity): void {
    const { paths } = activity;
    void (async () => {
      const target = await this.options.environmentTarget(environmentId);
      const identity = target ? await this.registry.resolve(target) : null;
      if (!identity) return;
      const owner = this.registry.owner(identity);
      // Known paths invalidate only their cached stats; an unknown or
      // overflowing burst invalidates every reuse.
      owner.invalidate(
        paths ? paths.map((path) => encodePath(new TextEncoder().encode(path))) : undefined,
      );
      // A write only to Git-ignored output (a test run, a build) cannot move
      // the tree; checking costs one short Git process instead of a capture.
      const keys = await this.turns.provisional(environmentId, owner, Date.now(), () =>
        owner.hintCannotMoveTree(activity),
      );
      if (keys.length > 0) this.publisher.drainOutbox();
    })().catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  /**
   * Called inside the dispatch window, before `provider.send`. Bounded by the
   * foreground boundary deadline; never throws.
   */
  async prepareTurnStart(
    context: Omit<TurnContext, "target"> & {
      target?: WorktreeTarget | null;
      providerSessionId?: string;
    },
  ): Promise<TurnStartResult> {
    if (this.deletedEnvironments.has(context.environmentId))
      return { kind: "untracked", reason: "environment-deleted" };
    try {
      await this.turnFinalizations.get(
        threadIdFor(context.environmentId, context.logicalSessionKey),
      );
      if (context.providerSessionId)
        this.rememberConversation(
          context.environmentId,
          context.provider,
          context.providerSessionId,
          context.logicalSessionKey,
        );
      const target =
        context.target === undefined
          ? await this.options.environmentTarget(context.environmentId)
          : context.target;
      const inheritedFrom = context.providerSessionId
        ? this.ledger.meta(
            `fork:${context.environmentId}\0${context.provider}\0${context.providerSessionId}`,
          )
        : null;
      return await this.turns.prepareTurnStart({ ...context, target, inheritedFrom });
    } catch (error) {
      log.warn("turn-start.capture-failed", { error: formatLogError(error) });
      return { kind: "untracked", reason: "change-tracking-error" };
    }
  }

  /**
   * Record fork lineage. The child's first segment references the parent's
   * current segment as its inherited prefix; its own baseline is still
   * captured fresh when it first executes.
   */
  noteFork(input: {
    environmentId: string;
    provider: string;
    parentLogicalSessionKey: string;
    childProviderSessionId: string;
  }): void {
    if (this.deletedEnvironments.has(input.environmentId)) return;
    const parent = this.ledger.currentSegment(
      threadIdFor(input.environmentId, input.parentLogicalSessionKey),
    );
    if (!parent) return;
    this.ledger.transaction(() =>
      this.ledger.setMeta(
        `fork:${input.environmentId}\0${input.provider}\0${input.childProviderSessionId}`,
        parent.segment_id,
      ),
    );
  }

  /** Durable provider-conversation → logical session (thread) association. */
  rememberConversation(
    environmentId: string,
    provider: string,
    conversationId: string,
    logicalSessionKey: string,
  ): void {
    const key = `conv:${environmentId}\0${provider}\0${conversationId}`;
    if (this.ledger.meta(key) === logicalSessionKey) return;
    this.ledger.transaction(() => this.ledger.setMeta(key, logicalSessionKey));
  }

  private conversationThread(
    environmentId: string,
    provider: string,
    conversationId: string,
  ): string | null {
    return (
      this.ledger.meta(`conv:${environmentId}\0${provider}\0${conversationId}`) ??
      this.options.threadForConversation?.(environmentId, provider, conversationId) ??
      null
    );
  }

  markTurnDispatched(
    environmentId: string,
    logicalSessionKey: string,
    requestId: string,
    outcome: "accepted" | "rejected" | "uncertain",
  ): void {
    try {
      this.turns.markDispatched(turnIdFor(environmentId, logicalSessionKey, requestId), outcome);
    } catch (error) {
      log.warn("dispatch.record-failed", { error: formatLogError(error) });
    }
  }

  /** Turn-end hook (the activity transition to idle). Serialized per thread. */
  finalizeTurn(input: {
    environmentId: string;
    logicalSessionKey: string;
    requestId?: string | null;
    writersSettled?: boolean;
  }): Promise<string[]> {
    if (this.deletedEnvironments.has(input.environmentId)) return Promise.resolve([]);
    const key = threadIdFor(input.environmentId, input.logicalSessionKey);
    // Select synchronously at the idle edge, before evidence I/O or queue drains.
    const ending = input.requestId
      ? this.ledger.turn(turnIdFor(input.environmentId, input.logicalSessionKey, input.requestId))
      : this.turns.activeTurn(input.environmentId, input.logicalSessionKey);
    if (!ending) return Promise.resolve([]);
    const previous = this.turnFinalizations.get(key) ?? Promise.resolve([]);
    const next = previous
      .catch(() => [])
      .then(async () => {
        // Take in the provider's latest frames (its terminal turn report and
        // background tasks) before deciding whether writers settled.
        await this.pullPendingEvidence(input.environmentId);
        return this.turns.finalizeTurn({
          environmentId: input.environmentId,
          logicalSessionKey: input.logicalSessionKey,
          turnId: ending.turn_id,
          writersSettled: input.writersSettled ?? this.writersSettled(ending.turn_id),
          terminalEvidence: "activity-idle",
        });
      })
      .then((keys) => {
        this.publisher.drainOutbox();
        // An end capture that ran out of time is retried in the background;
        // the turn itself has ended on time.
        this.endRecovery.offer(ending.turn_id);
        return keys;
      })
      .catch((error) => {
        log.warn("turn.finalize-failed", { error: formatLogError(error) });
        return [] as string[];
      })
      .finally(() => {
        if (this.turnFinalizations.get(key) === next) this.turnFinalizations.delete(key);
      });
    this.turnFinalizations.set(key, next);
    return next;
  }

  private async pullPendingEvidence(environmentId: string): Promise<void> {
    const pulls = [...this.sources.values()]
      .filter((source) => source.environmentId === environmentId)
      .map((source) => this.pullEvidence(source));
    if (pulls.length === 0) return;
    await Promise.race([
      Promise.all(pulls),
      new Promise((resolve) => setTimeout(resolve, 3_000).unref?.()),
    ]);
  }

  /**
   * A terminal provider turn that still reports `may-write`, or a background
   * task not yet reported terminal, means known writers have not settled:
   * the turn then finalizes as interrupted, never silently final. A
   * background task's terminal report counts only when its provider declares
   * background completion observable; a launch-only report cannot prove the
   * detached process stopped.
   */
  private writersSettled(turnId: string | null): boolean {
    if (!turnId) return true;
    const operations = (JSON.parse(this.ledger.meta(`turnops:${turnId}`) ?? "[]") as string[])
      .map((id) => this.ledger.operation(id))
      .filter((row): row is NonNullable<typeof row> => row !== null);
    const terminal = new Set(["succeeded", "failed", "cancelled"]);
    for (const op of operations) {
      if (
        op.tool_kind === "turn" &&
        terminal.has(op.phase) &&
        op.execution_occurrence === "may-write"
      )
        return false;
      if (op.tool_kind === "background-task") {
        if (!terminal.has(op.phase)) return false;
        const capabilities = op.capability_revision
          ? this.ledger.capabilities(op.capability_revision)
          : null;
        const completion = capabilities
          ? (JSON.parse(capabilities) as { backgroundCompletion?: string }).backgroundCompletion
          : undefined;
        if (completion !== "observable") return false;
      }
    }
    return true;
  }

  /**
   * Settle interrupted turns whose last unresolved writer just reported
   * terminal (acceptance H13). The settlement appends a superseding
   * `later-recovery` measurement; the interrupted one stays retrievable. A
   * turn whose end capture timed out while writers were unresolved is offered
   * for a background end recovery instead (#2047).
   */
  private async settleInterruptedTurns(operationIds: Iterable<string>): Promise<void> {
    const turnIds = new Set<string>();
    for (const operationId of operationIds) {
      const turnId = this.ledger.meta(`opturn:${operationId}`);
      const lifecycle = turnId ? this.ledger.turn(turnId)?.lifecycle : undefined;
      if (turnId && (lifecycle === "interrupted" || lifecycle === "end-unavailable"))
        turnIds.add(turnId);
    }
    for (const turnId of turnIds) {
      if (!this.writersSettled(turnId)) continue;
      if (this.ledger.turn(turnId)?.lifecycle === "end-unavailable") {
        // Its end capture timed out while writers were unresolved; with them
        // settled, a background retry can now measure it.
        this.endRecovery.offer(turnId);
        continue;
      }
      await this.turns.settleInterrupted(turnId).catch((error) => {
        log.warn("turn.settle-failed", { error: formatLogError(error) });
      });
    }
  }

  // -------------------------------------------------------------------------
  // Evidence
  // -------------------------------------------------------------------------

  /**
   * Persist source ownership unless this process already committed the same
   * row. Remembered only after the transaction commits, so a failed write is
   * retried by the next pull.
   */
  private recordEvidenceSourceOnce(environmentId: string, sourceKey: string): void {
    const key = `${environmentId}\0${sourceKey}`;
    if (this.recordedEvidenceSources.has(key)) return;
    this.ledger.transaction(() => this.ledger.recordEvidenceSource(environmentId, sourceKey));
    this.recordedEvidenceSources.add(key);
    if (this.recordedEvidenceSources.size > 1_024) {
      const oldest = this.recordedEvidenceSources.values().next().value;
      if (oldest !== undefined) this.recordedEvidenceSources.delete(oldest);
    }
  }

  /** Forget an environment's remembered ownership rows; its purge deletes them. */
  private forgetRecordedEvidenceSources(environmentId: string): void {
    const prefix = `${environmentId}\0`;
    for (const key of Array.from(this.recordedEvidenceSources)) {
      if (key.startsWith(prefix)) this.recordedEvidenceSources.delete(key);
    }
  }

  /**
   * Pull, durably ingest and acknowledge one producer's evidence. Single
   * flight per producer; a bridge without the route is rechecked later.
   */
  pullEvidence(source: EvidenceSource, position?: ChangeEvidencePosition): Promise<number> {
    if (this.deletedEnvironments.has(source.environmentId)) return Promise.resolve(0);
    this.recordEvidenceSourceOnce(source.environmentId, source.sourceKey);
    this.sources.set(`${source.environmentId}\0${source.provider}`, source);
    if (this.sources.size > 1_024) {
      const oldest = this.sources.keys().next().value;
      if (oldest !== undefined) this.sources.delete(oldest);
    }
    const pending = this.pulls.get(source.sourceKey);
    if (pending) return pending;
    // The activity answer said where the producer's spool stands; nothing to
    // read or acknowledge while this process already holds exactly that.
    if (position && this.holdsEvidencePosition(source.sourceKey, position)) {
      return Promise.resolve(0);
    }
    const unsupportedAt = this.unsupported.get(source.sourceKey);
    if (
      unsupportedAt !== undefined &&
      Date.now() - unsupportedAt < EVIDENCE_UNSUPPORTED_RECHECK_MS
    ) {
      return Promise.resolve(0);
    }
    // Its own recurring kind, so the evidence read and acknowledgment are not
    // charged to the activity sweep that starts most pulls (#2131).
    const run = recurringWorkMetrics
      .observe("change-evidence-pull", async (span) => {
        const ingested = await this.pullNow(source);
        if (ingested > 0) span.changed();
        else span.unchanged();
        return ingested;
      })
      .catch((error) => {
        log.warn("evidence.pull-failed", { error: formatLogError(error) });
        return 0;
      })
      .finally(() => this.pulls.delete(source.sourceKey));
    this.pulls.set(source.sourceKey, run);
    return run;
  }

  /**
   * Whether a pull could find nothing to do: the ledger's cursor is the
   * reported position in the same epoch, that cursor's acknowledgment was
   * accepted by this process, no acknowledgment is pending, and the spool has
   * no dropped entries waiting to become a gap frame. Anything else reads, so
   * a restart (new epoch), new evidence or an unsettled acknowledgment is
   * pulled on the sweep that reports it.
   */
  private holdsEvidencePosition(sourceKey: string, position: ChangeEvidencePosition): boolean {
    if (position.gap) return false;
    const cursor = this.ledger.cursor(sourceKey);
    if (!cursor || cursor.runtimeEpoch !== position.epoch || cursor.cursor !== position.cursor) {
      return false;
    }
    if (this.acknowledged.get(sourceKey) !== `${cursor.runtimeEpoch}\0${cursor.cursor}`) {
      return false;
    }
    return !this.ledger.meta(`pending-evidence-ack:${sourceKey}`);
  }

  private noteAcknowledged(sourceKey: string, runtimeEpoch: string, upTo: number): void {
    this.acknowledged.delete(sourceKey);
    this.acknowledged.set(sourceKey, `${runtimeEpoch}\0${upTo}`);
    if (this.acknowledged.size > 1_024) {
      const oldest = this.acknowledged.keys().next().value;
      if (oldest !== undefined) this.acknowledged.delete(oldest);
    }
  }

  private async pullNow(source: EvidenceSource): Promise<number> {
    let total = 0;
    const ackKey = `pending-evidence-ack:${source.sourceKey}`;
    const retryAck = async (): Promise<boolean> => {
      const pending = this.ledger.meta(ackKey);
      if (!pending) return true;
      try {
        const request = JSON.parse(pending) as Parameters<EvidenceSource["ack"]>[0];
        do {
          const retainedBodyIds = request.retainedBodyIds.slice(0, 10_000);
          const unavailableBodyIds = request.unavailableBodyIds.slice(0, 10_000);
          await source.ack({ ...request, retainedBodyIds, unavailableBodyIds });
          this.noteAcknowledged(source.sourceKey, request.runtimeEpoch, request.upTo);
          request.retainedBodyIds = request.retainedBodyIds.slice(retainedBodyIds.length);
          request.unavailableBodyIds = request.unavailableBodyIds.slice(unavailableBodyIds.length);
          this.ledger.transaction(() =>
            this.ledger.setMeta(
              ackKey,
              request.retainedBodyIds.length || request.unavailableBodyIds.length
                ? JSON.stringify(request)
                : "",
            ),
          );
        } while (request.retainedBodyIds.length || request.unavailableBodyIds.length);
        return true;
      } catch {
        return false;
      }
    };
    if (!(await retryAck())) return 0;
    for (let round = 0; round < 8 && !this.stopped; round++) {
      const cursor = this.ledger.cursor(source.sourceKey);
      const response = await source.read(cursor?.cursor ?? 0, cursor?.runtimeEpoch ?? null);
      if (response === "unsupported") {
        this.unsupported.set(source.sourceKey, Date.now());
        return total;
      }
      this.unsupported.delete(source.sourceKey);
      const startCursor =
        cursor && cursor.runtimeEpoch === response.runtimeEpoch ? cursor.cursor : 0;
      const fresh = response.entries.filter((entry) => entry.seq > startCursor);
      if (fresh.length === 0) {
        // Releases what a cursor adopted without an acknowledgment (a new
        // epoch) left on the producer; once accepted, a repeat is a no-op.
        if (
          cursor?.runtimeEpoch === response.runtimeEpoch &&
          this.acknowledged.get(source.sourceKey) !== `${cursor.runtimeEpoch}\0${cursor.cursor}`
        ) {
          const accepted = await source
            .ack({
              runtimeEpoch: cursor.runtimeEpoch,
              upTo: cursor.cursor,
              retainedBodyIds: [],
              unavailableBodyIds: [],
            })
            .then(
              () => true,
              () => false,
            );
          if (accepted) this.noteAcknowledged(source.sourceKey, cursor.runtimeEpoch, cursor.cursor);
        }
        if (!cursor || cursor.runtimeEpoch !== response.runtimeEpoch) {
          this.ledger.transaction(() =>
            this.ledger.setCursor(source.sourceKey, response.runtimeEpoch, response.nextCursor),
          );
        }
        return total;
      }
      const target = await this.options.environmentTarget(source.environmentId);
      const identity = target ? await this.registry.resolve(target).catch(() => null) : null;
      const result = await this.ingestion.ingest(
        {
          sourceKey: source.sourceKey,
          environmentId: source.environmentId,
          provider: source.provider,
          worktreeId: identity?.worktreeId ?? null,
        },
        fresh,
        response.capabilities,
        (id) => source.body(id),
      );
      // Cursor and body dispositions commit together. A failed acknowledgment
      // is retried before the next read, including after process restart.
      const ack = {
        runtimeEpoch: response.runtimeEpoch,
        upTo: response.nextCursor,
        retainedBodyIds: [...new Set(result.retainedBodyIds)],
        unavailableBodyIds: [...new Set(result.unavailableBodyIds)],
      };
      this.ledger.transaction(() => {
        this.ledger.setCursor(source.sourceKey, response.runtimeEpoch, response.nextCursor);
        this.ledger.setMeta(ackKey, JSON.stringify(ack));
      });
      const acknowledged = await retryAck();
      await this.afterIngest(
        source,
        result,
        identity ? { worktreeId: identity.worktreeId, incarnation: identity.incarnation } : null,
      );
      total += fresh.length;
      if (!acknowledged) break;
      if (response.entries.length < this.policies.policy.evidencePullEntries) break;
    }
    return total;
  }

  private async afterIngest(
    source: { environmentId: string; provider: string },
    result: IngestResult,
    worktree: { worktreeId: string; incarnation: string } | null,
  ): Promise<void> {
    const owner = worktree ? this.registry.ownerById(worktree.worktreeId) : null;
    const volumeTurns = new Set<string>();
    for (const operationId of result.dirtyOperations) {
      const op = this.ledger.operation(operationId);
      if (!op) continue;
      // Associate live operations with the backend turn running in their
      // thread, for that turn's recorded edit activity.
      if (op.history_mode === "live") {
        let turnId = this.ledger.meta(`opturn:${operationId}`);
        if (!turnId) {
          const logical = this.conversationThread(
            source.environmentId,
            source.provider,
            op.conversation_id,
          );
          turnId = logical
            ? (this.turns.activeTurn(source.environmentId, logical)?.turn_id ?? null)
            : null;
          if (turnId) {
            const linked = turnId;
            this.ledger.transaction(() => {
              this.ledger.setMeta(`opturn:${operationId}`, linked);
              const members = new Set(
                JSON.parse(this.ledger.meta(`turnops:${linked}`) ?? "[]") as string[],
              );
              members.add(operationId);
              this.ledger.setMeta(`turnops:${linked}`, JSON.stringify([...members].slice(-2_000)));
            });
          }
        }
        if (turnId) volumeTurns.add(turnId);
      }
      let window: { overlap: string; beforeQuality: string; afterQuality: string } | null = null;
      if (owner && MUTATING_TOOL_KINDS.has(op.tool_kind) && op.history_mode === "live") {
        const windowId = `win_${operationId}`;
        const terminal = ["succeeded", "failed", "denied", "cancelled"].includes(op.phase);
        const existing = this.ledger.window(windowId);
        if (!existing && op.phase !== "proposed" && op.phase !== "awaiting-approval") {
          owner.openWindow({
            windowId,
            operationId,
            turnId: op.turn_id,
            beforeQuality: "prior-observation",
            beforeSnapshotId: null,
            openedSeq: op.first_seen_seq,
          });
        }
        if (terminal) {
          owner.closeWindow({
            windowId,
            afterQuality: "after-terminal",
            afterSnapshotId: null,
            closedSeq: op.updated_seq,
            lifecycle: op.phase === "denied" ? "discarded" : "closed",
          });
        }
        const row = this.ledger.window(windowId);
        if (row)
          window = {
            overlap: row.overlap,
            beforeQuality: row.before_quality,
            afterQuality: row.after_quality,
          };
      }
      await this.measurements.recomputeOperation(operationId, worktree, window).catch((error) => {
        log.warn("measurement.failed", { error: formatLogError(error) });
      });
    }
    this.publishVolumes(volumeTurns, source.environmentId, worktree);
    await this.settleInterruptedTurns(result.dirtyOperations);
    for (const providerTurnId of result.dirtyProviderTurns) {
      const evidence = this.ledger.selectedEvidence("provider-turn", providerTurnId)[0];
      if (!evidence) continue;
      const frame = this.ledger.frame(evidence.frame_key);
      void frame;
      const binding = this.ledger.binding(evidence.frame_key.split("\0")[0]!);
      const conversationId = binding?.conversation_id ?? "unknown";
      const logical = this.conversationThread(
        source.environmentId,
        source.provider,
        conversationId,
      );
      const active = logical ? this.turns.activeTurn(source.environmentId, logical) : null;
      const turnId = active?.turn_id ?? providerTurnId;
      if (active)
        this.ledger.transaction(() =>
          this.ledger.setMeta(`pturn:${active.turn_id}`, providerTurnId),
        );
      await this.measurements
        .recomputeProviderTurn(providerTurnId, {
          environmentId: source.environmentId,
          conversationId,
          turnId,
          worktreeId: worktree?.worktreeId ?? `unresolved:${source.environmentId}`,
          incarnation: worktree?.incarnation ?? "unknown",
        })
        .catch(() => null);
    }
    this.publisher.drainOutbox();
  }

  private forgetVolumePrefix(segmentId: string): void {
    this.segmentVolumePrefixes.get(segmentId)?.volume.dispose();
    this.segmentVolumePrefixes.delete(segmentId);
  }

  private clearVolumePrefixes(): void {
    for (const prefix of this.segmentVolumePrefixes.values()) prefix.volume.dispose();
    this.segmentVolumePrefixes.clear();
  }

  private noteVolumeWrite(write: VolumeInputWrite): void {
    this.volumeItems.noteWrite(write);
    if (this.segmentVolumePrefixes.size === 0) return;
    if (write.kind === "retired" || write.kind === "turn-membership-changed") {
      this.clearVolumePrefixes();
      return;
    }
    if (write.kind === "turn-inserted") {
      for (const [id, prefix] of Array.from(this.segmentVolumePrefixes)) {
        if (prefix.threadId === write.threadId && prefix.ordinal >= write.ordinal) {
          this.forgetVolumePrefix(id);
        }
      }
      return;
    }
    const selection = write.kind === "selection" ? parseChangeResourceKey(write.key) : null;
    const operationId =
      write.kind === "operation"
        ? write.operationId
        : selection?.scope === "tool-effect" || selection?.scope === "tool-payload"
          ? selection.ownerId
          : null;
    const turnId =
      write.kind === "turn-operations"
        ? write.turnId
        : operationId && this.ledger.meta(`opturn:${operationId}`);
    const turn = turnId ? this.ledger.turn(turnId) : null;
    if (!turn) return;
    const prefix = this.segmentVolumePrefixes.get(turn.segment_id);
    if (prefix && turn.ordinal <= prefix.ordinal) this.forgetVolumePrefix(turn.segment_id);
  }

  /** Recorded edit activity per turn and per segment, in ledger order. */
  private publishVolumes(
    turnIds: Iterable<string>,
    environmentId: string,
    fallback: { worktreeId: string; incarnation: string } | null,
  ): void {
    const itemsOf = (turnId: string, history = false) =>
      this.volumeItems.items(
        turnId,
        () => {
          const operationIds: string[] = [];
          const selectionKeys: string[] = [];
          const items: Array<VolumeItem | null> = [];
          for (const id of JSON.parse(this.ledger.meta(`turnops:${turnId}`) ?? "[]") as string[]) {
            // A missing row is read again when it is written.
            operationIds.push(id);
            const op = this.ledger.operation(id);
            if (!op) continue;
            const read = this.measurements.operationVolumeItem(op);
            selectionKeys.push(...read.selectionKeys);
            items.push(read.item);
          }
          return { operationIds, selectionKeys, items };
        },
        { history },
      );
    const segments = new Map<string, { worktreeId: string; incarnation: string }>();
    for (const turnId of turnIds) {
      const turn = this.ledger.turn(turnId);
      const row = turn ? this.ledger.worktree(turn.worktree_id) : null;
      const worktree = row
        ? { worktreeId: row.id, incarnation: row.incarnation }
        : (fallback ?? { worktreeId: `unresolved:${environmentId}`, incarnation: "unknown" });
      this.measurements.publishVolumeItems(
        { kind: "turn", id: turnId },
        itemsOf(turnId),
        worktree,
        environmentId,
      );
      if (turn) segments.set(turn.segment_id, worktree);
    }
    for (const [segmentId, worktree] of segments) {
      const segment = this.ledger.segment(segmentId);
      if (!segment) continue;
      const prefix = this.segmentVolumePrefixes.get(segmentId) ?? {
        threadId: segment.thread_id,
        ordinal: -1,
        volume: new VolumeAccumulator(undefined, { spillPaths: true }),
      };
      this.segmentVolumePrefixes.delete(segmentId);
      const append = (volume: VolumeAccumulator, turnId: string) => {
        const items = itemsOf(turnId, true);
        this.segmentVolumeItemsVisited += items.length;
        volume.append(items);
      };
      try {
        // A page includes one lookahead row. Only the actual thread tail
        // remains mutable, even when reaching it takes several pages.
        const pageSize = 256;
        let volume: VolumeAccumulator;
        for (;;) {
          const turns = this.ledger.turnSegmentsForThread(
            segment.thread_id,
            prefix.ordinal,
            pageSize + 1,
          );
          this.segmentVolumeTurnsVisited += turns.length;
          for (const turn of turns.slice(0, -1)) {
            if (turn.segment_id === segmentId) append(prefix.volume, turn.turn_id);
            prefix.ordinal = turn.ordinal;
          }
          if (turns.length > pageSize) continue;
          volume = new VolumeAccumulator(prefix.volume);
          const last = turns.at(-1);
          if (last?.segment_id === segmentId) append(volume, last.turn_id);
          break;
        }
        this.measurements.publishVolumeFold(
          { kind: "segment", id: segmentId },
          volume.result(),
          worktree,
          environmentId,
        );
        this.segmentVolumePrefixes.set(segmentId, prefix);
        if (this.segmentVolumePrefixes.size > 8) {
          this.forgetVolumePrefix(this.segmentVolumePrefixes.keys().next().value!);
        }
      } catch (error) {
        prefix.volume.dispose();
        throw error;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Read APIs
  // -------------------------------------------------------------------------

  getView(input: {
    resourceKey: string;
    knownGeneration?: string;
    knownRevision?: number;
    pageSize?: number;
  }): ChangeViewResult {
    const projection = this.projections.project(
      input.resourceKey,
      input.pageSize ?? this.policies.policy.filePageRows,
    );
    if (!projection)
      return {
        kind: "error",
        error: { code: "invalid-request", reasonKey: "changes.error.invalid-request" },
      };
    if (projection.state === "deleted") return { kind: "deleted", resourceKey: input.resourceKey };
    if (
      input.knownGeneration !== undefined &&
      input.knownGeneration !== projection.ownerGeneration
    ) {
      return { kind: "reset", projection };
    }
    if (
      input.knownGeneration === projection.ownerGeneration &&
      input.knownRevision === projection.revision
    ) {
      return {
        kind: "unchanged",
        ownerGeneration: projection.ownerGeneration,
        revision: projection.revision,
      };
    }
    return { kind: "projection", projection };
  }

  /** Tool presentations for transcript rows, plus their summary projections. */
  getToolPresentations(input: {
    environmentId: string;
    provider: string;
    conversationId: string;
    callIds: readonly string[];
  }): {
    presentations: Record<string, CanonicalToolPresentation | null>;
    projections: Record<string, ChangeProjection>;
  } {
    const presentations: Record<string, CanonicalToolPresentation | null> = {};
    const projections: Record<string, ChangeProjection> = {};
    for (const callId of input.callIds.slice(0, 500)) {
      let nativeCallId = callId;
      let attemptId: string | undefined;
      // An occurrence-aware transcript can address an attempt without making
      // the shared domain depend on which adapter produced it.
      if (callId.startsWith("[")) {
        try {
          const tuple = JSON.parse(callId);
          if (
            Array.isArray(tuple) &&
            tuple.length === 2 &&
            tuple.every((item) => typeof item === "string")
          ) {
            nativeCallId = tuple[0]!;
            attemptId = tuple[1]!;
          }
        } catch {
          /* A plain native call id remains supported. */
        }
      }
      const operationId = operationIdFor({
        environmentId: input.environmentId,
        provider: input.provider,
        conversationId: input.conversationId,
        callId: nativeCallId,
        attemptId,
      });
      const op = this.ledger.operation(operationId);
      if (!op) {
        presentations[callId] = null;
        continue;
      }
      const keys = toolResourceKeys(operationId);
      const changes: CanonicalToolPresentation["changes"][number][] = [];
      const has = (key: string) => this.ledger.selection(key)?.measurement_id != null;
      const hasEffect = has(keys.effect);
      const hasPayload = has(keys.payload);
      const hasObservation = has(keys.observation);
      if (hasEffect)
        changes.push({ role: "effect", resourceKey: keys.effect, prominence: "primary" });
      if (hasPayload)
        changes.push({
          role: "payload",
          resourceKey: keys.payload,
          prominence: hasEffect ? "secondary" : "primary",
        });
      if (hasObservation) {
        changes.push({
          role: "observation",
          resourceKey: keys.observation,
          prominence: hasEffect || hasPayload ? "secondary" : "primary",
        });
      }
      presentations[callId] = {
        schemaVersion: 1,
        operationId,
        attemptId: op.attempt_id,
        revision: op.presentation_revision,
        toolKind: op.tool_kind as CanonicalToolPresentation["toolKind"],
        lifecycle: {
          phase: op.phase as CanonicalToolPresentation["lifecycle"]["phase"],
          executionOccurrence:
            op.execution_occurrence as CanonicalToolPresentation["lifecycle"]["executionOccurrence"],
        },
        changes,
      };
      for (const change of changes) {
        const projection = this.projections.project(change.resourceKey, 0);
        if (projection) projections[change.resourceKey] = projection;
      }
    }
    return { presentations, projections };
  }

  getHistory(input: {
    environmentId: string;
    logicalSessionKey: string;
    cursor?: string | null;
    pageSize?: number;
    /** Renderer history refreshes its tail; the public CLI keeps oldest-first paging. */
    newestFirst?: boolean;
  }): ChangesGetHistoryResult {
    const threadId = threadIdFor(input.environmentId, input.logicalSessionKey);
    const after = input.cursor
      ? Number(input.cursor)
      : input.newestFirst
        ? Number.MAX_SAFE_INTEGER
        : 0;
    if (!Number.isSafeInteger(after) || after < 0) {
      return {
        kind: "error",
        error: { code: "stale-cursor", reasonKey: "changes.error.stale-cursor" },
      };
    }
    const limit = Math.max(1, Math.min(input.pageSize ?? 50, 200));
    const rows = input.newestFirst
      ? this.ledger.recentTurnsForThread(threadId, after, limit + 1)
      : this.ledger.turnsForThread(threadId, after, limit + 1);
    const entries: ChangeHistoryEntry[] = rows.slice(0, limit).map((turn) => {
      const providerTurnId = this.ledger.meta(`pturn:${turn.turn_id}`);
      const keys = turnResourceKeys(turn.turn_id, providerTurnId);
      const presentation: CanonicalTurnPresentation = {
        schemaVersion: 1,
        turnId: turn.turn_id,
        revision: this.projections.revision(keys.turnNet),
        changes: [
          { role: "turn-net", resourceKey: keys.turnNet, prominence: "primary" },
          ...(keys.providerTurnDiff
            ? [
                {
                  role: "provider-turn-diff" as const,
                  resourceKey: keys.providerTurnDiff,
                  prominence: "secondary" as const,
                },
              ]
            : []),
          ...(this.ledger.selection(operationVolumeResourceKey(turn.turn_id))
            ? [
                {
                  role: "operation-volume" as const,
                  resourceKey: operationVolumeResourceKey(turn.turn_id),
                  prominence: "secondary" as const,
                },
              ]
            : []),
        ],
      };
      return {
        turnId: turn.turn_id,
        segmentId: turn.segment_id,
        lifecycle: turn.lifecycle,
        startedAt: turn.started_at,
        finishedAt: turn.finished_at,
        turnResourceKey: keys.turnNet,
        measurementId: this.historyMeasurementId(turn.lifecycle, keys.turnNet),
        presentation,
      };
    });
    const next = rows.length > limit ? String(rows[limit - 1]!.ordinal) : null;
    return { kind: "page", entries, nextCursor: next };
  }

  /**
   * The turn-net measurement a history entry names. A terminal turn commits
   * its lifecycle before its end measurement is compared and selected, so for
   * that window the selection still points at the provisional measurement.
   * Naming it would pair `finalized` with a measurement restore refuses
   * (`no-retained-endpoints`), so a terminal turn names nothing until its
   * selection has left the provisional one; a client re-reads, as it already
   * must while the turn runs. A running turn keeps its provisional id.
   */
  private historyMeasurementId(lifecycle: string, turnNetKey: string): string | null {
    const measurementId = this.ledger.selection(turnNetKey)?.measurement_id ?? null;
    if (!measurementId || !TERMINAL_TURN_LIFECYCLES.has(lifecycle)) return measurementId;
    return this.ledger.measurementFinality(measurementId) === "provisional" ? null : measurementId;
  }

  /**
   * The current thread segment's resource key, for the thread header. `null`
   * until a turn of the segment has reached the provider: a segment opened by
   * a dispatch that was refused, or one still being prepared, has no thread
   * measurement to wait for, and naming it would leave the header loading
   * forever.
   */
  threadResource(
    environmentId: string,
    logicalSessionKey: string,
  ): { segmentId: string; resourceKey: string } | null {
    const threadId = threadIdFor(environmentId, logicalSessionKey);
    const segment = this.ledger.currentSegment(threadId);
    if (!segment) return null;
    if (
      !this.ledger.latestMeasurement("segment", segment.segment_id, "thread-net") &&
      this.ledger.segmentTurnProgress(threadId, segment.segment_id) === "none"
    ) {
      return null;
    }
    return {
      segmentId: segment.segment_id,
      resourceKey: `thread-net/segment/${encodeURIComponent(segment.segment_id)}/live`,
    };
  }

  /**
   * Manual refresh with a freshness fence: settles only on an observation
   * newer than the request, or reports pending/failure. Never satisfied by an
   * older scan.
   */
  async refresh(input: { resourceKey: string }): Promise<ChangesRefreshResult> {
    const parts = parseChangeResourceKey(input.resourceKey);
    const token = `rf_${randomUUID()}`;
    if (!parts || parts.scope !== "environment-net" || parts.ownerKind !== "environment") {
      return {
        kind: "error",
        error: { code: "unsupported-capability", reasonKey: "changes.error.refresh-unsupported" },
        token: null,
      };
    }
    const before =
      this.projections.getFreshness(input.resourceKey)?.freshness.lastSuccessfulCheckAt ?? null;
    const requiredEpoch = this.projections.revision(input.resourceKey) + 1;
    const requestedAt = new Date().toISOString();
    (this.options.requestExplicitEnvironmentRefresh ?? this.options.requestEnvironmentRefresh)?.(
      parts.ownerId,
    );
    const deadline = Date.now() + this.policies.policy.manualRefreshDeadlineMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const freshness = this.projections.getFreshness(input.resourceKey);
      const checked = freshness?.freshness.lastSuccessfulCheckAt ?? null;
      // Only a pass that started after the request satisfies its fence.
      const started = freshness?.checkStartedAt ?? null;
      if (checked && checked !== before && started && started >= requestedAt) {
        return {
          kind: "settled",
          token,
          requiredObservationEpoch: requiredEpoch,
          projection: this.projections.project(input.resourceKey, 0),
        };
      }
      if (
        freshness?.freshness.lastAttemptAt &&
        freshness.freshness.lastAttemptAt >= requestedAt &&
        freshness.stale
      ) {
        return {
          kind: "error",
          error: { code: "capture-timeout", reasonKey: "changes.error.refresh-failed" },
          token,
        };
      }
    }
    return { kind: "pending", token, requiredObservationEpoch: requiredEpoch };
  }

  /** Legacy command-journal import: summary-only, no invented endpoints. */
  importLegacyJournal(input: {
    environmentId: string;
    provider: string;
    conversationId: string;
    records: ReadonlyMap<string, import("@orkestrator/protocol/tool-diff").MeasuredWorkspaceChange>;
  }): number {
    let imported = 0;
    for (const [callId, change] of input.records) {
      const operationId = operationIdFor({
        environmentId: input.environmentId,
        provider: input.provider,
        conversationId: input.conversationId,
        callId,
      });
      if (this.ledger.selection(toolResourceKeys(operationId).observation)) continue;
      this.measurements.importLegacySummary({
        operationId,
        environmentId: input.environmentId,
        conversationId: input.conversationId,
        worktreeId: `legacy:${input.environmentId}`,
        change,
      });
      imported++;
    }
    if (imported > 0) this.publisher.drainOutbox();
    return imported;
  }

  /** One scheduled pass, whose report is kept for the database summary. Never rejects. */
  async runRetentionPass(): Promise<void> {
    try {
      const report = await this.retention.run();
      this.retentionOutcome = { at: Date.now(), report };
      if (report.purgesWaiting) this.scheduleRetentionSoon();
    } catch (error) {
      // A pass still running at shutdown loses its database; that is no failure.
      if (this.stopped) return;
      this.retentionFailures += 1;
      this.retentionOutcome = { at: Date.now(), report: null };
      log.warn("retention.failed", { error: formatLogError(error, { message: false }) });
    }
  }

  /** The ledger's connection, for the database summary. */
  ledgerDatabase(): StorageDatabase {
    return this.options.database();
  }

  /** The last scheduled retention pass; passes run for a backlog are not counted. */
  lastRetention(): DatabaseRetentionSummary | null {
    const outcome = this.retentionOutcome;
    if (!outcome) return null;
    return {
      at: new Date(outcome.at).toISOString(),
      outcome: outcome.report ? "completed" : "failed",
      failedPasses: this.retentionFailures,
      report: outcome.report,
    };
  }

  /** Content-free diagnostics for operators. */
  diagnostics() {
    return {
      generation: this.generation,
      policyVersion: this.policies.policy.version,
      activeOwners: this.registry.activeOwners(),
      publisher: this.publisher.stats(),
      pendingPulls: this.pulls.size,
      retentionRefusingCaptures: this.retention.captureRefused,
      activeTurns: this.ledger.activeTurns().length,
      openWindows: this.ledger.allOpenWindows().length,
    };
  }

  providerTurnId(
    environmentId: string,
    provider: string,
    conversationId: string,
    turnId: string,
  ): string {
    return providerTurnIdFor({ environmentId, provider, conversationId, turnId });
  }
}
