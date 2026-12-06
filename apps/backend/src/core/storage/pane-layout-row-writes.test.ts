import { describe, expect, spyOn, test } from "bun:test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { createEnvironment, type StorageService } from "./service.js";
import {
  readStoredValue,
  seedStore,
  storageDatabase,
  storageInternals,
  withTemporaryStorage,
} from "./test-support.js";

/**
 * Efficiency 2001 (S-4): every pane-layout write reads and commits one
 * environment's row, with its revision compare-and-swap and generation guard
 * checked in that row's transaction.
 */

const root = (active: string) => ({
  kind: "leaf",
  id: "default",
  tabs: [
    { id: "a", type: "plain" },
    { id: "b", type: "plain" },
  ],
  activeTabId: active,
});

const otherLayout = (environmentId: string) => ({
  version: PANE_LAYOUT_VERSION,
  environmentId,
  containerId: null,
  activePaneId: "default",
  root: root("a"),
  updatedAt: "2026-12-06T00:00:00.000Z",
  revision: 7,
});

async function containerEnvironment(storage: StorageService, containerId: string) {
  const environment = createEnvironment("project-1");
  environment.containerId = containerId;
  await storage.addEnvironment(environment);
  return environment;
}

describe("pane-layout row writes", () => {
  test("a selection write touches only its environment's row", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      const environment = createEnvironment("project-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const layout = { version: PANE_LAYOUT_VERSION, containerId: null, activePaneId: "default" };
      await storage.savePaneLayout(environment.id, { ...layout, root: root("a") }, 0);
      seedStore(dataDir, "pane-layouts.json", {
        ...readStoredValue<Record<string, unknown>>(dataDir, "pane-layouts.json"),
        "other-1": otherLayout("other-1"),
        "other-2": otherLayout("other-2"),
      });

      const context = storageInternals(storage).context;
      const loads = spyOn(context, "loadJson");
      const wholeWrites = spyOn(storageDatabase(storage), "writeStoreInTransaction");
      try {
        const saved = await storage.savePaneLayout(
          environment.id,
          { ...layout, root: root("b") },
          1,
        );
        expect(saved.revision).toBe(2);
        expect(
          loads.mock.calls.filter(([file]) => String(file).endsWith("pane-layouts.json")),
        ).toHaveLength(0);
        expect(wholeWrites.mock.calls.filter(([store]) => store === "pane-layouts")).toHaveLength(
          0,
        );
      } finally {
        loads.mockRestore();
        wholeWrites.mockRestore();
      }
      const stored = readStoredValue<Record<string, { revision: number }>>(
        dataDir,
        "pane-layouts.json",
      )!;
      expect(stored["other-1"]).toEqual(otherLayout("other-1"));
      expect(stored["other-2"]).toEqual(otherLayout("other-2"));
      expect(stored[environment.id]?.revision).toBe(2);
    });
  });

  test("a stale revision is refused and leaves the row as it was", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = createEnvironment("project-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const layout = { version: PANE_LAYOUT_VERSION, containerId: null, activePaneId: "default" };
      await storage.savePaneLayout(environment.id, { ...layout, root: root("a") }, 0);
      await storage.savePaneLayout(environment.id, { ...layout, root: root("b") }, 1);

      await expect(
        storage.savePaneLayout(environment.id, { ...layout, root: root("a") }, 1),
      ).rejects.toThrow();
      const current = await storage.getPaneLayout(environment.id);
      expect(current?.revision).toBe(2);
      expect((current!.root as { activeTabId: string }).activeTabId).toBe("b");
      await expect(storage.deletePaneLayout(environment.id, 1)).rejects.toThrow();
      expect((await storage.getPaneLayout(environment.id))?.revision).toBe(2);
    });
  });

  test("a write or intent from an old container generation is refused", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = await containerEnvironment(storage, "container-new");
      const current = {
        version: PANE_LAYOUT_VERSION,
        containerId: "container-new",
        activePaneId: "default",
      };
      await storage.savePaneLayout(environment.id, { ...current, root: root("a") }, 0);
      const stale = { ...current, containerId: "container-old" };

      await expect(
        storage.savePaneLayout(environment.id, { ...stale, root: root("b") }, 1),
      ).rejects.toThrow("stale environment generation");
      await expect(
        storage.applyPaneLayoutIntent(
          environment.id,
          { ...stale, root: root("a") } as never,
          { ...current, root: root("b") } as never,
        ),
      ).rejects.toThrow("stale environment generation");
      const stored = await storage.getPaneLayout(environment.id);
      expect(stored?.revision).toBe(1);
      expect(stored?.containerId).toBe("container-new");
    });
  });

  test("an unreadable layout of another environment does not block a write", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = createEnvironment("project-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const layout = { version: PANE_LAYOUT_VERSION, containerId: null, activePaneId: "default" };
      await storage.savePaneLayout(environment.id, { ...layout, root: root("a") }, 0);
      const database = storageDatabase(storage);
      database.transaction(() => database.rows("pane-layouts").put("broken", "{ not json"));

      const saved = await storage.savePaneLayout(environment.id, { ...layout, root: root("b") }, 1);
      expect(saved.revision).toBe(2);
      // Clearing terminal ids walks every row and skips the unreadable one.
      await expect(storage.clearBackendTerminalSessionIds()).resolves.toBe(0);
    });
  });
});
