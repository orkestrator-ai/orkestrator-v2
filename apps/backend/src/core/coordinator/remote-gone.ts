/**
 * Which records of work on other nodes are over because the work is gone there.
 *
 * Cleanup (`workflow-retention.ts`) reads local resources itself, but cannot
 * know whether a remote environment, review or pipeline still exists, so it
 * keeps every remote record. Without this check those records are never
 * cleared, even once the user has deleted the worker, and fill the store every
 * project shares. A sweep asks each node about its records and marks the ones
 * whose work the node says it no longer has (`remoteGoneAt`).
 *
 * Only the node's own "there is no such record" counts. A node that is
 * offline, or a read that fails, is no news. Asking costs nothing until the
 * store is half full, and is bounded per sweep after that.
 */
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { createLogger } from "@orkestrator/protocol/logger";

import type { StorageService } from "../storage/index.js";
import type { CoordinatorRemoteAccess, RemoteWork } from "./remote.js";
import {
  COORDINATOR_WORKFLOW_REPLAY_WINDOW_MS,
  MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS,
} from "./workflow-retention.js";

const log = createLogger("coordinator");

/** Stored records from which remote work is checked; below it cleanup is far off. */
export const REMOTE_GONE_CHECK_RECORDS = MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS / 2;

/** Pieces of remote work asked about per sweep. */
export const REMOTE_GONE_CHECK_BATCH = 16;

/**
 * How long an answer (or a failed read) stands before the same work is asked
 * about again, unless its node announces a deletion first (`noteDeleted`).
 */
export const REMOTE_GONE_RECHECK_MS = 60 * 60 * 1000;

interface Target {
  nodeId: string;
  work: RemoteWork;
  associationIds: string[];
}

export interface CoordinatorRemoteGoneHost {
  storage: StorageService;
  now(): number;
  remote(): CoordinatorRemoteAccess | null;
}

function targetKey(nodeId: string, work: RemoteWork): string {
  return [nodeId, work.kind, work.id].join("\0");
}

/** The work whose absence ends this record, or null when nothing needs asking. */
export function remoteWorkOf(
  association: CoordinatorWorkflowAssociation,
  now: number,
): RemoteWork | null {
  if (
    !association.nodeId ||
    association.nodeRelease ||
    association.remoteGoneAt ||
    association.pending
  )
    return null;
  // Kept for request replay whatever the answer, and an environment this new
  // may not have been saved on its node yet.
  const createdAt = Date.parse(association.createdAt);
  if (Number.isFinite(createdAt) && now - createdAt < COORDINATOR_WORKFLOW_REPLAY_WINDOW_MS)
    return null;
  if (association.kind === "environment")
    return { kind: "environment", id: association.resourceId };
  if (association.kind !== "build-pipeline" && association.kind !== "multi-review") return null;
  if (association.createdEnvironmentId)
    return { kind: "environment", id: association.createdEnvironmentId };
  // `pipeline-origin.ts` settles these: the environment may still be coming.
  if (association.createsEnvironment) return null;
  return { kind: association.kind, id: association.resourceId };
}

export class CoordinatorRemoteGone {
  /** When each piece of work was last asked about, by target key. */
  private readonly checkedAt = new Map<string, number>();
  /** Work its node announced as deleted since the last sweep, asked about first. */
  private readonly deleted = new Set<string>();

  constructor(private readonly host: CoordinatorRemoteGoneHost) {}

  /**
   * A node announced that this work was deleted. The event only ends the
   * cooldown: the next sweep still asks the node before it marks anything. A
   * review or pipeline is also gone with the environment it ran in, which its
   * record here does not name, so a deleted environment ends the cooldown of
   * every one on that node.
   */
  noteDeleted(nodeId: string, work: RemoteWork): void {
    const key = targetKey(nodeId, work);
    this.checkedAt.delete(key);
    // Each sweep drops what it has no record of; between sweeps the set is bounded here.
    if (this.deleted.size < MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS) this.deleted.add(key);
    if (work.kind !== "environment") return;
    const workflows = (["build-pipeline", "multi-review"] as const).map((kind) =>
      targetKey(nodeId, { kind, id: "" }),
    );
    for (const checked of Array.from(this.checkedAt.keys()))
      if (workflows.some((prefix) => checked.startsWith(prefix))) this.checkedAt.delete(checked);
  }

  async reconcile(workflows: readonly CoordinatorWorkflowAssociation[]): Promise<void> {
    const remote = this.host.remote();
    if (!remote?.workGone || workflows.length < REMOTE_GONE_CHECK_RECORDS) {
      this.checkedAt.clear();
      this.deleted.clear();
      return;
    }
    const now = this.host.now();
    const targets = new Map<string, Target>();
    for (const association of workflows) {
      const work = remoteWorkOf(association, now);
      if (!work) continue;
      const nodeId = association.nodeId!;
      const key = targetKey(nodeId, work);
      const target = targets.get(key);
      if (target) target.associationIds.push(association.id);
      else targets.set(key, { nodeId, work, associationIds: [association.id] });
    }
    for (const key of Array.from(this.checkedAt.keys()))
      if (!targets.has(key)) this.checkedAt.delete(key);
    for (const key of Array.from(this.deleted)) if (!targets.has(key)) this.deleted.delete(key);

    const due = [...targets]
      .map(([key, target]) => ({
        key,
        target,
        deleted: this.deleted.has(key),
        at: this.checkedAt.get(key) ?? -Infinity,
      }))
      .filter(({ at }) => now - at >= REMOTE_GONE_RECHECK_MS)
      .sort(
        (left, right) =>
          Number(right.deleted) - Number(left.deleted) ||
          (left.at === right.at ? 0 : left.at - right.at),
      );
    const silent = new Set<string>();
    const gone: Array<{ key: string; target: Target }> = [];
    let asked = 0;
    for (const { key, target } of due) {
      if (asked >= REMOTE_GONE_CHECK_BATCH) break;
      // One failed read stands for its node until the next sweep.
      if (silent.has(target.nodeId)) continue;
      asked += 1;
      // Stamped before the read, so a deletion announced during it still ends the cooldown.
      // A failed read stays stamped, so one bad record cannot hold up its node's others.
      this.checkedAt.set(key, now);
      this.deleted.delete(key);
      const answer = await remote
        .workGone(target.nodeId, target.work)
        .catch(() => "unavailable" as const);
      if (answer === "unavailable") silent.add(target.nodeId);
      else if (answer) gone.push({ key, target });
    }
    if (gone.length === 0) return;
    const at = new Date(now).toISOString();
    const associationIds = gone.flatMap(({ target }) => target.associationIds);
    try {
      await this.host.storage.coordinators.updateCoordinatorWorkflowAssociations(
        associationIds.map((associationId) => ({
          associationId,
          mutate: (current) => {
            if (current.nodeRelease || current.remoteGoneAt) return false;
            current.remoteGoneAt = at;
            return true;
          },
        })),
      );
    } catch (error) {
      // Nothing was marked, so the next sweep asks about these again.
      for (const { key } of gone) this.checkedAt.delete(key);
      throw error;
    }
    log.info("store.workflows-remote-gone", { records: associationIds.length });
  }
}
