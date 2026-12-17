import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProject, StorageService } from "./service.js";
import type { KanbanTask } from "./shared.js";
import { hasStore, readStoredValue, seedStore, storageInternals } from "./test-support.js";

/** Makes every whole-board save of the Kanban store fail until restored. */
function failWholeBoardSaves(storage: StorageService): () => void {
  const { context } = storageInternals(storage);
  const save = context.saveJson.bind(context);
  const spy = spyOn(context, "saveJson").mockImplementation(async (file, ...rest) => {
    if (path.basename(file) === "kanban.json") throw new Error("injected board save failure");
    return save(file, ...rest);
  });
  return () => spy.mockRestore();
}

async function withStoragePair<T>(
  run: (first: StorageService, second: StorageService, dataDir: string) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-kanban-lock-"));
  const first = new StorageService(dataDir);
  const second = new StorageService(dataDir);
  await Promise.all([first.init(), second.init()]);
  try {
    return await run(first, second, dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("StorageService Kanban mutation serialization", () => {
  test("numbers survive edits and project renames, and deletion never recycles a number", async () => {
    await withStoragePair(async (first, second) => {
      const project = await first.addProject(
        createProject("https://github.com/acme/orkestrator-v2.git"),
      );
      const other = await first.addProject(createProject("https://github.com/acme/ork.git"));
      const task = await first.kanban.addKanbanTask(project.id, "First", "");
      expect(task.ticketNumber).toBe("ork-1");
      expect((await second.kanban.addKanbanTask(other.id, "Other", "")).ticketNumber).toBe(
        "ork2-1",
      );
      await first.updateProject(project.id, { name: "Renamed" });
      const patch = { title: "Edited", ticketNumber: "fake-42" };
      expect((await second.kanban.updateKanbanTask(task.id, patch)).ticketNumber).toBe("ork-1");
      await first.kanban.deleteKanbanTask(task.id);
      expect((await second.kanban.addKanbanTask(project.id, "Next", "")).ticketNumber).toBe(
        "ork-2",
      );
    });
  });

  test("a create that fails on the whole-board path consumes no number", async () => {
    await withStoragePair(async (storage, second, dataDir) => {
      // A fresh database has no board rows yet, so the first create saves the
      // board whole.
      expect(hasStore(dataDir, "kanban.json")).toBe(false);
      const restore = failWholeBoardSaves(storage);
      try {
        await expect(storage.kanban.addKanbanTask("project-1", "Lost", "")).rejects.toThrow(
          "injected board save failure",
        );
      } finally {
        restore();
      }
      expect(hasStore(dataDir, "kanban.json")).toBe(false);
      expect(hasStore(dataDir, "kanban-numbers.json")).toBe(false);
      const created = await second.kanban.addKanbanTask("project-1", "Kept", "");
      expect(created.ticketNumber).toBe("task-1");

      // A legacy board repeating an id is held whole as a document.
      const [row] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [row, row]);
      const numbers = readStoredValue(dataDir, "kanban-numbers.json");
      const restoreAgain = failWholeBoardSaves(second);
      try {
        await expect(second.kanban.addKanbanTask("project-2", "Lost", "")).rejects.toThrow(
          "injected board save failure",
        );
      } finally {
        restoreAgain();
      }
      expect(readStoredValue(dataDir, "kanban-numbers.json")).toEqual(numbers);
      const retried = await storage.kanban.addKanbanTask("project-2", "Retried", "");
      expect(retried.ticketNumber).toBe("task2-1");
      expect((await storage.kanban.addKanbanTask("project-1", "Next", "")).ticketNumber).toBe(
        "task-2",
      );
      expect(readStoredValue(dataDir, "kanban-numbers.json")).toEqual([
        { projectId: "project-1", stub: "task", last: 2 },
        { projectId: "project-2", stub: "task2", last: 1 },
      ]);
    });
  });

  test("validates initial status and appends direct creations to each project column", async () => {
    await withStoragePair(async (storage) => {
      await expect(
        storage.kanban.addKanbanTask("project-1", "Invalid", "", { status: "invalid" as never }),
      ).rejects.toThrow("status is invalid");

      const implicitDefault = await storage.kanban.addKanbanTask(
        "project-1",
        "Implicit default",
        "",
      );
      const explicitDefault = await storage.kanban.addKanbanTask(
        "project-1",
        "Explicit default",
        "",
        {},
      );
      expect(implicitDefault).toMatchObject({
        acceptanceCriteria: "",
        status: "backlog",
        order: 0,
      });
      expect(explicitDefault).toMatchObject({
        acceptanceCriteria: "",
        status: "backlog",
        order: 1,
      });

      for (const status of ["in-progress", "review", "done"] as const) {
        const first = await storage.kanban.addKanbanTask("project-1", `${status} first`, "", {
          acceptanceCriteria: `${status} criteria`,
          status,
        });
        const otherProject = await storage.kanban.addKanbanTask(
          "project-2",
          `${status} other project`,
          "",
          { status },
        );
        const second = await storage.kanban.addKanbanTask("project-1", `${status} second`, "", {
          status,
        });
        expect(first).toMatchObject({
          acceptanceCriteria: `${status} criteria`,
          status,
          order: 0,
        });
        expect(otherProject).toMatchObject({ status, order: 0 });
        expect(second).toMatchObject({ status, order: 1 });
      }
    });
  });

  test("preserves concurrent task creation across service instances", async () => {
    await withStoragePair(async (first, second) => {
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          (index % 2 === 0 ? first : second).kanban.addKanbanTask("project-1", `Task ${index}`, ""),
        ),
      );

      const tasks = await first.kanban.getKanbanTasks("project-1");
      expect(tasks).toHaveLength(12);
      expect(new Set(tasks.map((task) => task.ticketNumber))).toEqual(
        new Set(Array.from({ length: 12 }, (_, i) => `task-${i + 1}`)),
      );
      expect(new Set(tasks.map((task) => task.title)).size).toBe(12);
      expect(new Set(tasks.map((task) => task.order))).toEqual(
        new Set(Array.from({ length: 12 }, (_, index) => index)),
      );
    });
  });

  test("converges concurrent ticket and comment retries on one durable append", async () => {
    await withStoragePair(async (first, second) => {
      const [created, retried] = await Promise.all([
        first.kanban.addKanbanTask("project-1", "Idempotent", "Details", {
          acceptanceCriteria: "One record",
          requestId: "ticket-request-1",
        }),
        second.kanban.addKanbanTask("project-1", "Idempotent", "Details", {
          acceptanceCriteria: "One record",
          requestId: "ticket-request-1",
        }),
      ]);
      expect(retried.id).toBe(created.id);
      expect(retried.ticketNumber).toBe("task-1");
      expect(await first.kanban.getKanbanTasks("project-1")).toHaveLength(1);

      const [firstComment, secondComment] = await Promise.all([
        first.kanban.addKanbanComment(created.id, "Exactly once", "project-1", "comment-request-1"),
        second.kanban.addKanbanComment(
          created.id,
          "Exactly once",
          "project-1",
          "comment-request-1",
        ),
      ]);
      expect(firstComment.comments).toHaveLength(1);
      expect(secondComment.comments).toHaveLength(1);

      await expect(
        first.kanban.addKanbanTask("project-1", "Changed", "Details", {
          requestId: "ticket-request-1",
        }),
      ).rejects.toThrow("requestId was already used");
      await expect(
        second.kanban.addKanbanComment(created.id, "Changed", "project-1", "comment-request-1"),
      ).rejects.toThrow("requestId was already used");
    });
  });

  test("rejects a deterministic image id reused with a different filename", async () => {
    await withStoragePair(async (storage) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Image request", "");
      const webp = Buffer.from("RIFF0000WEBP", "latin1").toString("base64");
      const first = await storage.kanban.addNormalizedKanbanImageForRequest(
        task.id,
        "before.png",
        webp,
        "image-request-1",
      );

      await expect(
        storage.kanban.addNormalizedKanbanImageForRequest(
          task.id,
          "after.png",
          webp,
          "image-request-1",
        ),
      ).rejects.toThrow("requestId was already used with a different filename");
      expect((await storage.kanban.getKanbanTasks("project-1"))[0]!.images).toEqual([first.image]);
    });
  });

  test("preserves concurrent updates and comments on the same task", async () => {
    await withStoragePair(async (first, second) => {
      const task = await first.kanban.addKanbanTask("project-1", "Initial", "Initial");
      await Promise.all([
        first.kanban.updateKanbanTask(task.id, { title: "Updated title" }),
        second.kanban.updateKanbanTask(task.id, { description: "Updated description" }),
        first.kanban.addKanbanComment(task.id, "first"),
        second.kanban.addKanbanComment(task.id, "second"),
      ]);

      const saved = (await second.kanban.getKanbanTasks("project-1"))[0]!;
      expect(saved).toMatchObject({
        title: "Updated title",
        description: "Updated description",
      });
      expect(new Set(saved.comments.map((comment) => comment.text))).toEqual(
        new Set(["first", "second"]),
      );
    });
  });

  test("continues processing after a queued mutation fails", async () => {
    await withStoragePair(async (first) => {
      await expect(first.kanban.updateKanbanTask("missing", { title: "never" })).rejects.toThrow(
        "Kanban task not found",
      );

      const task = await first.kanban.addKanbanTask("project-1", "Recovered", "");
      expect(
        (await first.kanban.getKanbanTasks("project-1")).map((candidate) => candidate.id),
      ).toEqual([task.id]);
    });
  });

  test("checks project ownership inside update and comment mutations", async () => {
    await withStoragePair(async (storage) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Scoped", "");

      await expect(
        storage.kanban.updateKanbanTask(task.id, { title: "Cross-project update" }, "project-2"),
      ).rejects.toThrow("Kanban task not found");
      await expect(
        storage.kanban.addKanbanComment(task.id, "Cross-project comment", "project-2"),
      ).rejects.toThrow("Kanban task not found");

      expect((await storage.kanban.getKanbanTasks("project-1"))[0]).toMatchObject({
        title: "Scoped",
        comments: [],
      });
    });
  });

  test("rejects invalid task and pull request states without corrupting storage", async () => {
    await withStoragePair(async (storage) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Valid", "");

      await expect(
        storage.kanban.updateKanbanTask(task.id, {
          status: "invalid" as never,
        }),
      ).rejects.toThrow("status is invalid");
      await expect(
        storage.kanban.updateKanbanTask(task.id, {
          prState: "invalid" as never,
        }),
      ).rejects.toThrow("pull request state is invalid");

      expect((await storage.kanban.getKanbanTasks("project-1"))[0]).toMatchObject({
        id: task.id,
        status: "backlog",
      });
    });
  });

  test("keeps image files when authoritative deletion persistence fails", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const validImageBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
          '<rect width="1" height="1"/></svg>',
      ).toString("base64");
      const imageTask = await storage.kanban.addKanbanTask("project-1", "Image", "");
      const taskToDelete = await storage.kanban.addKanbanTask("project-1", "Task", "");
      const withImage = await storage.kanban.addKanbanImage(
        imageTask.id,
        "image.svg",
        validImageBase64,
      );
      const withTaskImage = await storage.kanban.addKanbanImage(
        taskToDelete.id,
        "task-image.svg",
        validImageBase64,
      );
      const imageId = withImage.images[0]!.id;
      const taskImageId = withTaskImage.images[0]!.id;
      const internals = storageInternals(storage).context;
      const originalSaveJson = internals.saveJson.bind(internals);
      const originalUpdateStoreRows = internals.updateStoreRows.bind(internals);

      // A ticket write commits its row (`updateStoreRows`); the deleted
      // ticket's delivery sidecar is a whole save (`saveJson`). Fail both.
      internals.saveJson = async () => {
        throw new Error("injected Kanban save failure");
      };
      internals.updateStoreRows = () => {
        throw new Error("injected Kanban save failure");
      };
      try {
        await expect(storage.kanban.deleteKanbanImage(imageTask.id, imageId)).rejects.toThrow(
          "injected Kanban save failure",
        );
        await expect(storage.kanban.deleteKanbanTask(taskToDelete.id)).rejects.toThrow(
          "injected Kanban save failure",
        );
      } finally {
        internals.saveJson = originalSaveJson;
        internals.updateStoreRows = originalUpdateStoreRows;
      }

      const tasks = await storage.kanban.getKanbanTasks("project-1");
      expect(tasks.find((task) => task.id === imageTask.id)?.images).toContainEqual(
        expect.objectContaining({ id: imageId }),
      );
      expect(tasks.find((task) => task.id === taskToDelete.id)?.images).toContainEqual(
        expect.objectContaining({ id: taskImageId }),
      );
      expect((await fs.stat(path.join(dataDir, "kanban-images", `${imageId}.webp`))).isFile()).toBe(
        true,
      );
      expect(
        (await fs.stat(path.join(dataDir, "kanban-images", `${taskImageId}.webp`))).isFile(),
      ).toBe(true);
    });
  });

  test("commits metadata and retries best-effort image cleanup", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const validImageBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
          '<rect width="1" height="1"/></svg>',
      ).toString("base64");
      const task = await storage.kanban.addKanbanTask("project-1", "Image", "");
      const withImage = await storage.kanban.addKanbanImage(task.id, "image.svg", validImageBase64);
      const imageId = withImage.images[0]!.id;
      const imagePath = path.join(dataDir, "kanban-images", `${imageId}.webp`);
      const originalRm = fs.rm;
      const originalWarn = console.warn;
      let cleanupAttempts = 0;
      let warnings = 0;
      fs.rm = (async (target, options) => {
        if (target === imagePath) {
          cleanupAttempts += 1;
          throw new Error("injected image cleanup failure");
        }
        return originalRm(target, options);
      }) as typeof fs.rm;
      console.warn = () => {
        warnings += 1;
      };

      try {
        await expect(storage.kanban.deleteKanbanImage(task.id, imageId)).resolves.toMatchObject({
          images: [],
        });
      } finally {
        fs.rm = originalRm;
        console.warn = originalWarn;
      }

      expect(cleanupAttempts).toBe(2);
      expect(warnings).toBe(1);
      expect((await storage.kanban.getKanbanTasks("project-1"))[0]?.images).toEqual([]);
      expect((await fs.stat(imagePath)).isFile()).toBe(true);
    });
  });

  test("rejects cross-task image deletion and traversal-shaped image IDs", async () => {
    await withStoragePair(async (storage, _second, dataDir) => {
      const validImageBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
          '<rect width="1" height="1"/></svg>',
      ).toString("base64");
      const owner = await storage.kanban.addKanbanTask("project-1", "Owner", "");
      const other = await storage.kanban.addKanbanTask("project-1", "Other", "");
      const withImage = await storage.kanban.addKanbanImage(
        owner.id,
        "image.svg",
        validImageBase64,
      );
      const imageId = withImage.images[0]!.id;
      const imagePath = path.join(dataDir, "kanban-images", `${imageId}.webp`);
      const outsidePath = path.join(dataDir, "outside.webp");
      await fs.writeFile(outsidePath, "sentinel");

      await expect(storage.kanban.deleteKanbanImage(other.id, imageId)).rejects.toThrow(
        "not found on task",
      );
      await expect(storage.kanban.deleteKanbanImage(owner.id, "../outside")).rejects.toThrow(
        "image ID is invalid",
      );
      await expect(storage.kanban.getKanbanImageData("../outside")).rejects.toThrow(
        "image ID is invalid",
      );
      await expect(storage.kanban.getKanbanImageData("/tmp/outside")).rejects.toThrow(
        "image ID is invalid",
      );

      expect((await fs.stat(imagePath)).isFile()).toBe(true);
      expect(await fs.readFile(outsidePath, "utf8")).toBe("sentinel");
      expect(
        (await storage.kanban.getKanbanTasks("project-1")).find((task) => task.id === owner.id)
          ?.images,
      ).toContainEqual(expect.objectContaining({ id: imageId }));

      const storedTasks = await storage.kanban.getKanbanTasks("project-1");
      storedTasks
        .find((task) => task.id === owner.id)!
        .images.push({
          id: "../outside",
          filename: "malformed.webp",
          createdAt: new Date(0).toISOString(),
        });
      await fs.writeFile(path.join(dataDir, "kanban.json"), JSON.stringify(storedTasks));
      const originalWarn = console.warn;
      console.warn = () => undefined;
      try {
        await storage.kanban.deleteKanbanTask(owner.id);
      } finally {
        console.warn = originalWarn;
      }
      expect(await fs.readFile(outsidePath, "utf8")).toBe("sentinel");
    });
  });

  test("preserves concurrent image and comment deletions across service instances", async () => {
    await withStoragePair(async (first, second) => {
      const validImageBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
          '<rect width="1" height="1"/></svg>',
      ).toString("base64");
      const task = await first.kanban.addKanbanTask("project-1", "Concurrent", "");
      const withComment = await first.kanban.addKanbanComment(task.id, "remove me");
      const withImage = await first.kanban.addKanbanImage(task.id, "remove.svg", validImageBase64);
      const commentId = withComment.comments[0]!.id;
      const imageId = withImage.images[0]!.id;

      await Promise.all([
        first.kanban.deleteKanbanComment(task.id, commentId),
        second.kanban.deleteKanbanImage(task.id, imageId),
      ]);

      const saved = (await first.kanban.getKanbanTasks("project-1"))[0]!;
      expect(saved.comments).toEqual([]);
      expect(saved.images).toEqual([]);
    });
  });
});
