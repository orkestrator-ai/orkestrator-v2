import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { KEPT_TEST_RESULTS_LIMITS } from "@orkestrator/protocol/kept-test-results";
import { build, minute, testedReview, testRun } from "../work-history/test-support.js";
import { KeptTestOutputReader } from "../work-history/index.js";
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

/** Bun's last line, as the environment's output files hold it. */
const output = (text: string) => ({
  resultId: "x",
  status: "passed" as const,
  stdout: {
    contentBase64: Buffer.from(text).toString("base64"),
    totalBytes: Buffer.byteLength(text),
    startOffset: 0,
  },
  stderr: null,
});

/** The row of a build whose record is gone. */
const outputs = async (storage: StorageService) =>
  (await list(storage))[0]?.runs[0]?.commands.map((command) => command.output);

describe("before an environment is deleted", () => {
  test("a build that finished before its tests were kept gets its row and its output", async () => {
    await withProject(async (storage) => {
      await save(storage, tested());
      storageInternals(storage).repos.keptTestResults.deleteKeptTestResultsForProject("project-1");
      expect(rows(storage)).toEqual({});
      const reader = new KeptTestOutputReader(storage.keptTestResults, async () =>
        output("27 passed\n"),
      );
      try {
        await reader.captureEnvironment("environment-1", "project-1");
      } finally {
        reader.stop();
      }
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      const kept = { stdout: "27 passed", stderr: "" };
      expect(await outputs(storage)).toEqual([kept, kept]);
    });
  });

  test("output that could not be read is asked for once more", async () => {
    await withProject(async (storage) => {
      let up = false;
      const reader = new KeptTestOutputReader(storage.keptTestResults, async () => {
        if (!up) throw new Error("not now");
        return output("27 passed\n");
      });
      try {
        await save(storage, tested());
        await reader.idle();
        up = true;
        await reader.captureEnvironment("environment-1", "project-1");
      } finally {
        reader.stop();
      }
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      const kept = { stdout: "27 passed", stderr: "" };
      expect(await outputs(storage)).toEqual([kept, kept]);
    });
  });

  test("a failed read never replaces output that was read", async () => {
    await withProject(async (storage) => {
      await save(storage, tested());
      const at = { key: "build:pipeline-1", runId: "run-1", commandId: "command-0" };
      storage.keptTestResults.addOutput(at, { stdout: "27 passed", stderr: "" });
      storage.keptTestResults.addOutput(at, { stdout: "", stderr: "", missing: "unreadable" });
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      expect((await outputs(storage))?.[0]).toEqual({ stdout: "27 passed", stderr: "" });
    });
  });
});

describe("the kept test results", () => {
  test("work deleted a month after it ended still expires 90 days after its end", async () => {
    await withProject(async (storage) => {
      const { keptTestResults, workHistory } = storageInternals(storage).repos;
      const at = (days: number) => {
        const now = () => new Date(Date.now() + days * DAY);
        keptTestResults.now = now;
        workHistory.now = now;
      };
      const ends = () =>
        Object.entries(rows(storage))
          .map(([key, row]) => [key, (row as { endedAt: string }).endedAt])
          .sort();
      await save(storage, tested());
      const review = testedReview();
      await storage.saveMultiReviewWorkflow(review.id, "environment-1", 1, review);
      const ended = ends();
      expect(ended.map(([key]) => key)).toEqual(["build:pipeline-1", "multi-review:review-1"]);

      at(29);
      await storage.deleteBuildPipelinesByEnvironment("environment-1");
      await storage.deleteMultiReviewWorkflowsByEnvironment("environment-1");
      expect(ends()).toEqual(ended);
      at(88);
      expect(await list(storage)).toHaveLength(2);
      at(91);
      expect(await list(storage)).toEqual([]);
    });
  });

  test("more results than one page are all reachable, newest first", async () => {
    await withProject(async (storage) => {
      const ids = Array.from({ length: 11 }, (_, index) => `pipeline-${index + 1}`);
      for (const id of ids) {
        await save(storage, tested({ id }));
        await storage.deleteBuildPipeline(id);
      }
      const read = (before?: string) =>
        storage.keptTestResults.listKeptTestResults("project-1", "ticket-1", before);
      const first = await read();
      expect(first.results).toHaveLength(KEPT_TEST_RESULTS_LIMITS.page);
      const second = await read(first.nextBefore);
      expect(second.results).toHaveLength(1);
      expect(second.nextBefore).toBeUndefined();
      const found = [...first.results, ...second.results];
      expect(found.map((entry) => entry.id).sort()).toEqual(ids.toSorted());
      const ends = found.map((entry) => entry.endedAt!);
      expect(ends).toEqual(ends.toSorted().toReversed());
    });
  });

  test("the checks of an earlier run stay checks after a repair", async () => {
    await withProject(async (storage) => {
      await save(storage, tested({ phase: "reworking" }));
      const { validationRun, changeTests } = tested();
      await save(
        storage,
        tested({
          validationRun: { ...validationRun!, id: "run-2", startedAt: minute(40) },
          validationHistory: [
            {
              runId: "run-1",
              iteration: 0,
              status: "completed",
              headRef: "a".repeat(40),
              startedAt: validationRun!.startedAt,
              commands: validationRun!.results,
            },
          ],
          // The list now names only the newest run.
          changeTests: {
            ...changeTests!,
            items: changeTests!.items.map((entry) => ({ ...entry, runId: "run-2" })),
          },
        }),
      );
      await storage.deleteBuildPipeline("pipeline-1");
      const [kept] = await list(storage);
      expect(kept!.runs.map((run) => run.commands.map((command) => command.check))).toEqual([
        [undefined, true],
        [undefined, true],
      ]);
    });
  });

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

test("a kept command that ran no tests says so, and only then", async () => {
  await withProject(async (storage) => {
    const pipeline = tested();
    pipeline.validationRun!.results[0]!.testSummary = {
      passed: 0,
      failed: 0,
      skipped: 0,
      source: "output",
    };
    await save(storage, pipeline);
    await storage.deleteBuildPipeline(pipeline.id);
    const commands = (await list(storage))[0]!.runs[0]!.commands;
    expect(commands.map((command) => command.ranNone)).toEqual([true, undefined]);
    expect(commands[0]!.tests).toBe("No tests ran");
  });
});
