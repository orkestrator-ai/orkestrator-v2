/**
 * What this process last read about coordinator work on other machines, for
 * the pending-work line (`pending-work.ts`).
 *
 * The status wakes already read every followed build and Multi Review there on
 * each 60 s sweep and on each change its machine relays; this keeps the answer
 * instead of asking again on every turn. In memory only: after a restart the
 * first sweep fills it, and records stuck before an update correct themselves.
 */
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";

import { buildPipelineStatus } from "./build-pipeline-status.js";
import type { DelegationOutcome } from "./delegation-decision.js";
import { runPhaseState } from "./pipeline-worker-runs.js";
import { record } from "./status-support.js";
import { type CoordinatorStatus, multiReviewStatus } from "./status-wakes.js";

/**
 * How long work on a machine that does not answer is still presented as a sure
 * wake: five missed sweeps. A link that drops and comes back stays inside it.
 */
export const REMOTE_WORK_UNREADABLE_MS = 5 * 60_000;

export interface RemoteWorkState {
  /** `gone`: its machine answered that it has no such record. */
  state: "running" | "paused" | "ended" | "gone";
  /** A paused build's notice, to tell whether it is still owed. */
  status?: Pick<CoordinatorStatus, "key" | "mode">;
}

interface Entry {
  /** When its machine last answered, or this process first looked. */
  since: number;
  episode?: string;
  value?: RemoteWorkState;
}

type Followed = Pick<
  CoordinatorWorkflowAssociation,
  "id" | "kind" | "resourceId" | "statusWakeEpisode"
>;

type WorkerRequest = Pick<CoordinatorWorkflowAssociation, "id" | "delegation">;

function stateOf(association: Followed, snapshot: unknown): RemoteWorkState | undefined {
  if (snapshot === null) return { state: "gone" };
  if (!record(snapshot) || typeof snapshot.phase !== "string") return undefined;
  const kind = association.kind === "build-pipeline" ? "build-pipeline" : "multi-review";
  // A phase this build does not know leaves the last answer to go stale.
  const state = runPhaseState(kind, snapshot.phase);
  if (state !== "paused") return state && { state };
  const read = kind === "build-pipeline" ? buildPipelineStatus : multiReviewStatus;
  const status = read(snapshot, association.resourceId);
  return {
    state: "paused",
    ...(status ? { status: { key: status.key, mode: status.mode } } : {}),
  };
}

function workerKey(nodeId: string, environmentId: string): string {
  return `${nodeId}\0${environmentId}`;
}

export class CoordinatorWorkReadings {
  private readonly entries = new Map<string, Entry>();
  private readonly names = new Map<string, string>();
  private readonly workerEnds = new Map<
    string,
    { requestedAt: string; outcome: DelegationOutcome }
  >();

  private entry(association: Followed, now: number): Entry {
    const known = this.entries.get(association.id);
    // A restarted build is a new episode: what was read before says nothing about it.
    if (known && known.episode === association.statusWakeEpisode) return known;
    const entry: Entry = {
      since: now,
      ...(association.statusWakeEpisode ? { episode: association.statusWakeEpisode } : {}),
    };
    this.entries.set(association.id, entry);
    return entry;
  }

  /** One read of a followed build or review: its snapshot, null when gone, or no answer. */
  note(association: Followed, read: { snapshot: unknown } | null | "unavailable", now: number) {
    const entry = this.entry(association, now);
    const value =
      read === "unavailable"
        ? undefined
        : stateOf(association, read === null ? null : read.snapshot);
    if (!value) return;
    entry.value = value;
    entry.since = now;
  }

  /** The followed run is over, as read for one of its workers. */
  noteOver(association: Followed, state: "ended" | "gone", now: number): void {
    const entry = this.entry(association, now);
    entry.value = { state };
    entry.since = now;
  }

  /**
   * The last answer about this record, and whether it still stands. An end is
   * final; anything else goes stale once its machine has been silent too long.
   */
  read(association: Followed, now: number): { value?: RemoteWorkState; stale: boolean } {
    const { value, since } = this.entry(association, now);
    const final = value?.state === "ended" || value?.state === "gone";
    return {
      ...(value ? { value } : {}),
      stale: !final && now - since >= REMOTE_WORK_UNREADABLE_MS,
    };
  }

  /**
   * How the pipeline worker of this request ended, or undefined while it goes on.
   * The request can stay open after that, while its machine's mail cannot be
   * collected (`reconcileRemoteDelegation`), but nothing waits on the worker.
   */
  noteWorkerEnd(association: WorkerRequest, outcome: DelegationOutcome | undefined): void {
    const requestedAt = association.delegation?.requestedAt;
    if (outcome && requestedAt) this.workerEnds.set(association.id, { requestedAt, outcome });
    else this.workerEnds.delete(association.id);
  }

  /** A new request joined this one: what was read before does not answer it. */
  forgetWorkerEnd(associationId: string): void {
    this.workerEnds.delete(associationId);
  }

  workerEnd(association: WorkerRequest): DelegationOutcome | undefined {
    const end = this.workerEnds.get(association.id);
    return end && end.requestedAt === association.delegation?.requestedAt ? end.outcome : undefined;
  }

  /** A worker's name, as its machine reports it. */
  noteWorkerName(nodeId: string, environmentId: string, name: string | undefined): void {
    if (name) this.names.set(workerKey(nodeId, environmentId), name);
  }

  workerName(nodeId: string, environmentId: string): string | undefined {
    return this.names.get(workerKey(nodeId, environmentId));
  }

  /** Forget what no live record needs, so no map outgrows the store. */
  retain(workflows: readonly CoordinatorWorkflowAssociation[]): void {
    const live = new Set<string>();
    const workers = new Set<string>();
    const requests = new Set<string>();
    for (const association of workflows) {
      if (!association.nodeId) continue;
      if (!association.terminalNotifiedAt) live.add(association.id);
      if (association.delegation?.state !== "running") continue;
      workers.add(workerKey(association.nodeId, association.resourceId));
      requests.add(association.id);
    }
    for (const id of Array.from(this.entries.keys())) if (!live.has(id)) this.entries.delete(id);
    for (const key of Array.from(this.names.keys())) if (!workers.has(key)) this.names.delete(key);
    for (const id of Array.from(this.workerEnds.keys()))
      if (!requests.has(id)) this.workerEnds.delete(id);
  }
}
