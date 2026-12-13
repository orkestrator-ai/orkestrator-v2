import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import { publicActionCommand } from "@orkestrator/protocol/contract/domains/public-api";
import {
  FLEET_UPDATE_LIMITS,
  getHostMaintenanceCommand,
  requestHostUpdateCheckCommand,
  type FleetSnapshot,
  type FleetTarget,
  type startFleetUpdateCommand,
} from "@orkestrator/protocol/contract/domains/system";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  isBackendId,
  isProvisionalBackendId,
  parseBackendId,
} from "@orkestrator/protocol/federation";
import {
  HOST_UPDATE_IDLE_WAIT,
  isActiveHostUpdateJob,
  isHostMaintenanceSnapshot,
  isHostVersion,
} from "@orkestrator/protocol/host-maintenance";
import {
  PUBLIC_ACTIONS,
  PUBLIC_API_SCHEMA_VERSION,
  isPublicActionResponse,
  isPublicNamespace,
  isPublicRequestId,
} from "@orkestrator/protocol/public-api";
import {
  intentFingerprint,
  isActiveRecord,
  operationStatus,
  requestKey,
  type PublicOperationRecord,
} from "../public-api/operation-ledger.js";
import type { CommandContext } from "./context.js";

type Batch = NonNullable<PublicOperationRecord["fleet"]>;
type Target = Batch["targets"][number];
type State = FleetTarget["state"];
const action = "host.update.apply";
const scope = "fleet";
const checkMs = 90_000;
const observationGraceMs = 3600000;
const maxCallMs = 15000;
const pending = (state: State) => state === "queued" || state === "checking";
const observing = (state: State) => state === "submitting" || state === "accepted";
/** Codes a host answers before it creates a job: the target can never update. */
const UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  "unsupported",
  "capability-unavailable",
  "backend-incompatible",
  "node-unsupported",
  "unknown-command",
]);
/** Codes a host answers before it creates a job, for this request only. */
const REFUSED_CODES: ReadonlySet<string> = new Set([
  "invalid-input",
  "input-too-large",
  "empty-input",
  "unknown-option",
  "not-found",
  "conflict",
  "request-conflict",
  "revision-conflict",
  "namespace-expired",
  "namespace-closed",
  "store-capacity",
  "not-ready",
  "target-mismatch",
]);

/** The state a typed refusal proves, or null when the host may have created a job. */
function refusal(code: unknown): State | null {
  if (code === "busy") return "busy";
  if (typeof code !== "string") return null;
  if (UNSUPPORTED_CODES.has(code)) return "unsupported";
  return REFUSED_CODES.has(code) ? "failed" : null;
}

function aggregate(batch: Batch) {
  const states = batch.targets.map((t) => t.state);
  if (states.some(pending)) return { state: "running", stage: "checking" } as const;
  if (states.some(observing)) return { state: "running", stage: "observing" } as const;
  const good = states.filter((s) => s === "current" || s === "succeeded").length;
  const state = good === states.length ? "succeeded" : good ? "partial" : "failed";
  return {
    state,
    stage: states.includes("unknown") ? "unconfirmed" : state,
    completedAt: new Date().toISOString(),
  } as const;
}

/** A durable batch is a fleet-scoped host update. Each host owns a separate
 * host-scoped operation. Only the winner of a persisted transition sends.
 * In particular a recovered submitting target can ONLY issue reads. */
export class FleetUpdateCoordinator {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private again = false;
  private stopped = false;
  private readonly abort = new AbortController();

  constructor(
    private readonly context: CommandContext,
    private readonly localAction: (args: Record<string, unknown>) => unknown,
    private readonly now: () => number = Date.now,
    /** The longest one host call may take before the next pass tries again. */
    private readonly callMs = maxCallMs,
  ) {}

  private get ledger() {
    return this.context.storage.publicOperations;
  }
  private async identity() {
    return (await this.context.storage.previewServices.getPreviewBackendIdentity()).instanceId;
  }

  async submit(args: ArgsOf<typeof startFleetUpdateCommand>) {
    const { installationId, namespace, nodeIds, drain, maxWaitSeconds, requestId } = args;
    if (
      this.stopped ||
      installationId !== (await this.identity()) ||
      !isPublicRequestId(requestId) ||
      !isPublicNamespace(namespace) ||
      !Number.isInteger(maxWaitSeconds) ||
      maxWaitSeconds < HOST_UPDATE_IDLE_WAIT.minSeconds ||
      maxWaitSeconds > HOST_UPDATE_IDLE_WAIT.maxSeconds ||
      !nodeIds.length ||
      nodeIds.length > FLEET_UPDATE_LIMITS.maxTargets ||
      nodeIds.join("").length > FLEET_UPDATE_LIMITS.maxIdCharacters ||
      new Set(nodeIds).size !== nodeIds.length ||
      nodeIds.some((id) => !isBackendId(id) || isProvisionalBackendId(id))
    )
      throw new Error("Invalid fleet update selection or restart policy");
    const order = nodeIds.filter((id) => id !== installationId);
    if (nodeIds.includes(installationId)) order.push(installationId);
    const fleet: Batch = {
      installationId,
      drain,
      maxWaitSeconds,
      targets: order.map((nodeId) => ({ nodeId, state: "queued" })),
    };
    const { record } = await this.ledger.admitPublicOperation({
      authority: "operator",
      action,
      scope,
      requestId,
      namespace,
      requestKey: requestKey("operator", action, scope, requestId),
      fingerprint: intentFingerprint(action, { installationId, drain, maxWaitSeconds, nodeIds }),
      fleet,
      generation: this.context.storage.getResourceGeneration(),
    });
    this.wake();
    return record.operationId;
  }

  async read(requestId?: string): Promise<FleetSnapshot> {
    if (requestId !== undefined && !isPublicRequestId(requestId))
      throw new Error("Invalid request ID");
    const installationId = await this.identity();
    const namespace = (await this.ledger.publicOperationNamespaces()).current;
    const row =
      requestId === undefined
        ? await this.latest()
        : await this.ledger.findPublicOperationByKey(
            requestKey("operator", action, scope, requestId),
          );
    if (!row?.fleet || row.fleet.installationId !== installationId)
      return { installationId, namespace, operation: null };
    return {
      installationId,
      namespace,
      operation: {
        ...operationStatus(row),
        drain: row.fleet.drain,
        maxWaitSeconds: row.fleet.maxWaitSeconds,
        actions: isActiveRecord(row) ? ["refresh"] : ["review"],
        targets: row.fleet.targets.map(({ nodeId, state, observedRevision, jobId, settledAt }) => ({
          nodeId,
          state,
          ...(observedRevision === undefined ? {} : { observedRevision }),
          ...(jobId === undefined ? {} : { jobId }),
          ...(settledAt === undefined ? {} : { settledAt }),
        })),
      },
    };
  }

  private latest() {
    return this.ledger.latestPublicOperation("operator", action, scope);
  }

  wake() {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.again = false;
    this.running = this.pass()
      .catch(() => true)
      .then((active) => {
        this.running = undefined;
        if (!this.stopped && (active || this.again)) {
          this.timer = setTimeout(() => this.wake(), this.again ? 0 : 1500);
          this.timer.unref?.();
        }
      });
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.abort.abort();
    await this.running;
  }

  private async pass() {
    const row = await this.latest();
    if (!row?.fleet || !isActiveRecord(row) || row.fleet.installationId !== (await this.identity()))
      return false;
    const batch = row.fleet;
    const waitForLeaves = batch.targets.some(
      (t) => t.nodeId !== batch.installationId && pending(t.state),
    );
    const results = await Promise.allSettled(
      batch.targets.map(async (target, index) => {
        if (this.stopped || (waitForLeaves && target.nodeId === batch.installationId)) return;
        if (pending(target.state) || observing(target.state))
          await this.advance(row.operationId, batch, index, target);
      }),
    );
    return (
      results.some((r) => r.status === "rejected") ||
      batch.targets.some((t) => pending(t.state) || observing(t.state))
    );
  }

  private async advance(operationId: string, batch: Batch, index: number, target: Target) {
    const nodeId = target.nodeId;
    const local = nodeId === batch.installationId;
    const requestId = "fleet-" + operationId + "-" + index;
    let current = target;
    const move = async (state: State, extra: Partial<Target> = {}) => {
      if (this.stopped) return false;
      let won = false;
      const next: Target = {
        ...current,
        ...extra,
        state,
        // Wall-clock time, so a client can tell later host activity from this result.
        ...(pending(state) || observing(state) ? {} : { settledAt: new Date().toISOString() }),
      };
      await this.ledger.updatePublicOperation(operationId, (row) => {
        const entry = row.fleet?.targets[index];
        if (
          this.stopped ||
          !row.fleet ||
          !entry ||
          entry.nodeId !== nodeId ||
          entry.state !== current.state ||
          entry.checkedAt !== current.checkedAt ||
          entry.deadline !== current.deadline
        )
          return null;
        row.fleet.targets[index] = next;
        won = true;
        return {
          ...row,
          ...aggregate(row.fleet),
          generation: this.context.storage.getResourceGeneration(),
        };
      });
      if (won) {
        current = next;
        batch.targets[index] = next;
        if (pending(target.state) && !pending(state)) this.again = true;
      }
      return won;
    };
    const connecting = new Error("Connecting");
    const unavailable = new Error("Machine offline");
    const timeout = new Error("Deadline reached");
    const link = () => {
      const nodes = this.context.nodes;
      const remote = nodes && !nodes.isLeaf() ? nodes.link(parseBackendId(nodeId)) : null;
      if (remote?.view?.state === "connecting") throw connecting;
      if (!remote?.connected || remote.hello?.installationId !== nodeId) throw unavailable;
      return remote;
    };
    const bounded = async (fn: () => unknown, finalRead = false) => {
      const remaining = finalRead ? this.callMs : current.deadline! - this.now();
      if (remaining <= 0 || this.stopped) throw timeout;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel: () => void = () => {};
      const limit = new Promise<never>((_, reject) => {
        cancel = () => reject(timeout);
        timer = setTimeout(cancel, Math.min(remaining, this.callMs));
        this.abort.signal.addEventListener("abort", cancel, { once: true });
      });
      try {
        return await Promise.race([fn(), limit]);
      } finally {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", cancel);
      }
    };
    const snapshot = async (check = false) => {
      const value = await bounded(() => {
        if (local)
          return check
            ? this.context.hostMaintenance?.requestCheck()
            : this.context.hostMaintenance?.snapshot();
        return link().invokeCommand(
          check ? requestHostUpdateCheckCommand : getHostMaintenanceCommand,
          {},
          { signal: this.abort.signal },
        );
      });
      if (!isHostMaintenanceSnapshot(value) || !Number.isSafeInteger(value.revision))
        throw new Error("Invalid maintenance snapshot");
      return value;
    };
    const host = async (version?: string) => {
      const name = version ? action : "run.get";
      const args = {
        schemaVersion: PUBLIC_API_SCHEMA_VERSION,
        action: name,
        actionVersion: PUBLIC_ACTIONS[name].version,
        ...(version
          ? {
              request: { requestId },
              input: {
                confirm: true,
                version,
                drain: batch.drain,
                ...(batch.drain === "when-idle" ? { maxWaitSeconds: batch.maxWaitSeconds } : {}),
              },
            }
          : { input: { requestId, action } }),
      };
      const response = await bounded(
        () =>
          local
            ? this.localAction(args)
            : link().invokeCommand(publicActionCommand, args, { signal: this.abort.signal }),
        !version,
      );
      if (
        !isPublicActionResponse(response) ||
        response.backend?.installationId !== nodeId ||
        response.action !== name
      )
        return;
      const receipt = response.receipt;
      if (!receipt) {
        // Without a receipt only a typed refusal proves the host created no
        // job. Anything else stays under observation by the same request ID.
        const refused = version && !response.ok ? refusal(response.error.code) : null;
        if (refused) await move(refused);
        return;
      }
      if (receipt.action !== action || receipt.requestId !== requestId) return;
      if (receipt.state === "unknown") return;
      // The host's operation ended without an outcome. Never resubmit; say so now.
      if (receipt.state === "interrupted") {
        await move("unknown");
        return;
      }
      const jobId = typeof receipt.result?.jobId === "string" ? receipt.result.jobId : undefined;
      const evidence = jobId === undefined ? {} : { jobId };
      if (
        receipt.state === "failed" ||
        receipt.state === "cancelled" ||
        receipt.state === "partial"
      ) {
        if (receipt.stage === "postponed") await move("postponed", evidence);
        else if (receipt.state === "cancelled") await move("cancelled", evidence);
        else if (jobId !== undefined) await move("failed", evidence);
        else {
          // A failure without a job may come after the host created one (its
          // receipt write failed). Only a typed refusal settles it now.
          const refused = refusal(receipt.error?.code);
          if (refused) await move(refused);
        }
        return;
      }
      if (jobId === undefined) return;
      if (receipt.state === "succeeded") await move("succeeded", evidence);
      else if (current.state === "submitting")
        await move("accepted", {
          ...evidence,
          deadline:
            this.now() +
            observationGraceMs +
            (batch.drain === "when-idle" ? batch.maxWaitSeconds * 1000 : 0),
        });
    };
    try {
      if (
        current.state === "queued" &&
        !(await move("checking", { deadline: this.now() + checkMs }))
      )
        return;
      if (observing(current.state)) {
        // Even after a long outage, look up the exact request once more before
        // declaring missing evidence. A host may have finished while we were down.
        await host();
        if (observing(current.state) && this.now() >= current.deadline!) await move("unknown");
        return;
      }
      let reading = await snapshot();
      if (isActiveHostUpdateJob(reading.job)) {
        await move("busy", { observedRevision: reading.revision });
        return;
      }
      if (!reading.updater.available && local && reading.updater.kind !== "none") return;
      if (!reading.updater.available) {
        await move("unsupported", { observedRevision: reading.revision });
        return;
      }
      if (current.checkedAt === undefined) {
        if (
          !(await move("checking", {
            checkedAt: Date.parse(reading.updater.checkedAt ?? "") || null,
            observedRevision: reading.revision,
          }))
        )
          return;
        if (!reading.checkRequest) {
          try {
            reading = await snapshot(true);
          } catch (error) {
            // The host may still be checking, and a reply that never came
            // (a per-call timeout) is no different: recover from a newer
            // snapshot until the check deadline. Never check again.
            if (incompatibility(error, "request_host_update_check") || error === unavailable)
              throw error;
            return;
          }
        }
      }
      if (reading.checkRequest) return;
      const observed = { observedRevision: reading.revision };
      if (isActiveHostUpdateJob(reading.job)) {
        await move("busy", observed);
        return;
      }
      const updater = reading.updater;
      if (!updater.available) {
        await move("unsupported", observed);
        return;
      }
      if (updater.checkError) {
        await move("failed", observed);
        return;
      }
      if (
        !updater.checkedAt ||
        !Number.isFinite(Date.parse(updater.checkedAt)) ||
        Date.parse(updater.checkedAt) === current.checkedAt
      )
        return;
      if (updater.updateAvailable === false) {
        await move("current", observed);
        return;
      }
      if (updater.updateAvailable !== true || !isHostVersion(updater.latestVersion)) {
        await move("failed", observed);
        return;
      }
      if (this.now() >= current.deadline!) {
        await move("timeout", observed);
        return;
      }
      if (await move("submitting", { ...observed, deadline: this.now() + checkMs }))
        await host(updater.latestVersion);
    } catch (error) {
      if (this.stopped) return;
      if (observing(current.state)) {
        if (this.now() >= current.deadline!) await move("unknown");
        else if (current.state === "submitting" && incompatibility(error, "public_action"))
          await move("unsupported");
        return;
      }
      if (error === connecting) return;
      if (
        incompatibility(error, "get_host_maintenance") ||
        incompatibility(error, "request_host_update_check")
      ) {
        await move("unsupported");
        return;
      }
      if (this.now() >= current.deadline!) {
        await move("timeout");
        return;
      }
      // One slow call before the deadline: the next pass reads again.
      if (error === timeout) return;
      if (error === unavailable) {
        await move("offline");
        return;
      }
      await move("failed");
    }
  }
}
