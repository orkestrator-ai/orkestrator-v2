import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  type CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";
import { MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS } from "../src/core/coordinator/workflow-retention.js";
import { StorageService } from "../src/core/storage/service.js";
import { benchOption as option } from "./agent-mail-bench-fixture.js";

/**
 * What saving one coordinator work record costs, against a synthetic store in
 * a temporary directory:
 *
 *   mise exec -- bun apps/backend/scripts/coordinator-record-save-bench.ts \
 *     [--records 3000] [--calls 40] [--rounds 3]
 *
 * It uses only the storage API, so the same file measures a checkout from
 * before the records became rows. Set `TMPDIR` to put the directory on a real
 * disk: on a tmpfs a commit's sync costs nothing. Records are about 1 KB each.
 *
 * - `changeRecord`: one field of one record, in a store holding `records`.
 * - `addRecord`: one new record that brings the store to `records`.
 * - `addAtLimit`: one new record in a full store, whose cleanup clears a batch
 *   in the same write (only with `--records` at the limit; one call a round).
 * - `changeWorkspace`: one coordinator's workspace, no record.
 * - `readRecords`: every record.
 *
 * Each figure is the median in milliseconds of a round, one entry per round.
 * Machine- and load-specific: compare runs on one host under similar load only.
 */

const records = Math.max(2, option("records", MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS));
const calls = Math.max(1, option("calls", 40));
const rounds = Math.max(1, option("rounds", 3));
if (records > MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS) {
  throw new Error(`records must be at most ${MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS}`);
}

const root = await mkdtemp(path.join(tmpdir(), "ork-coordinator-record-save-bench-"));
const log = console.log.bind(console);
const quiet = () => {};
console.log = quiet;
console.info = quiet;
console.warn = quiet;
console.debug = quiet;

const finishedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
/** A delegation that finished and was reported days ago: cleanup may clear it. */
function record(id: string): CoordinatorWorkflowAssociation {
  return {
    id,
    projectId: "bench-project",
    coordinatorId: "bench-coordinator",
    conversationId: "bench-conversation",
    kind: "environment",
    resourceId: `environment-${id}`,
    requestId: `request-${id}`,
    payloadHash: "0".repeat(64),
    createdAt: finishedAt,
    delegation: {
      requestedAt: finishedAt,
      workerTabId: "startup-agent",
      state: "completed",
      completedAt: finishedAt,
      wokenAt: finishedAt,
      request: { summary: "x".repeat(400), model: "bench-model", source: "default" },
    },
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const value = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.round(value * 100) / 100;
}

async function timed(run: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

try {
  const storage = new StorageService(path.join(root, "data"));
  await storage.init();
  const { coordinators } = storage;
  const at = new Date().toISOString();
  await coordinators.mutateCoordinatorWorkspace("bench-project", () => ({
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "bench-coordinator",
    projectId: "bench-project",
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [],
    selectedConversationId: null,
    repositoryContextRevision: 0,
    createdAt: at,
    updatedAt: at,
  }));
  let next = 0;
  /** Adds records, in one write, until the store holds `count`. */
  const fillTo = async (count: number) => {
    const held = (await coordinators.listAllCoordinatorWorkflowAssociations()).length;
    if (held >= count) return;
    await coordinators.saveCoordinatorWorkflowAssociations(
      Array.from({ length: count - held }, () => record(`record-${next++}`)),
    );
  };
  await fillTo(records - 1);

  const result: Record<string, number[]> = {};
  const add = (name: string, values: number[]) => (result[name] ??= []).push(median(values));
  for (let round = 0; round < rounds; round += 1) {
    const added: number[] = [];
    const changed: number[] = [];
    const workspaces: number[] = [];
    const reads: number[] = [];
    for (let call = 0; call < calls; call += 1) {
      const id = `added-${next++}`;
      added.push(await timed(() => coordinators.reserveCoordinatorWorkflowAssociation(record(id))));
      await coordinators.releasePendingCoordinatorWorkflowAssociation(id);
    }
    // One more pending record, so the calls below run against `records` of them.
    const held = `held-${round}`;
    await coordinators.reserveCoordinatorWorkflowAssociation(record(held));
    const ids = (await coordinators.listAllCoordinatorWorkflowAssociations()).map(({ id }) => id);
    for (let call = 0; call < calls; call += 1) {
      changed.push(
        await timed(() =>
          coordinators.updateCoordinatorWorkflowAssociation(
            ids[(call * 73) % ids.length]!,
            (association) => {
              association.lastNotifiedRevision = round * calls + call;
              return true;
            },
          ),
        ),
      );
      workspaces.push(
        await timed(() =>
          coordinators.mutateCoordinatorWorkspace("bench-project", (current) => ({
            ...current!,
            repositoryContextRevision: current!.repositoryContextRevision + 1,
          })),
        ),
      );
      reads.push(await timed(() => coordinators.listAllCoordinatorWorkflowAssociations()));
    }
    add("changeRecord", changed);
    add("addRecord", added);
    if (records === MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS) {
      const id = `record-${next++}`;
      add("addAtLimit", [
        await timed(() => coordinators.saveCoordinatorWorkflowAssociation(record(id))),
      ]);
    }
    add("changeWorkspace", workspaces);
    add("readRecords", reads);
    await coordinators.releasePendingCoordinatorWorkflowAssociation(held);
    await fillTo(records - 1);
  }
  const workflows = await coordinators.listAllCoordinatorWorkflowAssociations();
  log(
    JSON.stringify(
      {
        records: workflows.length,
        recordsMB: Math.round(JSON.stringify(workflows).length / 10_000) / 100,
        calls,
        rounds,
        medianMs: result,
      },
      null,
      2,
    ),
  );
  storage.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
