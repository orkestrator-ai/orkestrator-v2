import { describe, expect, spyOn, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { WorkRecord } from "@orkestrator/protocol/work-history";
import { build, minute, PRIVATE, review, session, testRun } from "../work-history/test-support.js";
import type { StorageService } from "./service.js";
import {
  readStoredValue,
  seedStore,
  seedUnreadableStore,
  storageInternals,
  withTemporaryStorage,
} from "./test-support.js";

const PR = "https://github.com/acme/app/pull/7";
const DAY = 24 * 60 * 60 * 1_000;

async function withProject(
  run: (storage: StorageService) => Promise<void>,
  buildPipelineId?: string,
): Promise<void> {
  await withTemporaryStorage(async (storage) => {
    await storage.addProject({
      id: "project-1",
      name: "One",
      gitUrl: "https://github.com/acme/app.git",
      localPath: null,
      addedAt: new Date(0).toISOString(),
      order: 0,
    });
    await addEnvironment(storage, "environment-1", buildPipelineId);
    await run(storage);
  });
}

function addEnvironment(storage: StorageService, id: string, buildPipelineId?: string) {
  return storage.addEnvironment({
    id,
    projectId: "project-1",
    name: `name of ${id}`,
    branch: "build",
    containerId: null,
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    ...(buildPipelineId ? { buildPipelineId } : {}),
  });
}

const save = (storage: StorageService, pipeline: BuildPipeline) =>
  storage.saveBuildPipeline(pipeline.id, "project-1", pipeline.environmentId, 2, pipeline);

const finished = (overrides: Partial<BuildPipeline> = {}) =>
  build({
    sessions: [session("build", 5, 15), session("pr", 25, 28)],
    validationRun: testRun("run-1", 15, 25, [
      { command: "mise run test", durationMs: 300_000, queuedMs: 240_000 },
    ]),
    shippedPullRequestUrl: PR,
    ...overrides,
  });

const list = async (storage: StorageService, query = {}) =>
  (await storage.workHistory.listRecentWork("project-1", query)).work;

/** Moves the repository's clock; records use the storage clock for their end. */
function setNow(storage: StorageService, at: number): void {
  storageInternals(storage).repos.workHistory.now = () => new Date(at);
}

describe("the work history", () => {
  test("a finished build is still listed after its environment and record are deleted", async () => {
    await withProject(async (storage) => {
      storage.workHistory.attachChangeSizeSource((id) =>
        id === "environment-1"
          ? { additions: 10, deletions: 2, filesChanged: 3, truncated: false }
          : undefined,
      );
      const task = await storage.kanban.addKanbanTask("project-1", "Keep the timings", PRIVATE);
      await save(storage, finished({ phase: "building", taskId: task.id }));
      expect(await list(storage)).toEqual([]);

      await save(storage, finished({ taskId: task.id }));
      // The change is no longer measured, and the PR merged, by the time it is deleted.
      storage.workHistory.attachChangeSizeSource(() => undefined);
      await storage.updateEnvironment("environment-1", { prUrl: PR, prState: "merged" });
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      await storage.removeEnvironment("environment-1");
      await storage.kanban.deleteKanbanTask(task.id);

      expect(await storage.getBuildPipeline("pipeline-1")).toBeNull();
      const [record, ...rest] = await list(storage);
      expect(rest).toEqual([]);
      expect(record).toMatchObject({
        id: "pipeline-1",
        environmentName: "name of environment-1",
        ticket: { id: task.id, number: String(task.ticketNumber) },
        outcome: "completed",
        waitedMs: 240_000,
        change: { files: 3, additions: 10, deletions: 2 },
        pullRequest: { url: PR, state: "merged" },
        tests: { runs: [{ commands: [{ waitedMs: 240_000, ranMs: 300_000, result: "passed" }] }] },
      });
      expect(record!.steps.map((step) => step.step)).toEqual(["setup", "build", "tests", "pr"]);
      expect(
        JSON.stringify(readStoredValue(storage.getDataDir(), "work-history.json")),
      ).not.toContain(PRIVATE);
    });
  });

  test("an unfinished build deleted with its environment is listed as stopped", async () => {
    await withProject(async (storage) => {
      await save(storage, finished({ phase: "reviewing" }));
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      const [record] = await list(storage);
      expect(record).toMatchObject({ outcome: "stopped", reachedStep: "review" });
      expect(record!.endedAt).not.toBe("unknown");
    });
  });

  test("a build that runs again leaves the list until it ends again", async () => {
    await withProject(async (storage) => {
      await save(storage, finished({ phase: "failed" }));
      expect(await list(storage)).toMatchObject([{ outcome: "failed" }]);
      await save(storage, finished({ phase: "building" }));
      expect(await list(storage)).toEqual([]);
      await save(storage, finished());
      expect(await list(storage)).toMatchObject([{ outcome: "completed" }]);
    });
  });

  test("a Multi Review is recorded when its report is ready, and kept after deletion", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      const store = (overrides = {}) =>
        storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review(overrides));
      await store({ phase: "reviewing" });
      expect(await list(storage, { kind: "multi-review" })).toEqual([]);
      const ready = await store();
      const first = await list(storage, { kind: "multi-review" });
      expect(first).toMatchObject([
        {
          outcome: "completed",
          reachedStep: "consolidation",
          endedAt: ready.updatedAt,
          ticket: { title: "Keep the timings" },
        },
      ]);
      // Later saves of a finished review do not move its end.
      await Bun.sleep(5);
      await store({ autoPr: true });
      expect(await list(storage, { kind: "multi-review" })).toEqual(first);

      await store({ phase: "addressing-findings" });
      expect(await list(storage, { kind: "multi-review" })).toEqual([]);
      await storage.deleteMultiReviewWorkflowsByEnvironment("environment-1");
      expect(await list(storage, { kind: "multi-review" })).toMatchObject([
        { outcome: "stopped", reachedStep: "address-findings" },
      ]);
    }, "pipeline-1");
  });

  test("a summary that cannot be written stops neither a save nor a deletion", async () => {
    await withProject(async (storage) => {
      const internals = storageInternals(storage);
      const write = spyOn(
        internals.repos.workHistory as never as { write(): Promise<void> },
        "write",
      );
      const logs = captureLogs();
      try {
        write.mockImplementation(async () => {
          throw new Error(PRIVATE);
        });
        await save(storage, finished());
        await storage.deleteBuildPipelinesByEnvironment("environment-1");
        expect(await storage.getBuildPipeline("pipeline-1")).toBeNull();
        expect(logs.lines.join("\n")).toContain("work-history.record-failed");
        expect(logs.lines.join("\n")).not.toContain(PRIVATE);
      } finally {
        write.mockRestore();
        logs.restore();
      }
    });
  });

  test("an unreadable store stops neither a save nor a deletion", async () => {
    await withProject(async (storage) => {
      seedUnreadableStore(storage.getDataDir(), "work-history.json");
      await save(storage, finished());
      await storage.deleteBuildPipeline("pipeline-1");
      expect(await storage.getBuildPipeline("pipeline-1")).toBeNull();
      expect(Array.isArray(await list(storage))).toBe(true);
    });
  });

  test("the sweep removes records past ninety days and leaves newer ones", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      await storage.deleteBuildPipeline("pipeline-1");
      const [record] = await list(storage);
      const ended = Date.parse(record!.endedAt);

      setNow(storage, ended + 90 * DAY - 1_000);
      await storage.workHistory.sweepWorkHistory();
      expect(await list(storage)).toHaveLength(1);

      setNow(storage, ended + 90 * DAY + 1_000);
      // Hidden at once, and gone from the store with the next hourly sweep.
      expect(await list(storage)).toEqual([]);
      setNow(storage, ended + 90 * DAY + 2 * 60 * 60 * 1_000);
      await storage.workHistory.sweepWorkHistory();
      expect(readStoredValue(storage.getDataDir(), "work-history.json")).toEqual({});
    });
  });

  test("the sweep records finished work that has no record yet", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      await storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review());
      // As left by a version from before this store.
      seedStore(storage.getDataDir(), "work-history.json", {});
      expect(await list(storage)).toEqual([]);
      await storage.workHistory.sweepWorkHistory();
      const work = await list(storage);
      expect(work.map((record) => record.kind).sort()).toEqual(["build", "multi-review"]);
      // Its last step's end, not the time of a later save.
      expect(work.find((record) => record.kind === "multi-review")!.endedAt).toBe(minute(24));
    });
  });

  test("pages newest first and shows the pull request as it is now", async () => {
    await withProject(async (storage) => {
      await storage.updateEnvironment("environment-1", { prUrl: PR, prState: "open" });
      for (let index = 0; index < 3; index += 1) {
        await save(storage, finished({ id: `pipeline-${index}` }));
        await Bun.sleep(3);
      }
      const first = await storage.workHistory.listRecentWork("project-1", { limit: 2 });
      expect(first.work.map((record: WorkRecord) => record.id)).toEqual([
        "pipeline-2",
        "pipeline-1",
      ]);
      await storage.updateEnvironment("environment-1", { prState: "merged" });
      const second = await storage.workHistory.listRecentWork("project-1", {
        limit: 2,
        before: first.nextBefore!,
      });
      expect(second.work).toMatchObject([
        { id: "pipeline-0", pullRequest: { url: PR, state: "merged" } },
      ]);
      expect(second.nextBefore).toBeUndefined();
      expect(await storage.workHistory.listRecentWork("project-2")).toMatchObject({ work: [] });
    });
  });

  test("records leave with their project", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      await storage.removeEnvironment("environment-1");
      expect(await list(storage)).toHaveLength(1);
      await storage.removeProject("project-1");
      expect(await list(storage)).toEqual([]);
    });
  });
});
