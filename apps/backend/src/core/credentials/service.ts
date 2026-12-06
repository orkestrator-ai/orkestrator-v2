import { CREDENTIAL_ANY_TAB } from "@orkestrator/protocol/agent-credentials";
import type {
  CredentialConnection,
  CredentialGrantRecord,
  CredentialOverview,
  CredentialRequestRecord,
  CredentialTabSnapshot,
  CredentialVaultStatus,
} from "@orkestrator/protocol/agent-credentials";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  CredentialAccess,
  grantUnusableReason,
  type CredentialApprovalInput,
  type CredentialCaller,
  type CredentialRequestInput,
} from "./access.js";
import { CredentialConnections, type ConnectionInput } from "./connections.js";
import { CredentialContext, type CredentialServiceOptions } from "./context.js";
import {
  CredentialOperations,
  type CredentialHttpRunInput,
  type CredentialOperationView,
  type CredentialRunInput,
} from "./operations.js";
import { publicRecord } from "./records.js";
import { nextCredentialSweepAt } from "./sweep-schedule.js";

const log = createLogger("credentials");

/**
 * How often the sweep polls while it has work with no due time (cleanups,
 * running operations) and checks for peer commits on the registry writer.
 * Expiries arm it for their own time. Every use checks expiry itself.
 */
const SWEEP_INTERVAL_MS = 5_000;
/** `setTimeout`'s largest delay; a later due time re-arms when this fires. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
/** Settled requests a tab snapshot still shows (declined, expired, …). */
const RECENT_SETTLED_MS = 10 * 60_000;

/**
 * Agent credentials: the one authority for saved connections, access
 * requests, grants and their uses (docs/architecture/agent-credentials.md).
 *
 * The service is split by responsibility: `CredentialConnections` (saved
 * values and their policy), `CredentialAccess` (requests, approval, grants,
 * lifecycle) and `CredentialOperations` (authorizing and running each use).
 * This facade wires them together and owns the expiry sweep.
 */
export class CredentialService {
  private readonly context: CredentialContext;
  readonly connections: CredentialConnections;
  readonly access: CredentialAccess;
  readonly operations: CredentialOperations;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the armed timer fires, on the context's clock. */
  private sweepDueAt: number | null = null;
  private workDueAt: number | null = null;
  private peerCheckAt: number | null = null;
  private sweptRevision: string | null = null;
  private retryAt: number | null = null;
  private readonly sweepIntervalMs: number;
  private started = false;
  private stopped = false;
  private recoversDeadOwners = false;
  private rescheduleQueued = false;
  private unsubscribeCommits: (() => void) | null = null;

  constructor(options: CredentialServiceOptions) {
    this.context = new CredentialContext(options);
    this.connections = new CredentialConnections(this.context);
    this.access = new CredentialAccess(this.context, this.connections);
    this.operations = new CredentialOperations(this.context, this.access, this.connections);
    const cancel = (grantIds: string[]) => this.operations.cancelForGrants(grantIds);
    this.connections.onGrantsEnded = (grantIds) => {
      // A connection change ended these grants: release their temporary
      // holdings too (none for connections) and stop their work.
      cancel(grantIds);
    };
    this.access.onGrantsEnded = cancel;
    this.operations.onRunningStarted = () => this.queueReschedule();
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  }

  get vaultStatus(): CredentialVaultStatus {
    return this.context.vaultStatus;
  }

  /**
   * Runs an initial sweep and schedules expiry and cleanup. The registry
   * writer also checks for peer commits while idle.
   */
  start(): void {
    if (!this.stopped && this.sweepIntervalMs > 0 && !this.started) {
      this.started = true;
      this.unsubscribeCommits = this.context.records.onCommit(() => this.queueReschedule());
    }
    this.sweep();
  }

  /** When the sweep timer fires, on the context's clock, or null when none is armed. */
  get nextSweepAt(): number | null {
    return this.sweepTimer ? this.sweepDueAt : null;
  }

  /**
   * Settles what a previous process left: its temporary values are gone, so
   * its temporary grants end; its open operations cannot be resumed. Only the
   * registry writer runs this after checking which owners are still live.
   */
  async reconcileStartup(): Promise<void> {
    this.recoversDeadOwners = true;
    try {
      this.sweptRevision = this.context.records.revisionToken();
      this.access.invalidateEarlierTemporaryGrants();
      await Promise.all([
        this.operations.reconcileStartup(),
        this.connections.cleanRetiredEntries(),
      ]);
    } finally {
      this.reschedule();
    }
  }

  /** The explicit stop (invariant 15): timers, waiters and running work. */
  stop(): void {
    this.stopped = true;
    this.unsubscribeCommits?.();
    this.unsubscribeCommits = null;
    this.clearSweepTimer();
    this.context.wakeAll();
    this.operations.stop();
  }

  sweep(): void {
    if (this.stopped) return;
    this.workDueAt = null;
    try {
      if (this.recoversDeadOwners) this.sweptRevision = this.context.records.revisionToken();
      this.access.sweep();
      this.operations.reconcileRunning();
      if (this.recoversDeadOwners) this.access.invalidateEarlierTemporaryGrants();
      this.retryAt = null;
      void Promise.all([
        this.connections.cleanRetiredEntries(),
        this.recoversDeadOwners
          ? this.operations.reconcileStartup()
          : this.operations.cleanMaterializations(),
      ])
        .catch((error: unknown) => {
          log.warn("sweep.failed", { error: formatLogError(error) });
        })
        .finally(() => this.reschedule());
    } catch (error) {
      log.warn("sweep.failed", { error: formatLogError(error) });
      this.retryAt = this.context.now() + this.sweepIntervalMs;
    }
    this.reschedule();
  }

  /** After a commit: reschedule once the writing code (and any enclosing transaction) is done. */
  private queueReschedule(): void {
    if (this.rescheduleQueued) return;
    this.rescheduleQueued = true;
    queueMicrotask(() => {
      this.rescheduleQueued = false;
      this.reschedule();
    });
  }

  private reschedule(): void {
    if (!this.started || this.stopped) return;
    const now = this.context.now();
    let due: number | null;
    try {
      due = nextCredentialSweepAt(this.context.records, {
        now,
        monotonic: this.context.monotonic(),
        bootId: this.context.bootId,
        intervalMs: this.sweepIntervalMs,
        running: this.operations.hasRunning,
        recoversDeadOwners: this.recoversDeadOwners,
      });
    } catch (error) {
      log.warn("sweep.failed", { error: formatLogError(error) });
      due = now + this.sweepIntervalMs;
    }
    // Preserve an earlier poll across commits so frequent writes cannot
    // postpone cleanup. Clear it when the most recent scan finds no work.
    this.workDueAt = due === null ? null : Math.min(due, this.workDueAt ?? due);
    if (this.recoversDeadOwners) this.peerCheckAt ??= now + this.sweepIntervalMs;
    this.armSweepTimer();
  }

  private armSweepTimer(): void {
    if (!this.started || this.stopped) return;
    const due = this.retryAt ?? Math.min(this.workDueAt ?? Infinity, this.peerCheckAt ?? Infinity);
    if (due === Infinity) {
      this.clearSweepTimer();
      return;
    }
    if (this.sweepTimer && this.sweepDueAt === due) return;
    this.clearSweepTimer();
    this.sweepDueAt = due;
    this.sweepTimer = setTimeout(
      () => {
        this.sweepTimer = null;
        this.sweepDueAt = null;
        this.onSweepTimer();
      },
      Math.min(MAX_TIMER_DELAY_MS, Math.max(0, due - this.context.now())),
    );
    this.sweepTimer.unref?.();
  }

  private onSweepTimer(): void {
    const now = this.context.now();
    if (this.retryAt !== null && now < this.retryAt) {
      this.armSweepTimer();
      return;
    }
    const peerCheckDue = this.peerCheckAt !== null && this.peerCheckAt <= now;
    if (peerCheckDue) this.peerCheckAt = now + this.sweepIntervalMs;
    if (this.retryAt !== null || (this.workDueAt !== null && this.workDueAt <= now)) {
      this.sweep();
      return;
    }
    if (peerCheckDue) {
      try {
        if (this.context.records.revisionToken() !== this.sweptRevision) {
          this.sweep();
          return;
        }
      } catch (error) {
        log.warn("sweep.failed", { error: formatLogError(error) });
      }
    }
    this.armSweepTimer();
  }

  private clearSweepTimer(): void {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    this.sweepDueAt = null;
  }

  // --- Agent side ---------------------------------------------------------------

  requestAccess(
    caller: CredentialCaller,
    input: CredentialRequestInput,
  ): Promise<CredentialRequestRecord> {
    return this.access.createRequest(caller, input);
  }

  getRequest(caller: CredentialCaller, requestId: string, waitMs: number) {
    return this.access.getRequest(caller, requestId, waitMs);
  }

  listCallerGrants(caller: CredentialCaller): CredentialGrantRecord[] {
    return this.access.listCallerGrants(caller);
  }

  runCommand(
    caller: CredentialCaller,
    input: CredentialRunInput,
  ): Promise<CredentialOperationView> {
    return this.operations.runCommand(caller, input);
  }

  httpRequest(
    caller: CredentialCaller,
    input: CredentialHttpRunInput,
  ): Promise<CredentialOperationView> {
    return this.operations.httpRequest(caller, input);
  }

  getOperation(caller: CredentialCaller, operationId: string, waitMs: number) {
    return this.operations.wait(caller, operationId, waitMs);
  }

  cancelOperation(caller: CredentialCaller, operationId: string) {
    return this.operations.cancel(caller, operationId);
  }

  // --- Person side ---------------------------------------------------------------

  /** One environment's (or tab's) requests and grants, for the in-task card. */
  tabSnapshot(input: {
    environmentId: string;
    tabId?: string;
    projectId?: string;
  }): CredentialTabSnapshot {
    const now = this.context.now();
    const requests = this.context.records
      .listRequests(input.environmentId)
      .filter(
        (request) =>
          (!input.tabId || request.tabId === input.tabId || request.tabId === CREDENTIAL_ANY_TAB) &&
          (request.state === "pending" ||
            (request.decidedAt ?? request.createdAt) > now - RECENT_SETTLED_MS),
      )
      .map((request) => {
        const view = publicRecord(request);
        return view.state === "pending" && view.expiresAt <= now
          ? { ...view, state: "expired" as const }
          : view;
      });
    const grants = this.context.records
      .listGrants(input.environmentId)
      .filter((grant) => grantUnusableReason(this.context, grant) === null)
      .map((grant) => publicRecord(grant));
    const projectId = input.projectId ?? requests[0]?.projectId ?? grants[0]?.projectId ?? null;
    return {
      requests,
      grants,
      connections: projectId ? this.connections.listForProject(projectId) : [],
      vault: this.context.vaultStatus,
    };
  }

  overview(): CredentialOverview {
    const busy = new Set(
      this.context.records
        .listOperations()
        .filter((operation) => operation.state === "reserved" || operation.state === "running")
        .map((operation) => operation.grantId),
    );
    return {
      vault: this.context.vaultStatus,
      connections: this.connections.list(),
      grants: this.context.records
        .listGrants()
        .filter((grant) => {
          const open = busy.has(grant.id);
          const reason = grantUnusableReason(this.context, grant, open);
          return reason === null || (open && reason.code === "VALUE_UNAVAILABLE");
        })
        .sort((left, right) => right.issuedAt - left.issuedAt)
        .map((grant) => publicRecord(grant)),
      operations: this.operations.overview(),
    };
  }

  approve(input: CredentialApprovalInput) {
    return this.access.approve(input);
  }

  decline(input: { requestId: string; revision: number }) {
    return this.access.decline(input);
  }

  revokeGrant(grantId: string) {
    return this.access.revoke(grantId);
  }

  createConnection(input: ConnectionInput & { value: unknown }): Promise<CredentialConnection> {
    return this.connections.create(input);
  }

  updateConnection(input: { id: string; revision: number } & Partial<ConnectionInput>) {
    return this.connections.update(input);
  }

  replaceConnectionValue(input: { id: string; value: unknown }) {
    return this.connections.replaceValue(input);
  }

  deleteConnection(id: string) {
    return this.connections.delete(id);
  }

  // --- Lifecycle ------------------------------------------------------------------

  conversationRetired(
    environmentId: string,
    logicalSessionKey: string,
    providerSessionId: string,
  ): void {
    const prefix = `env-${environmentId}:`;
    if (!this.stopped && logicalSessionKey.startsWith(prefix)) {
      this.access.conversationRetired(
        environmentId,
        logicalSessionKey.slice(prefix.length),
        providerSessionId,
      );
    }
  }

  tabClosed(environmentId: string, tabId: string): void {
    this.access.tabClosed(environmentId, tabId);
  }

  environmentDeleted(environmentId: string): void {
    this.operations.cancelEnvironment(environmentId);
    this.access.environmentDeleted(environmentId);
    this.context.records.deleteEnvironment(environmentId);
    this.context.announce(environmentId);
  }
}
