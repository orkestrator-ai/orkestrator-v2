import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "./service.js";
import {
  readStoredValue,
  seedStore,
  storageFilesContain,
  storageDatabase,
} from "./test-support.js";

async function withStorage<T>(run: (storage: StorageService) => Promise<T>): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-build-pipelines-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  for (const id of ["e1", "e2", "e3"]) {
    await storage.addEnvironment({
      id,
      projectId: "proj-1",
      name: id,
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
    });
  }
  try {
    return await run(storage);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

const snapshot = (phase = "building") => ({ id: "p1", phase });

describe("StorageService build pipelines", () => {
  test("stores a pipeline before its environment exists", async () => {
    await withStorage(async (storage) => {
      // The blank environment id is the whole point: a pipeline is created
      // before the environment it will run in.
      const saved = await storage.saveBuildPipeline("p1", "proj-1", "", 1, snapshot());
      expect(saved).toMatchObject({
        id: "p1",
        projectId: "proj-1",
        environmentId: "",
        revision: 1,
      });
      expect(await storage.getBuildPipeline("p1")).toMatchObject({ revision: 1 });
    });
  });

  test("says from when on a pipeline can have ended", async () => {
    await withStorage(async (storage) => {
      const cancelledAt = "2026-12-23T10:02:00.000Z";
      const completedAt = "2026-12-23T10:01:00.000Z";
      const ended = { ...snapshot("failed"), cancelledAt, sessions: [{ completedAt }, {}] };
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, snapshot());
      expect((await storage.listBuildPipelineStates())[0]).not.toHaveProperty("endedAfter");
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, ended, 1);
      expect((await storage.listBuildPipelineStates())[0]).toMatchObject({
        attempt: "0:2",
        endedAfter: cancelledAt,
      });
    });
  });

  test("names the environments whose newest pipeline stopped before it had a pull request", async () => {
    await withStorage(async (storage) => {
      const stopped = { phase: "failed", failureContext: { phase: "creating-pr" } };
      const paused = { phase: "paused", pausedFromPhase: "creating-pr" };
      const save = (id: string, environmentId: string, change: object, createdAt = "2026-12-01") =>
        storage.saveBuildPipeline(id, "proj-1", environmentId, 1, { id, createdAt, ...change });
      const environment = (await storage.getEnvironment("e1"))!;
      for (const id of [
        "stopped",
        "paused",
        "running",
        "failed-before",
        "cancelled",
        "push-only",
        "built-again",
      ])
        await storage.addEnvironment({ ...environment, id, name: id });
      await save("p1", "stopped", stopped);
      await save("p2", "paused", paused);
      await save("p3", "running", { phase: "creating-pr" });
      await save("p4", "failed-before", { ...stopped, failureContext: { phase: "reviewing" } });
      await save("p5", "cancelled", { ...stopped, cancelledAt: "2026-12-02T00:00:00.000Z" });
      await save("p6", "push-only", { ...stopped, delivery: { policy: "push-no-pr" } });
      await save("p7", "built-again", stopped);
      await save("p8", "built-again", { phase: "complete" }, "2026-12-02");
      expect([...(await storage.environmentsAwaitingPullRequest())].sort()).toEqual([
        "paused",
        "stopped",
      ]);
    });
  });

  test("lists only one environment's pipelines in one project", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());
      await storage.saveBuildPipeline("p2", "proj-1", "e2", 1, { id: "p2", phase: "building" });
      await storage.saveBuildPipeline("p3", "proj-1", "e1", 1, { id: "p3", phase: "complete" });

      const ids = async (projectId: string, environmentId: string) =>
        (await storage.listBuildPipelinesForEnvironment(projectId, environmentId))
          .map((record) => record.id)
          .sort();
      expect(await ids("proj-1", "e1")).toEqual(["p1", "p3"]);
      expect(await ids("proj-1", "e3")).toEqual([]);
      expect(await ids("proj-2", "e1")).toEqual([]);
    });
  });

  test("increments the revision on every write", async () => {
    await withStorage(async (storage) => {
      expect((await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot())).revision).toBe(
        1,
      );
      expect((await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot())).revision).toBe(
        2,
      );
      expect((await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot())).revision).toBe(
        3,
      );
    });
  });

  test("rejects a write whose expected revision is stale", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot(), 0);
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("reviewing"), 1);

      // A second client still believing it is at revision 1 must lose.
      await expect(
        storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("verifying"), 1),
      ).rejects.toThrow("revision conflict");
      expect(await storage.getBuildPipeline("p1")).toMatchObject({
        snapshot: { phase: "reviewing" },
        revision: 2,
      });
    });
  });

  test("atomically reserves one active pipeline per GitHub issue", async () => {
    await withStorage(async (storage) => {
      const githubSnapshot = (id: string, phase = "creating-environment") => ({
        id,
        phase,
        source: {
          type: "github",
          repositoryOwner: "OpenAI",
          repositoryName: "Codex",
          issueNumber: 42,
        },
      });
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, githubSnapshot("p1"));
      await expect(
        storage.saveBuildPipeline("p2", "proj-1", "", 1, githubSnapshot("p2")),
      ).rejects.toThrow("active build already exists");

      await storage.saveBuildPipeline("p1", "proj-1", "", 1, githubSnapshot("p1", "complete"));
      await expect(
        storage.saveBuildPipeline("p2", "proj-1", "", 1, githubSnapshot("p2")),
      ).resolves.toMatchObject({ id: "p2" });
    });
  });

  test("rejects a first write that expects an existing record", async () => {
    await withStorage(async (storage) => {
      await expect(
        storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot(), 3),
      ).rejects.toThrow("revision conflict");
    });
  });

  test("refuses to move a pipeline between projects", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());
      await expect(storage.saveBuildPipeline("p1", "proj-2", "e1", 1, snapshot())).rejects.toThrow(
        "another project",
      );
    });
  });

  test("lists only the requested project, oldest write first", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());
      await storage.saveBuildPipeline("p2", "proj-2", "e2", 1, { id: "p2" });
      await storage.saveBuildPipeline("p3", "proj-1", "e3", 1, { id: "p3" });

      const listed = await storage.listBuildPipelines("proj-1");
      expect(listed.map((entry) => entry.id)).toEqual(["p1", "p3"]);
    });
  });

  test("lists every valid pipeline across projects, oldest write first", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());
      await storage.saveBuildPipeline("p2", "proj-2", "e2", 1, { id: "p2" });

      const dataDir = storage.getDataDir();
      const stored = readStoredValue<Record<string, Record<string, unknown>>>(
        dataDir,
        "build-pipelines.json",
      )!;
      stored.p1!.updatedAt = "2026-07-29T10:00:00.000Z";
      stored.p2!.updatedAt = "2026-07-29T09:00:00.000Z";
      stored.corrupt = { id: "corrupt", revision: "bad" };
      seedStore(dataDir, "build-pipelines.json", stored);

      const listed = await storage.listAllBuildPipelines();
      expect(listed.map((entry) => [entry.id, entry.projectId])).toEqual([
        ["p2", "proj-2"],
        ["p1", "proj-1"],
      ]);
    });
  });

  test("deletes by environment and reports what it removed", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());
      await storage.saveBuildPipeline("p2", "proj-1", "e1", 1, { id: "p2" });
      await storage.saveBuildPipeline("p3", "proj-1", "e2", 1, { id: "p3" });

      expect((await storage.deleteBuildPipelinesByEnvironment("e1")).sort()).toEqual(["p1", "p2"]);
      expect((await storage.listBuildPipelines("proj-1")).map((entry) => entry.id)).toEqual(["p3"]);
    });
  });

  test("deleting an unknown pipeline is a no-op rather than an error", async () => {
    await withStorage(async (storage) => {
      await expect(storage.deleteBuildPipeline("never-existed")).resolves.toBeUndefined();
    });
  });

  test("rejects a snapshot that is not a JSON object", async () => {
    await withStorage(async (storage) => {
      await expect(
        storage.saveBuildPipeline("p1", "proj-1", "e1", 1, "not-an-object"),
      ).rejects.toThrow("must be a JSON object");
    });
  });

  test("rejects non-serializable snapshots and malformed revision metadata", async () => {
    await withStorage(async (storage) => {
      const circular: Record<string, unknown> = { id: "p1" };
      circular.self = circular;
      await expect(storage.saveBuildPipeline("p1", "proj-1", "e1", 1, circular)).rejects.toThrow(
        "JSON serializable",
      );
      await expect(storage.saveBuildPipeline("p1", "proj-1", "e1", 0, snapshot())).rejects.toThrow(
        "positive integer",
      );
      await expect(
        storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot(), -1),
      ).rejects.toThrow("non-negative integer");
      await expect(
        storage.saveBuildPipeline("p1", "proj-1", null as unknown as string, 1, snapshot()),
      ).rejects.toThrow("must be a string");
    });
  });

  test("rejects an over-sized snapshot rather than truncating the task", async () => {
    await withStorage(async (storage) => {
      const huge = { id: "p1", blob: "x".repeat(33 * 1024 * 1024) };
      await expect(storage.saveBuildPipeline("p1", "proj-1", "e1", 1, huge)).rejects.toThrow(
        "32 MB limit",
      );
    });
  });

  test("ignores a corrupt record instead of failing every read", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("good", "proj-1", "e1", 1, snapshot());
      const dataDir = storage.getDataDir();
      const stored = readStoredValue<Record<string, unknown>>(dataDir, "build-pipelines.json")!;
      stored.corrupt = { id: "corrupt", revision: "not-a-number" };
      seedStore(dataDir, "build-pipelines.json", stored);

      expect((await storage.listBuildPipelines("proj-1")).map((entry) => entry.id)).toEqual([
        "good",
      ]);
      expect(await storage.getBuildPipeline("corrupt")).toBeNull();
    });
  });

  test("serializes concurrent writes so the revision never collides", async () => {
    await withStorage(async (storage) => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot()),
        ),
      );
      const revisions = results.map((result) => result.revision).sort((a, b) => a - b);
      expect(revisions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
  });

  test("serializes concurrent writes across StorageService instances", async () => {
    await withStorage(async (storage) => {
      const second = new StorageService(storage.getDataDir());
      await second.init();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          (index % 2 === 0 ? storage : second).saveBuildPipeline(
            "p1",
            "proj-1",
            "e1",
            1,
            snapshot(),
          ),
        ),
      );
      expect(results.map((result) => result.revision).sort((a, b) => a - b)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8,
      ]);
    });
  });

  test("rejects a nonblank environment that does not exist or is being deleted", async () => {
    await withStorage(async (storage) => {
      await expect(
        storage.saveBuildPipeline("missing", "proj-1", "missing", 1, snapshot()),
      ).rejects.toThrow("environment not found");

      await storage.updateEnvironment("e1", {
        deletionRequestedAt: new Date().toISOString(),
      });
      await expect(storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot())).rejects.toThrow(
        "being deleted",
      );
    });
  });

  test("deletes a linked pipeline while its stored environment id is still blank", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, snapshot());
      await storage.updateEnvironment("e1", { buildPipelineId: "p1" });

      expect(await storage.deleteBuildPipelinesByEnvironment("e1", "p1")).toEqual(["p1"]);
      expect(await storage.getBuildPipeline("p1")).toBeNull();
    });
  });

  test("keeps a linked pipeline that another environment owns", async () => {
    await withStorage(async (storage) => {
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot());

      expect(await storage.deleteBuildPipelinesByEnvironment("fork-of-e1", "p1")).toEqual([]);
      expect(await storage.getBuildPipeline("p1")).toMatchObject({ environmentId: "e1" });
    });
  });

  test("projects a workflow environment without cloning the full pipeline", async () => {
    await withStorage(async (storage) => {
      expect(await storage.getBuildPipelineEnvironmentId("missing")).toBeUndefined();
      await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, {
        ...snapshot(),
        environmentId: "e1",
      });
      expect(await storage.getBuildPipelineEnvironmentId("p1")).toBe("e1");
      await storage.saveBuildPipeline("p1", "proj-1", "e2", 2, {
        ...snapshot(),
        environmentId: "e2",
      });
      expect(await storage.getBuildPipelineEnvironmentId("p1")).toBe("e2");
    });
  });

  test("rejects blank identifiers", async () => {
    await withStorage(async (storage) => {
      await expect(storage.getBuildPipeline("")).rejects.toThrow("must not be blank");
      await expect(storage.listBuildPipelines("")).rejects.toThrow("must not be blank");
      await expect(storage.saveBuildPipeline("", "proj-1", "e1", 1, snapshot())).rejects.toThrow(
        "must not be blank",
      );
      await expect(storage.saveBuildPipeline("p1", "", "e1", 1, snapshot())).rejects.toThrow(
        "must not be blank",
      );
      await expect(storage.deleteBuildPipeline("")).rejects.toThrow("must not be blank");
      await expect(storage.deleteBuildPipelinesByEnvironment("")).rejects.toThrow(
        "must not be blank",
      );
      await expect(storage.deleteBuildPipelinesByEnvironment("e1", "   ")).rejects.toThrow(
        "must not be blank",
      );
    });
  });

  describe("deletion scrubbing", () => {
    /**
     * Whether `needle` survives anywhere in the database files: live rows,
     * free pages or retained WAL frames of earlier revisions.
     */
    function storedAnywhere(storage: StorageService, needle: string): boolean {
      return storageFilesContain(storage.getDataDir(), needle);
    }

    test("removes a deleted environment's task snapshots from every earlier revision", async () => {
      await withStorage(async (storage) => {
        // Task snapshots embed attachment data and full review findings, so an
        // early revision surviving in a backup is a real disclosure.
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, {
          id: "p1",
          phase: "building",
          notes: "EMBEDDED-ATTACHMENT",
        });
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("reviewing"), 1);
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("complete"), 2);
        expect(storedAnywhere(storage, "EMBEDDED-ATTACHMENT")).toBe(true);

        await storage.deleteBuildPipelinesByEnvironment("e1");

        expect(storedAnywhere(storage, "EMBEDDED-ATTACHMENT")).toBe(false);
      });
    });

    test("single-pipeline deletion removes its snapshots from every earlier revision", async () => {
      await withStorage(async (storage) => {
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, {
          id: "p1",
          phase: "building",
          notes: "SINGLE-DELETE-SECRET",
        });
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("reviewing"), 1);
        expect(storedAnywhere(storage, "SINGLE-DELETE-SECRET")).toBe(true);

        await storage.deleteBuildPipeline("p1");

        expect(storedAnywhere(storage, "SINGLE-DELETE-SECRET")).toBe(false);
      });
    });

    test("leaves another environment's pipelines intact", async () => {
      await withStorage(async (storage) => {
        await storage.saveBuildPipeline("p2", "proj-1", "e2", 1, {
          id: "p2",
          phase: "building",
          notes: "KEEP-ME",
        });
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, {
          id: "p1",
          phase: "building",
          notes: "DROP-ME",
        });
        await storage.saveBuildPipeline("p1", "proj-1", "e1", 1, snapshot("complete"), 1);

        expect(storedAnywhere(storage, "DROP-ME")).toBe(true);

        await storage.deleteBuildPipelinesByEnvironment("e1");

        expect(storedAnywhere(storage, "KEEP-ME")).toBe(true);
        expect(storedAnywhere(storage, "DROP-ME")).toBe(false);
        expect(await storage.getBuildPipeline("p2")).not.toBeNull();
      });
    });

    test("does not rewrite the store when the environment owned no pipelines", async () => {
      await withStorage(async (storage) => {
        await storage.saveBuildPipeline("p2", "proj-1", "e2", 1, {
          id: "p2",
          phase: "building",
          notes: "KEEP-ME",
        });
        const database = storageDatabase(storage);
        const revision = database.storeRevision("build-pipelines");

        expect(await storage.deleteBuildPipelinesByEnvironment("e1")).toEqual([]);

        expect(database.storeRevision("build-pipelines")).toBe(revision);
        expect(storedAnywhere(storage, "KEEP-ME")).toBe(true);
        expect(await storage.getBuildPipeline("p2")).toMatchObject({
          revision: 1,
          snapshot: { notes: "KEEP-ME" },
        });
      });
    });
  });
});
