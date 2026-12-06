import { describe, expect, spyOn, test } from "bun:test";
import { createEnvironment } from "../storage/service.js";
import {
  readStoredValue,
  seedStore,
  storageInternals,
  withTemporaryStorage,
} from "../storage/test-support.js";
import type { KanbanTask } from "../storage/shared.js";
import { findKanbanTaskForEnvironment } from "./pr-monitor.js";

/**
 * Efficiency 2001 (S-3): the PR monitor's task lookup reuses its answer while
 * the Kanban and build-pipeline store revisions are unchanged, and re-reads
 * after a ticket moves.
 */
describe("PR monitor task lookup", () => {
  test("reads no board across checks at unchanged revisions and re-reads after a move", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = createEnvironment("proj-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      await storage.kanban.addKanbanTask("proj-1", "Unrelated", "");
      const task = await storage.kanban.addKanbanTask("proj-1", "Linked", "");
      await storage.kanban.updateKanbanTask(task.id, {
        environmentId: environment.id,
        prUrl: "https://github.com/acme/repo/pull/7",
        prState: "open",
      });
      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
        taskId: task.id,
        status: "backlog",
        prState: "open",
      });

      const context = storageInternals(storage).context;
      const loads = spyOn(context, "loadJson");
      const rows = spyOn(context, "loadStoreRow");
      const fields = spyOn(context, "loadStoreRowFieldsByOwner");
      const owners = spyOn(context, "loadStoreRowsByOwner");
      const pipelines = spyOn(storage, "listBuildPipelinesForEnvironment");
      const boardReads = () =>
        loads.mock.calls.filter(([file]) => String(file).endsWith("kanban.json")).length +
        rows.mock.calls.filter(([file]) => String(file).endsWith("kanban.json")).length +
        fields.mock.calls.length +
        owners.mock.calls.length +
        pipelines.mock.calls.length;
      try {
        for (let check = 0; check < 5; check += 1) {
          const found = await findKanbanTaskForEnvironment(storage, environment.id);
          expect(found?.taskId).toBe(task.id);
          // A caller changing its copy does not change the remembered answer.
          if (found) found.prState = "merged";
        }
        expect(boardReads()).toBe(0);

        await storage.kanban.updateKanbanTask(task.id, { status: "review" });
        rows.mockClear();
        fields.mockClear();
        await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
          taskId: task.id,
          status: "review",
          prState: "open",
        });
        // A revision change reselects by projected fields and reads one body.
        expect(
          rows.mock.calls.filter(([file]) => String(file).endsWith("kanban.json")),
        ).toHaveLength(1);
        expect(fields.mock.calls).toHaveLength(1);
      } finally {
        loads.mockRestore();
        rows.mockRestore();
        fields.mockRestore();
        owners.mockRestore();
        pipelines.mockRestore();
      }
    });
  });

  test("follows a link that moves to another ticket or to a build pipeline", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = createEnvironment("proj-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const first = await storage.kanban.addKanbanTask("proj-1", "First", "");
      const second = await storage.kanban.addKanbanTask("proj-1", "Second", "");
      await storage.kanban.updateKanbanTask(first.id, { environmentId: environment.id });
      expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(first.id);

      await storage.kanban.updateKanbanTask(first.id, { environmentId: undefined });
      await storage.kanban.updateKanbanTask(second.id, { environmentId: environment.id });
      expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(second.id);

      await storage.kanban.updateKanbanTask(second.id, { environmentId: undefined });
      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toBeNull();
      await storage.saveBuildPipeline("pipeline-1", "proj-1", environment.id, 1, {
        taskId: first.id,
        source: { type: "kanban" },
      });
      expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(first.id);
    });
  });
  test("reselects the first link when the previous ticket stays linked", async () => {
    await withTemporaryStorage(async (storage) => {
      const environment = createEnvironment("proj-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const first = await storage.kanban.addKanbanTask("proj-1", "First", "");
      const second = await storage.kanban.addKanbanTask("proj-1", "Second", "");
      await storage.kanban.updateKanbanTask(second.id, { environmentId: environment.id });
      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
        taskId: second.id,
      });

      await storage.kanban.updateKanbanTask(first.id, { environmentId: environment.id });
      await expect(
        storage.kanban.findKanbanTaskForEnvironment("proj-1", environment.id),
      ).resolves.toMatchObject({ id: first.id });
      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
        taskId: first.id,
      });
    });
  });

  test("keeps a direct ticket when another connection unlinks it after projection", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      const projectId = "proj-1";
      const environment = createEnvironment(projectId, { environmentType: "local" });
      await storage.addEnvironment(environment);
      const first = await storage.kanban.addKanbanTask(projectId, "First", "");
      const second = await storage.kanban.addKanbanTask(projectId, "Second", "");
      const fallback = await storage.kanban.addKanbanTask(projectId, "Pipeline", "");
      for (const task of [first, second]) {
        await storage.kanban.updateKanbanTask(task.id, { environmentId: environment.id });
      }
      await storage.saveBuildPipeline("pipeline-1", projectId, environment.id, 1, {
        taskId: fallback.id,
        source: { type: "kanban" },
      });
      const unlinked = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!.map((task) =>
        task.id === first.id ? { ...task, environmentId: undefined } : task,
      );
      const context = storageInternals(storage).context;
      const projectFields = context.loadStoreRowFieldsByOwner.bind(context);
      const fields = spyOn(context, "loadStoreRowFieldsByOwner").mockImplementationOnce(
        (...args) => {
          const projected = projectFields(...args);
          // seedStore commits on its own connection while the reader is paused.
          seedStore(dataDir, "kanban.json", unlinked);
          return projected;
        },
      );
      const pipelines = spyOn(storage, "listBuildPipelinesForEnvironment");
      try {
        await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
          taskId: first.id,
        });
        await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
          taskId: second.id,
        });
        expect(pipelines).toHaveBeenCalledTimes(0);
      } finally {
        fields.mockRestore();
        pipelines.mockRestore();
      }
    });
  });

  test("reselects after a project change and evicts after removal at unchanged revisions", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      const environment = createEnvironment("proj-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const first = await storage.kanban.addKanbanTask("proj-1", "First project", "");
      const second = await storage.kanban.addKanbanTask("proj-2", "Second project", "");
      for (const task of [first, second]) {
        await storage.kanban.updateKanbanTask(task.id, { environmentId: environment.id });
      }
      const revisions = () => [
        storage.kanban.kanbanStoreRevision(),
        storage.buildPipelineStoreRevision(),
      ];
      const before = revisions();

      expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(first.id);

      const moved = { ...environment, projectId: "proj-2" };
      seedStore(dataDir, "environments.json", [moved]);
      expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(second.id);

      await storage.removeEnvironment(environment.id);
      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toBeNull();

      await storage.addEnvironment(moved);
      const direct = spyOn(storage.kanban, "findKanbanTaskForEnvironment");
      try {
        expect((await findKanbanTaskForEnvironment(storage, environment.id))?.taskId).toBe(
          second.id,
        );
        expect(direct).toHaveBeenCalledTimes(1);
        expect(revisions()).toEqual(before);
      } finally {
        direct.mockRestore();
      }
    });
  });

  test("finds the pipeline's project-local ticket on a document board", async () => {
    await withTemporaryStorage(async (storage, dataDir) => {
      const environment = createEnvironment("proj-1", { environmentType: "local" });
      await storage.addEnvironment(environment);
      const task = await storage.kanban.addKanbanTask("proj-1", "Local", "");
      const [row] = readStoredValue<KanbanTask[]>(dataDir, "kanban.json")!;
      seedStore(dataDir, "kanban.json", [
        { ...row!, projectId: "proj-2", status: "done" },
        { ...row!, status: "review" },
      ]);
      await storage.saveBuildPipeline("pipeline-1", "proj-1", environment.id, 1, {
        taskId: task.id,
        source: { type: "kanban" },
      });

      await expect(findKanbanTaskForEnvironment(storage, environment.id)).resolves.toMatchObject({
        taskId: task.id,
        status: "review",
      });
    });
  });
});
