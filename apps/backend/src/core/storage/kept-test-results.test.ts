import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { KEPT_TEST_RESULTS_LIMITS } from "@orkestrator/protocol/kept-test-results";
import { build, minute, testedReview, testRun } from "../work-history/test-support.js";
import type { PendingTestOutput } from "./kept-test-results.js";
import type { StorageService } from "./service.js";
import { readStoredValue, storageInternals, withTemporaryStorage } from "./test-support.js";

const DAY = 24 * 60 * 60 * 1_000;

async function withProject(run: (storage: StorageService) => Promise<void>): Promise<void> {
  await withTemporaryStorage(async (storage) => {
    await storage.addProject({
      id: "project-1",
      name: "One",
      gitUrl: "https://github.com/acme/app.git",
      localPath: null,
      addedAt: new Date(0).toISOString(),
      order: 0,
    });
    await storage.addEnvironment({
      id: "environment-1",
      projectId: "project-1",
      name: "library",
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
      buildPipelineId: "pipeline-1",
    });
    await run(storage);
  });
}

const save = (storage: StorageService, pipeline: BuildPipeline) =>
  storage.saveBuildPipeline(pipeline.id, "project-1", pipeline.environmentId, 2, pipeline);

const list = async (storage: StorageService) =>
  (await storage.keptTestResults.listKeptTestResults("project-1", "ticket-1")).results;

const rows = (storage: StorageService) =>
  readStoredValue(storage.getDataDir(), "kept-test-results.json") as Record<string, unknown>;

/** A build whose Test step ran one suite of 27 tests and a check. */
function tested(overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  const item = (id: string, kind: string, commandId: string) => ({
    id,
    kind,
    target: commandId,
    addedBy: "build",
    reason: "",
    status: "passed",
    runId: "run-1",
    commandId,
  });
  return build({
    testOrder: "after-fixes",
    validationRun: testRun("run-1", 15, 25, [
      {
        command: "python -m unittest",
        durationMs: 90_000,
        testSummary: { passed: 27, failed: 0, skipped: 0, source: "output" },
      },
      { command: "mise run lint", durationMs: 1_000 },
    ]),
    changeTests: {
      version: 1,
      status: "finished",
      items: [item("t1", "command", "command-0"), item("t2", "check", "command-1")],
      notes: [],
      notCovered: [],
      runs: [],
      attempts: 1,
    },
    ...overrides,
  } as Partial<BuildPipeline>);
}

describe("the kept test results", () => {
  test("a ticket still has its counts, times, exit codes and output after the deletion", async () => {
    await withProject(async (storage) => {
      const asked: PendingTestOutput[] = [];
      storage.keptTestResults.onFinishedCommands = (pending) => asked.push(...pending);
      await save(storage, tested({ phase: "verifying" }));
      expect(asked.map((entry) => entry.commandId)).toEqual(["command-0", "command-1"]);
      for (const entry of asked.splice(0))
        storage.keptTestResults.addOutput(entry, { stdout: "Ran 27 tests", stderr: "" });
      await save(storage, tested());
      // Read already, so nothing is asked for again.
      expect(asked).toEqual([]);
      expect(await list(storage)).toEqual([]);

      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      await storage.removeEnvironment("environment-1");
      const [kept, ...rest] = await list(storage);
      expect(rest).toEqual([]);
      expect(kept).toMatchObject({
        id: "pipeline-1",
        environmentName: "library",
        headline: "27 tests passed, 0 failed, 0 skipped.",
        facts: ["1 suite and 1 check passed.", "91 seconds."],
        runs: [
          {
            commands: [
              {
                tests: "27 tests passed, 0 failed, 0 skipped",
                exitCode: 0,
                durationMs: 90_000,
                output: { stdout: "Ran 27 tests" },
              },
              { check: true },
            ],
          },
        ],
      });
    });
  });

  test("a run a fix replaced keeps its counts and its output", async () => {
    await withProject(async (storage) => {
      storage.keptTestResults.onFinishedCommands = (pending) => {
        for (const entry of pending)
          storage.keptTestResults.addOutput(entry, { stdout: `from ${entry.runId}`, stderr: "" });
      };
      await save(storage, tested({ phase: "reworking" }));
      const second = tested();
      await save(
        storage,
        tested({ validationRun: { ...second.validationRun!, id: "run-2", startedAt: minute(40) } }),
      );
      await storage.deleteBuildPipeline("pipeline-1");
      const [kept] = await list(storage);
      expect(kept!.runs.map((run) => [run.id, run.commands[0]!.output?.stdout])).toEqual([
        ["run-1", "from run-1"],
        ["run-2", "from run-2"],
      ]);
    });
  });

  test("a build that ran no test keeps why", async () => {
    await withProject(async (storage) => {
      await save(
        storage,
        tested({
          validationRun: undefined,
          changeTests: {
            version: 1,
            status: "finished",
            items: [],
            notes: ["Only documentation changed."],
            notCovered: [],
            runs: [],
            attempts: 0,
          },
        }),
      );
      await storage.deleteBuildPipeline("pipeline-1");
      expect((await list(storage))[0]).toMatchObject({
        headline: "No tests ran.",
        ranNone: true,
        reason: "Only documentation changed.",
        runs: [],
      });
    });
  });

  test("a Multi Review is listed under the ticket of the build that made its environment", async () => {
    await withProject(async (storage) => {
      await save(storage, tested());
      const review = testedReview();
      await storage.saveMultiReviewWorkflow(review.id, "environment-1", 1, review);
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      await storage.deleteMultiReviewWorkflowsByEnvironment("environment-1");
      expect((await list(storage)).map((entry) => entry.kind).sort()).toEqual([
        "build",
        "multi-review",
      ]);
    });
  });

  test("output is bounded, and the oldest run loses its first", async () => {
    await withProject(async (storage) => {
      const big = "x".repeat(KEPT_TEST_RESULTS_LIMITS.outputBytes / 2 + 1);
      storage.keptTestResults.onFinishedCommands = (pending) => {
        for (const entry of pending)
          storage.keptTestResults.addOutput(entry, {
            stdout: entry.commandId === "command-0" ? big : "",
            stderr: "",
          });
      };
      await save(storage, tested({ phase: "reworking" }));
      await save(
        storage,
        tested({
          validationRun: { ...tested().validationRun!, id: "run-2", startedAt: minute(40) },
        }),
      );
      await storage.deleteBuildPipeline("pipeline-1");
      const [kept] = await list(storage);
      expect(kept!.runs.map((run) => run.commands[0]!.output?.missing)).toEqual([
        "limit",
        undefined,
      ]);
    });
  });

  test("expired rows are hidden at once, swept later, and go with their project", async () => {
    await withProject(async (storage) => {
      const { keptTestResults, workHistory } = storageInternals(storage).repos;
      await save(storage, tested());
      await storage.deleteBuildPipeline("pipeline-1");
      const later = () => new Date(Date.now() + 91 * DAY);
      keptTestResults.now = later;
      expect(await list(storage)).toEqual([]);
      expect(Object.keys(rows(storage))).toEqual(["build:pipeline-1"]);
      workHistory.now = later;
      await storage.workHistory.sweepWorkHistory();
      expect(rows(storage)).toEqual({});

      keptTestResults.now = () => new Date();
      await save(storage, tested({ id: "pipeline-2" }));
      await storage.deleteBuildPipeline("pipeline-2");
      expect(await list(storage)).toHaveLength(1);
      await storage.removeEnvironment("environment-1");
      await storage.removeProject("project-1");
      expect(rows(storage)).toEqual({});
    });
  });
});
