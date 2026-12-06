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

  test("rejects an update that would change a ticket's row identity", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const ticket = await storage.kanban.addKanbanTask("project-1", "Original", "");
      const other = await storage.kanban.addKanbanTask("project-1", "Other ticket", "");
      const stored = readStoredValue(dataDir, "kanban.json");
      const sync = readStoredValue(dataDir, "kanban-sync.json");
      const db = storageDatabase(storage);
      const revisions = () => [db.storeRevision("kanban"), db.storeRevision("kanban-sync")];
      const before = revisions();
      for (const id of [other.id, "new-id"]) {
        // Simulate an untyped caller supplying id alongside an editable field.
        const patch = { id, title: "Overwritten" };
        await expect(storage.kanban.updateKanbanTask(ticket.id, patch)).rejects.toThrow(
          "Kanban task ID cannot change",
        );
      }
      expect(readStoredValue(dataDir, "kanban.json")).toEqual(stored);
      expect(readStoredValue(dataDir, "kanban-sync.json")).toEqual(sync);
      expect(revisions()).toEqual(before);
    });
  });

  test("ignores malformed projected orders and labels when deciding a new ticket's facts", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const projectId = "project-1";
      const existing = await storage.kanban.addKanbanTask(projectId, "Existing", "");
      const [row] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [
        { ...row!, id: "missing", order: undefined, labels: "BUG" },
        { ...row!, id: "text", order: "99", labels: '["DOCS"]' },
        { ...row!, id: "boolean", order: true, labels: { name: "UI" } },
      ]);
      expect(
        await storage.kanban.addKanbanTask(projectId, "First", "", {
          labels: ["bug", "docs", "ui"],
        }),
      ).toMatchObject({ order: 0, labels: ["bug", "docs", "ui"] });

      seedStore(dataDir, "kanban.json", [
        { ...row!, id: existing.id, order: 4, labels: ["Docs"] },
        { ...row!, id: "invalid", order: "unknown", labels: false },
      ]);
      expect(
        await storage.kanban.addKanbanTask(projectId, "Next", "", {
          labels: ["docs"],
        }),
      ).toMatchObject({ order: 5, labels: ["Docs"] });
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
  test("scoped reads select the matching duplicate on a document board", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Local", "", {
        requestId: "req-1",
      });
      const [row] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [
        { ...row!, projectId: "project-2", environmentId: "env-1", title: "Other project" },
        { ...row!, environmentId: "env-2", title: "Other environment" },
        { ...row!, environmentId: "env-1" },
      ]);
      expect(storageDatabase(storage).readStoreHeader("kanban")?.mode).toBe("document");

      await expect(
        storage.kanban.findKanbanTaskForEnvironment("project-1", "env-1"),
      ).resolves.toMatchObject({ id: task.id, title: "Local", environmentId: "env-1" });
      await expect(
        storage.kanban.findKanbanTaskByRequestId("project-1", "req-1"),
      ).resolves.toMatchObject({ id: task.id, title: "Other environment" });
    });
  });

  test("closed PR reconciliation loads only the target ticket body", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const projectId = "project-1";
      const task = await storage.kanban.addKanbanTask(projectId, "Ticket", "");
      const prUrl = "https://github.com/acme/repo/pull/1";
      await storage.kanban.updateKanbanTask(task.id, { status: "review", prUrl }, projectId, {
        lifecycle: true,
      });
      const [target] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [
        target!,
        ...Array.from({ length: 761 }, (_, order) => ({
          ...target!,
          id: `backlog-${order}`,
          status: "backlog",
          order,
        })),
        { ...target!, id: "other", projectId: "project-2", status: "backlog", order: 1000 },
      ]);

      const db = storageDatabase(storage);
      const rows = spyOn(db, "readStoreRow");
      const owners = spyOn(db, "readStoreRowsByOwner");
      const fields = spyOn(db, "readStoreRowFieldsByOwner");
      const whole = spyOn(db, "readStore");
      try {
        await expect(
          storage.kanban.reconcileKanbanTaskForClosedPullRequest(task.id, prUrl),
        ).resolves.toBe("moved");
        expect(
          rows.mock.calls.filter(([store]) => store === "kanban").map(([, key]) => key),
        ).toEqual([task.id]);
        expect(owners.mock.calls.filter(([store]) => store === "kanban")).toHaveLength(0);
        expect(whole.mock.calls.filter(([store]) => store === "kanban")).toHaveLength(0);
        expect(fields).toHaveBeenCalledTimes(1);
      } finally {
        rows.mockRestore();
        owners.mockRestore();
        fields.mockRestore();
        whole.mockRestore();
      }
      await expect(storage.kanban.getKanbanTask(task.id)).resolves.toMatchObject({
        status: "backlog",
        order: 761,
        prClosedReturnUrl: prUrl,
      });
    });
  });

  test("preserves each legacy duplicate's Done order across explicit merge closures", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const first = await storage.kanban.addKanbanTask("project-1", "First", "");
      const second = await storage.kanban.addKanbanTask("project-2", "Second", "");
      const [row, other] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [
        row!,
        { ...row!, projectId: "project-2", title: "Duplicate", status: "done", order: 10 },
        other!,
      ]);
      const prUrl = "https://github.com/acme/repo/pull/1";
      await expect(
        storage.kanban.closeKanbanTasksForMergedPullRequests(
          [first, second].map(({ id }) => ({ taskId: id, prUrl })),
        ),
      ).resolves.toEqual([first.id, second.id]);
      expect(readStoredValue(dataDir, "kanban.json")).toMatchObject([
        { id: first.id, projectId: "project-1", status: "done", order: 0 },
        { id: first.id, projectId: "project-2", status: "done", order: 10 },
        { id: second.id, projectId: "project-2", status: "done", order: 11 },
      ]);
    });
  });

  test("explicit merge closures append both moves in the same project's Done column", async () => {
    await withStoragePair(async (storage) => {
      const projectId = "project-1";
      const done = await storage.kanban.addKanbanTask(projectId, "Already done", "");
      await storage.kanban.updateKanbanTask(done.id, { status: "done" });
      const first = await storage.kanban.addKanbanTask(projectId, "First", "");
      const second = await storage.kanban.addKanbanTask(projectId, "Second", "");
      const prUrl = "https://github.com/acme/repo/pull/1";
      const closures = [first, second].map(({ id }) => ({ taskId: id, prUrl }));

      await expect(storage.kanban.closeKanbanTasksForMergedPullRequests(closures)).resolves.toEqual(
        [first.id, second.id],
      );
      await expect(storage.kanban.getKanbanTasks(projectId)).resolves.toMatchObject([
        { id: done.id, status: "done", order: 0 },
        { id: first.id, status: "done", order: 1 },
        { id: second.id, status: "done", order: 2 },
      ]);
    });
  });
});
