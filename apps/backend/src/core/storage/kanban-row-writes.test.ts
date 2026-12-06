import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "./service.js";
import {
  deleteStoredValue,
  hasStore,
  readStoredValue,
  seedStore,
  storageDatabase,
  storageInternals,
} from "./test-support.js";
import type { KanbanTask } from "./shared.js";

/**
 * Efficiency 2001 (S-2): a ticket write reads and commits that ticket's row,
 * with the sync document in the same transaction, instead of the whole board.
 */
async function withStoragePair<T>(
  run: (first: StorageService, second: StorageService, dataDir: string) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-kanban-rows-"));
  const first = new StorageService(dataDir);
  const second = new StorageService(dataDir);
  await Promise.all([first.init(), second.init()]);
  try {
    return await run(first, second, dataDir);
  } finally {
    first.close();
    second.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("Kanban ticket row writes", () => {
  test("two concurrent writers to different tickets both land", async () => {
    await withStoragePair(async (first, second) => {
      const a = await first.kanban.addKanbanTask("project-1", "A", "");
      const b = await first.kanban.addKanbanTask("project-1", "B", "");
      const c = await first.kanban.addKanbanTask("project-2", "C", "");
      await Promise.all([
        first.kanban.updateKanbanTask(a.id, { title: "A renamed" }),
        second.kanban.updateKanbanTask(b.id, { status: "review" }),
        second.kanban.addKanbanComment(c.id, "from the second backend"),
        first.kanban.updateKanbanTask(c.id, { title: "C renamed" }),
      ]);
      expect(await second.kanban.getKanbanTask(a.id)).toMatchObject({ title: "A renamed" });
      expect(await first.kanban.getKanbanTask(b.id)).toMatchObject({
        title: "B",
        status: "review",
        order: 0,
      });
      const renamed = await first.kanban.getKanbanTask(c.id);
      expect(renamed).toMatchObject({ title: "C renamed" });
      expect(renamed?.comments.map((comment) => comment.text)).toEqual(["from the second backend"]);
    });
  });

  test("a ticket write and its sync document commit together or not at all", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Before", "");
      // With no sync store, the next write mints and saves one with the row.
      deleteStoredValue(dataDir, "kanban-sync.json");
      const context = storageInternals(storage).context;
      const revision = storageDatabase(storage).storeRevision("kanban");
      const save = spyOn(context, "saveJsonNow").mockImplementation(() => {
        throw new Error("injected sync save failure");
      });
      try {
        await expect(storage.kanban.updateKanbanTask(task.id, { title: "After" })).rejects.toThrow(
          "injected sync save failure",
        );
      } finally {
        save.mockRestore();
      }
      // Neither store moved: the ticket row rolled back with the sync write.
      expect(storageDatabase(storage).storeRevision("kanban")).toBe(revision);
      expect(hasStore(dataDir, "kanban-sync.json")).toBe(false);
      expect(await storage.kanban.getKanbanTask(task.id)).toMatchObject({ title: "Before" });

      await storage.kanban.updateKanbanTask(task.id, { title: "After" });
      expect(await storage.kanban.getKanbanTask(task.id)).toMatchObject({ title: "After" });
      expect(hasStore(dataDir, "kanban-sync.json")).toBe(true);
    });
  });

  test("an edit, a move and a comment read and write no whole board", async () => {
    await withStoragePair(async (storage) => {
      const kept = await storage.kanban.addKanbanTask("project-1", "Other", "");
      const task = await storage.kanban.addKanbanTask("project-1", "Ticket", "");
      const context = storageInternals(storage).context;
      const database = storageDatabase(storage);
      const loads = spyOn(context, "loadJson");
      const wholeWrites = spyOn(database, "writeStoreInTransaction");
      try {
        await storage.kanban.updateKanbanTask(task.id, { title: "Renamed" });
        await storage.kanban.updateKanbanTask(task.id, { status: "done" });
        await storage.kanban.addKanbanComment(task.id, "note");
        await storage.kanban.getKanbanTask(task.id);
        const boardReads = loads.mock.calls.filter(([file]) =>
          String(file).endsWith("kanban.json"),
        );
        expect(boardReads).toHaveLength(0);
        const boardWrites = wholeWrites.mock.calls.filter(([store]) => store === "kanban");
        expect(boardWrites).toHaveLength(0);
      } finally {
        loads.mockRestore();
        wholeWrites.mockRestore();
      }
      // Positions are kept: the untouched ticket is still first.
      expect((await storage.kanban.getKanbanTasks("project-1")).map((t) => t.id)).toEqual([
        kept.id,
        task.id,
      ]);
    });
  });

  test("a board held whole with a repeated id still reads and writes", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const created = await storage.kanban.addKanbanTask("project-1", "Original", "");
      const stored = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      const row = stored.find((candidate) => candidate.id === created.id)!;
      // A legacy board repeating an id is held as one document.
      seedStore(dataDir, "kanban.json", [row, { ...row, title: "Duplicate" }]);
      expect(storageDatabase(storage).readStoreHeader("kanban")?.mode).toBe("document");

      expect(await storage.kanban.getKanbanTask(created.id)).toMatchObject({ title: "Original" });
      await storage.kanban.updateKanbanTask(created.id, { title: "Edited" });
      const after = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      expect(after.map((ticket) => ticket.title)).toEqual(["Edited", "Duplicate"]);

      await storage.kanban.deleteKanbanTask(created.id);
      expect(readStoredValue<KanbanTask[]>(dataDir, "kanban.json")).toEqual([]);
    });
  });
});
