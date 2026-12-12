import { describe, expect, test } from "bun:test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import { createEnvironment, type StorageService } from "./service.js";
import { withTemporaryStorage } from "./test-support.js";

/**
 * `apply_pane_layout_selection` (network-bytes 2013): a tab click sets the
 * selection of the layout at a base revision, and answers the revision alone.
 */

const twoTabs = {
  version: PANE_LAYOUT_VERSION,
  containerId: null,
  activePaneId: "pane-1",
  root: {
    kind: "leaf",
    id: "pane-1",
    tabs: [
      { id: "tab-a", type: "plain" },
      { id: "tab-b", type: "plain" },
    ],
    activeTabId: "tab-a",
  },
};

async function seeded(storage: StorageService, changes: ResourceChange[]) {
  const environment = createEnvironment("project-1", { environmentType: "local" });
  environment.id = "env-selection";
  await storage.addEnvironment(environment);
  const saved = await storage.savePaneLayout(environment.id, twoTabs as never, 0);
  storage.setResourceChangeListener((change) => changes.push(change));
  return { environmentId: environment.id, revision: saved.revision };
}

describe("pane layout selection", () => {
  test("sets the named tab at the base revision and announces the new revision", async () => {
    await withTemporaryStorage(async (storage) => {
      const changes: ResourceChange[] = [];
      const { environmentId, revision } = await seeded(storage, changes);

      const answer = await storage.applyPaneLayoutSelection(environmentId, {
        baseRevision: revision,
        containerId: null,
        activeTabIds: { "pane-1": "tab-b" },
      });

      expect(answer).toEqual({
        applied: true,
        revision: revision + 1,
        updatedAt: expect.any(String),
      });
      // The answer is the revision alone, far smaller than the layout.
      expect(JSON.stringify(answer).length).toBeLessThan(100);
      const stored = await storage.getPaneLayout(environmentId);
      expect(stored?.revision).toBe(revision + 1);
      expect(stored?.root).toEqual({ ...twoTabs.root, activeTabId: "tab-b" });
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "pane-layout",
          id: environmentId,
          recordRevision: revision + 1,
        }),
      ]);
    });
  });

  test("refuses a stale base without writing, so the caller takes the three-way merge", async () => {
    await withTemporaryStorage(async (storage) => {
      const changes: ResourceChange[] = [];
      const { environmentId, revision } = await seeded(storage, changes);

      const answer = await storage.applyPaneLayoutSelection(environmentId, {
        baseRevision: revision - 1,
        containerId: null,
        activeTabIds: { "pane-1": "tab-b" },
      });

      expect(answer).toEqual({ applied: false, revision });
      expect((await storage.getPaneLayout(environmentId))?.revision).toBe(revision);
      expect(changes).toEqual([]);
    });
  });

  test("refuses a pane or tab the layout does not hold", async () => {
    await withTemporaryStorage(async (storage) => {
      const changes: ResourceChange[] = [];
      const { environmentId, revision } = await seeded(storage, changes);

      const selections: Array<{
        activePaneId?: string;
        activeTabIds?: Record<string, string | null>;
      }> = [
        { activeTabIds: { "pane-1": "tab-gone" } },
        { activeTabIds: { "pane-gone": "tab-a" } },
        { activeTabIds: { "pane-1": null } },
        { activePaneId: "pane-gone" },
      ];
      for (const selection of selections) {
        const answer = await storage.applyPaneLayoutSelection(environmentId, {
          baseRevision: revision,
          containerId: null,
          activeTabIds: {},
          ...selection,
        });
        expect(answer).toEqual({ applied: false, revision });
      }
      expect(changes).toEqual([]);
    });
  });

  test("answers an unchanged selection at the current revision without a write", async () => {
    await withTemporaryStorage(async (storage) => {
      const changes: ResourceChange[] = [];
      const { environmentId, revision } = await seeded(storage, changes);

      const answer = await storage.applyPaneLayoutSelection(environmentId, {
        baseRevision: revision,
        containerId: null,
        activePaneId: "pane-1",
        activeTabIds: { "pane-1": "tab-a" },
      });

      expect(answer).toMatchObject({ applied: true, revision });
      expect(changes).toEqual([]);
    });
  });

  test("refuses another container generation like the full intent does", async () => {
    await withTemporaryStorage(async (storage) => {
      const changes: ResourceChange[] = [];
      const { environmentId, revision } = await seeded(storage, changes);

      await expect(
        storage.applyPaneLayoutSelection(environmentId, {
          baseRevision: revision,
          containerId: "container-old",
          activeTabIds: { "pane-1": "tab-b" },
        }),
      ).rejects.toThrow("stale environment generation");
      expect(changes).toEqual([]);
    });
  });
});
