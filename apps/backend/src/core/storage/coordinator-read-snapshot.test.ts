import { describe, expect, spyOn, test } from "bun:test";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import { storageInternals, withTemporaryStorage } from "./test-support.js";

/**
 * Efficiency 2001 (S-10): readers on a 2 s timer share one decoded, frozen
 * coordinator store per committed revision.
 */
function workspace(projectId: string, title: string): CoordinatorWorkspace {
  const now = new Date(0).toISOString();
  return {
    version: COORDINATOR_WORKSPACE_VERSION,
    id: `coordinator-${projectId}`,
    projectId,
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [
      {
        id: "conversation-1",
        tabId: "coordinator-tab",
        logicalSessionKey: `coordinator-coordinator-${projectId}:conversation-1`,
        agent: "codex",
        title,
        createdAt: now,
        mailboxIncarnationId: "incarnation-1",
      },
    ],
    selectedConversationId: "conversation-1",
    repositoryContextRevision: 0,
    createdAt: now,
    updatedAt: now,
  };
}

describe("coordinator read snapshot", () => {
  test("decodes once per revision, frozen, and again after a write", async () => {
    await withTemporaryStorage(async (storage) => {
      await expect(storage.coordinators.readCoordinatorSnapshot()).resolves.toMatchObject({
        workspaces: [],
        workflows: [],
      });
      await storage.coordinators.mutateCoordinatorWorkspace("p1", () => workspace("p1", "One"));
      const context = storageInternals(storage).context;
      const loads = spyOn(context, "loadJson");
      try {
        const first = await storage.coordinators.readCoordinatorSnapshot();
        expect(first.workspaces.map((item) => item.conversations[0]?.title)).toEqual(["One"]);
        expect(Object.isFrozen(first.workspaces[0]!.conversations[0])).toBe(true);
        for (let tick = 0; tick < 5; tick += 1) {
          expect(await storage.coordinators.readCoordinatorSnapshot()).toBe(first);
        }
        const coordinatorLoads = () =>
          loads.mock.calls.filter(([file]) => String(file).endsWith("coordinators.json")).length;
        expect(coordinatorLoads()).toBe(1);

        await storage.coordinators.mutateCoordinatorWorkspace("p1", (current) => ({
          ...current!,
          conversations: current!.conversations.map((item) => ({ ...item, title: "Two" })),
        }));
        loads.mockClear();
        const [second, concurrent] = await Promise.all([
          storage.coordinators.readCoordinatorSnapshot(),
          storage.coordinators.readCoordinatorSnapshot(),
        ]);
        expect(concurrent).toBe(second);
        expect(coordinatorLoads()).toBe(1);
        expect(second).not.toBe(first);
        expect(second.workspaces[0]?.conversations[0]?.title).toBe("Two");
        // The frozen copy is never handed to a writer.
        expect((await storage.coordinators.listCoordinatorWorkspaces())[0]).not.toBe(
          second.workspaces[0],
        );
      } finally {
        loads.mockRestore();
      }
    });
  });

  test("a failed shared load can be retried at the same revision", async () => {
    await withTemporaryStorage(async (storage) => {
      const context = storageInternals(storage).context;
      const loads = spyOn(context, "loadJson").mockRejectedValueOnce(
        new Error("injected load failure"),
      );
      try {
        const snapshots = await Promise.allSettled([
          storage.coordinators.readCoordinatorSnapshot(),
          storage.coordinators.readCoordinatorSnapshot(),
        ]);
        expect(snapshots.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
        expect(loads).toHaveBeenCalledTimes(1);
        await expect(storage.coordinators.readCoordinatorSnapshot()).resolves.toMatchObject({
          workspaces: [],
        });
        expect(loads).toHaveBeenCalledTimes(2);
      } finally {
        loads.mockRestore();
      }
    });
  });

  test("an atomic scope's buffered write is read and not kept", async () => {
    await withTemporaryStorage(async (storage) => {
      await storage.coordinators.mutateCoordinatorWorkspace("p1", () => workspace("p1", "One"));
      const committed = await storage.coordinators.readCoordinatorSnapshot();
      const context = storageInternals(storage).context;
      const rollback = new Error("roll back");
      await expect(
        context.atomically(async () => {
          const value = await context.loadJson<{
            workspaces: Record<string, CoordinatorWorkspace>;
          }>(context.file("coordinators.json"), () => ({ workspaces: {} }));
          value.workspaces.p1 = workspace("p1", "Buffered");
          await context.saveSensitiveJson(context.file("coordinators.json"), value);
          const inside = await storage.coordinators.readCoordinatorSnapshot();
          expect(inside.workspaces[0]?.conversations[0]?.title).toBe("Buffered");
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      const after = await storage.coordinators.readCoordinatorSnapshot();
      expect(after).toBe(committed);
      expect(after.workspaces[0]?.conversations[0]?.title).toBe("One");
    });
  });
});
