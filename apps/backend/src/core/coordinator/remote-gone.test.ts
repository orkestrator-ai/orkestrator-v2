import { describe, expect, spyOn, test } from "bun:test";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";

import type { StorageService } from "../storage/index.js";
import { readStoredValue, seedStore, withTemporaryStorage } from "../storage/test-support.js";
import type { CoordinatorRemoteAccess, RemoteWork } from "./remote.js";
import {
  CoordinatorRemoteGone,
  REMOTE_GONE_CHECK_BATCH,
  REMOTE_GONE_CHECK_RECORDS,
  REMOTE_GONE_RECHECK_MS,
  remoteWorkOf,
} from "./remote-gone.js";
import { CoordinatorStatusWakes } from "./status-wakes.js";
import {
  COORDINATOR_WORKFLOW_STORE_IN_USE_ERROR,
  MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS,
} from "./workflow-retention.js";

const OLD = "2026-10-01T00:00:00.000Z";
const NOW = Date.parse("2026-11-02T12:00:00.000Z");

/** A worker launched on another node, finished and reported. */
function launch(
  index: number,
  overrides: Partial<CoordinatorWorkflowAssociation> = {},
): CoordinatorWorkflowAssociation {
  return {
    id: `launch-${index}`,
    projectId: "project-1",
    coordinatorId: "coordinator-1",
    conversationId: "conversation-1",
    kind: "environment",
    resourceId: `env-${index}`,
    nodeId: "leaf",
    requestId: `request-${index}`,
    payloadHash: `hash-${index}`,
    baseCommit: "abc",
    createdAt: OLD,
    workerOutcome: { ended: { key: "merged:1", at: OLD, notified: true } },
    ...overrides,
  };
}

function launches(
  count: number,
  overrides: (index: number) => Partial<CoordinatorWorkflowAssociation> = () => ({}),
): CoordinatorWorkflowAssociation[] {
  return Array.from({ length: count }, (_, index) => launch(index, overrides(index)));
}

function seed(dataDir: string, workflows: CoordinatorWorkflowAssociation[]): void {
  seedStore(dataDir, "coordinators.json", {
    version: 1,
    revision: 1,
    workspaces: {},
    workflows,
    actionReceipts: [],
  });
}

function marked(dataDir: string): string[] {
  const stored = readStoredValue<{ workflows: CoordinatorWorkflowAssociation[] }>(
    dataDir,
    "coordinators.json",
  );
  return (stored?.workflows ?? []).filter((item) => item.remoteGoneAt).map((item) => item.id);
}

type Answer = boolean | "unavailable" | Error;

function harness(storage: StorageService, answer: (nodeId: string, work: RemoteWork) => Answer) {
  const asked: string[] = [];
  let now = NOW;
  const checks = new CoordinatorRemoteGone({
    storage,
    now: () => now,
    remote: () =>
      ({
        workGone: async (nodeId: string, work: RemoteWork) => {
          asked.push(`${nodeId}:${work.id}`);
          const result = answer(nodeId, work);
          if (result instanceof Error) throw result;
          return result;
        },
      }) as unknown as CoordinatorRemoteAccess,
  });
  return {
    asked,
    checks,
    advance: (ms: number) => {
      now += ms;
    },
    sweep: async () =>
      checks.reconcile(await storage.coordinators.listAllCoordinatorWorkflowAssociations()),
  };
}

describe("remoteWorkOf", () => {
  test("names the environment a launch or pipeline made, else the workflow itself", () => {
    const work = (overrides: Partial<CoordinatorWorkflowAssociation>) =>
      remoteWorkOf(launch(1, overrides), NOW);
    expect(work({})).toEqual({ kind: "environment", id: "env-1" });
    expect(work({ kind: "build-pipeline", createdEnvironmentId: "made" })).toEqual({
      kind: "environment",
      id: "made",
    });
    expect(work({ kind: "build-pipeline", resourceId: "pipe" })).toEqual({
      kind: "build-pipeline",
      id: "pipe",
    });
    expect(work({ kind: "multi-review", resourceId: "review" })).toEqual({
      kind: "multi-review",
      id: "review",
    });
  });

  test("leaves local, new, pending, released, already marked and unsettled records alone", () => {
    for (const overrides of [
      { nodeId: undefined },
      { createdAt: new Date(NOW - 60_000).toISOString() },
      { pending: true },
      { nodeRelease: { at: OLD, reason: "forgotten" as const } },
      { remoteGoneAt: OLD },
      { kind: "build-pipeline" as const, createsEnvironment: true },
      { kind: "pull-request" as const },
    ])
      expect(remoteWorkOf(launch(1, overrides), NOW)).toBeNull();
  });
});

describe("CoordinatorRemoteGone", () => {
  test("asks nothing while the store is under half full", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(dataDir, launches(REMOTE_GONE_CHECK_RECORDS - 1));
      const { asked, sweep } = harness(storage, () => true);
      await sweep();
      expect(asked).toEqual([]);
      expect(marked(dataDir)).toEqual([]);
    });
  });

  test("marks only work its node says is gone, a bounded batch per sweep", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(dataDir, launches(REMOTE_GONE_CHECK_RECORDS));
      const { asked, sweep, advance } = harness(storage, (_node, work) => work.id !== "env-0");
      await sweep();
      expect(asked).toHaveLength(REMOTE_GONE_CHECK_BATCH);
      expect(marked(dataDir)).not.toContain("launch-0");
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_BATCH - 1);
      // The next sweep moves on; the one still there is asked again after the cooldown.
      await sweep();
      expect(new Set(asked).size).toBe(REMOTE_GONE_CHECK_BATCH * 2);
      while (asked.length < REMOTE_GONE_CHECK_RECORDS) await sweep();
      expect(new Set(asked).size).toBe(REMOTE_GONE_CHECK_RECORDS);
      await sweep();
      expect(asked).toHaveLength(REMOTE_GONE_CHECK_RECORDS);
      advance(REMOTE_GONE_RECHECK_MS);
      await sweep();
      expect(asked.at(-1)).toBe("leaf:env-0");
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_RECORDS - 1);
    });
  });

  test("asks once for records that share a worker", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, () => ({ resourceId: "shared" })),
      );
      const { asked, sweep } = harness(storage, () => true);
      await sweep();
      expect(asked).toEqual(["leaf:shared"]);
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_RECORDS);
    });
  });

  test("an unreachable node marks nothing, costs one read, and does not hold up another", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, (index) => ({
          nodeId: index < REMOTE_GONE_CHECK_RECORDS / 2 ? "down" : "leaf",
        })),
      );
      for (const failure of ["unavailable", new Error("offline")] as const) {
        const { asked, sweep } = harness(storage, (node) => (node === "down" ? failure : false));
        await sweep();
        expect(asked.filter((entry) => entry.startsWith("down:"))).toHaveLength(1);
        expect(asked).toHaveLength(REMOTE_GONE_CHECK_BATCH);
        expect(marked(dataDir)).toEqual([]);
      }
    });
  });

  test("answers that could not be saved are asked for again on the next sweep", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, (index) => ({
          resourceId: index === 0 ? "still-there" : "shared",
        })),
      );
      const { asked, sweep } = harness(storage, (_node, work) => work.id === "shared");
      const save = spyOn(
        storage.coordinators,
        "updateCoordinatorWorkflowAssociations",
      ).mockImplementationOnce(async () => {
        throw new Error("disk full");
      });
      try {
        await expect(sweep()).rejects.toThrow("disk full");
        expect(marked(dataDir)).toEqual([]);
        await sweep();
        expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_RECORDS - 1);
        // Only the unsaved answer lost its cooldown.
        expect(asked).toEqual(["leaf:still-there", "leaf:shared", "leaf:shared"]);
      } finally {
        save.mockRestore();
      }
    });
  });

  test("a deletion its node announces is asked about first, without waiting out the hour", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(dataDir, launches(REMOTE_GONE_CHECK_RECORDS));
      const deleted = new Set<string>();
      const { asked, checks, sweep } = harness(storage, (_node, work) => deleted.has(work.id));
      await sweep();
      expect(asked).toContain("leaf:env-0");
      deleted.add("env-0");
      // Another node's environment with the same id is other work.
      checks.noteDeleted("other", { kind: "environment", id: "env-0" });
      await sweep();
      expect(asked.filter((entry) => entry === "leaf:env-0")).toHaveLength(1);
      checks.noteDeleted("leaf", { kind: "environment", id: "env-0" });
      await sweep();
      // First in its sweep, ahead of work never asked about.
      expect(asked[REMOTE_GONE_CHECK_BATCH * 2]).toBe("leaf:env-0");
      expect(marked(dataDir)).toEqual(["launch-0"]);
    });
  });

  test("a deletion announced while its work is being read is asked about again", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, () => ({ resourceId: "shared" })),
      );
      let gone = false;
      const { asked, checks, sweep } = harness(storage, (nodeId, work) => {
        const answer = gone;
        if (!gone) checks.noteDeleted(nodeId, work);
        gone = true;
        return answer;
      });
      await sweep();
      expect(marked(dataDir)).toEqual([]);
      await sweep();
      expect(asked).toHaveLength(2);
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_RECORDS);
    });
  });

  test("a deleted environment ends the cooldown of that node's reviews and pipelines", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      const work = [
        { kind: "multi-review" as const, resourceId: "review", nodeId: "leaf" },
        { kind: "build-pipeline" as const, resourceId: "pipeline", nodeId: "leaf" },
        { kind: "multi-review" as const, resourceId: "elsewhere", nodeId: "other" },
        { kind: "environment" as const, resourceId: "worker", nodeId: "leaf" },
      ];
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, (index) => work[index % work.length]!),
      );
      const { asked, checks, sweep } = harness(storage, () => false);
      await sweep();
      expect(asked).toHaveLength(work.length);
      checks.noteDeleted("leaf", { kind: "environment", id: "their-environment" });
      await sweep();
      expect(asked.slice(work.length).sort()).toEqual(["leaf:pipeline", "leaf:review"]);
    });
  });

  test("the status sweep acts on a deletion relayed to the wakes", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(
        dataDir,
        launches(REMOTE_GONE_CHECK_RECORDS, () => ({ resourceId: "shared" })),
      );
      let gone = false;
      const wakes = new CoordinatorStatusWakes(storage);
      wakes.setRemoteAccess({ workGone: async () => gone } as unknown as CoordinatorRemoteAccess);
      await wakes.reconcile();
      gone = true;
      await wakes.reconcile();
      expect(marked(dataDir)).toEqual([]);
      wakes.noteRemoteWorkDeleted("leaf", { kind: "environment", id: "shared" });
      await wakes.reconcile();
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_RECORDS);
    });
  });

  test("a store full of deleted remote workers takes new work again after the status sweeps", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      seed(dataDir, launches(MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS));
      const next = launch(-1, { id: "next", createdAt: new Date().toISOString() });
      await expect(storage.coordinators.saveCoordinatorWorkflowAssociation(next)).rejects.toThrow(
        COORDINATOR_WORKFLOW_STORE_IN_USE_ERROR,
      );
      expect(await storage.coordinators.getCoordinatorWorkflowStoreState()).toBe("full");

      const wakes = new CoordinatorStatusWakes(storage);
      wakes.setRemoteAccess({
        workGone: async () => true,
      } as unknown as CoordinatorRemoteAccess);
      await wakes.reconcile();
      expect(marked(dataDir)).toHaveLength(REMOTE_GONE_CHECK_BATCH);
      expect(await storage.coordinators.getCoordinatorWorkflowStoreState()).toBe("near-limit");
      await storage.coordinators.saveCoordinatorWorkflowAssociation(next);
      const ids = (await storage.coordinators.listAllCoordinatorWorkflowAssociations()).map(
        (item) => item.id,
      );
      expect(ids).toContain("next");
      expect(ids).toHaveLength(MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS - REMOTE_GONE_CHECK_BATCH + 1);
    });
  });
});
