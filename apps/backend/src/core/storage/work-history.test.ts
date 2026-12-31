import { describe, expect, spyOn, test } from "bun:test";
import {
  MAX_PIPELINE_VALIDATION_HISTORY,
  type BuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { WorkRecord } from "@orkestrator/protocol/work-history";
import { summarizeValidationRun } from "../build-pipeline/validation-history.js";
import { MAX_KEPT_ADDRESS_FINDINGS_TURNS } from "../work-history/address-findings-turns.js";
import {
  build,
  minute,
  PRIVATE,
  review,
  session,
  testedReview,
  testRun,
} from "../work-history/test-support.js";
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

  test("a record shows its ticket's number as the board shows it now", async () => {
    await withProject(async (storage) => {
      const task = await storage.kanban.addKanbanTask("project-1", "Numbered later", "");
      await save(storage, finished({ taskId: task.id }));
      const { context } = storageInternals(storage);
      const file = context.file("work-history.json");
      const recorded = context.loadStoreRow(file, "build:pipeline-1") as unknown as WorkRecord;
      // As a leaf recorded it before the command node had numbered the ticket.
      context.updateStoreRow(file, "build:pipeline-1", () => ({
        result: undefined,
        value: { ...recorded, ticket: { id: task.id, number: "temp-bcdfgh", title: "T" } },
      }));
      expect((await list(storage))[0]!.ticket).toMatchObject({ number: task.ticketNumber });
    });
  });

  test("a record made before the machine wait was measured reads as unknown, not as zero", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      const { context } = storageInternals(storage);
      const file = context.file("work-history.json");
      const old = structuredClone(
        context.loadStoreRow(file, "build:pipeline-1"),
      ) as unknown as WorkRecord;
      // As an older version stored it: without the field anywhere.
      const without = JSON.parse(
        JSON.stringify(old, (key, value) => (key === "machineWaitMs" ? undefined : value)),
      ) as WorkRecord;
      expect(JSON.stringify(old)).toContain("machineWaitMs");
      context.updateStoreRow<void>(file, "build:pipeline-1", () => ({
        result: undefined,
        value: without,
      }));

      expect(await list(storage)).toMatchObject([
        {
          waitedMs: 240_000,
          machineWaitMs: "unknown",
          tests: {
            runs: [
              {
                machineWaitMs: "unknown",
                commands: [{ waitedMs: 240_000, machineWaitMs: "unknown" }],
              },
            ],
          },
        },
      ]);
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

  test("a Multi Review that runs a step again ends when that ends", async () => {
    await withProject(async (storage) => {
      const store = (overrides = {}) =>
        storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review(overrides));
      const first = await store();
      await Bun.sleep(5);
      await store({ phase: "consolidating" });
      const again = new Date().toISOString();
      await Bun.sleep(5);
      const rerun = {
        stepRuntimes: {
          ...review().stepRuntimes,
          consolidate: { startedAt: again, completedAt: new Date().toISOString() },
        },
      };
      const second = await store(rerun);
      expect(second.updatedAt > first.updatedAt).toBe(true);
      const ended = await list(storage);
      expect(ended).toMatchObject([
        {
          outcome: "completed",
          endedAt: second.updatedAt,
          elapsedMs: Date.parse(second.updatedAt) - Date.parse(minute(0)),
        },
      ]);
      // A save that ran nothing keeps that end.
      await Bun.sleep(5);
      await store({ ...rerun, autoPr: true });
      expect(await list(storage)).toEqual(ended);
    });
  });

  describe("a Multi Review with a Test step", () => {
    const waiting = { outcome: undefined, startedAt: undefined, completedAt: undefined };
    const store = (storage: StorageService, testing = {}, overrides = {}) =>
      storage.saveMultiReviewWorkflow(
        "review-1",
        "environment-1",
        1,
        // As stored: JSON has no undefined fields.
        JSON.parse(JSON.stringify(testedReview(testing, overrides))),
      );

    test("is recorded when that step ends, not when its report is ready", async () => {
      await withProject(async (storage) => {
        const stored = () => readStoredValue(storage.getDataDir(), "work-history.json");
        for (const [testing, overrides] of [
          [waiting, { phase: "ready", validationRun: undefined }],
          [waiting, { phase: "interactive", validationRun: undefined }],
          [
            { ...waiting, startedAt: minute(30), active: true },
            { phase: "preparing", validationRun: testRun("run-2", 31, undefined, []) },
          ],
        ] as const) {
          await store(storage, testing, overrides);
          await storage.workHistory.sweepWorkHistory();
          setNow(storage, Date.now() + 2 * 60 * 60 * 1_000);
          expect(stored() ?? {}).toEqual({});
        }
        await store(storage);
        const first = await list(storage);
        expect(first).toMatchObject([
          { outcome: "completed", reachedStep: "tests", endedAt: minute(41), waitedMs: 120_000 },
        ]);
        // The pull request's launch is a later save of a review that is over.
        await store(storage, {}, { autoPr: true });
        expect(await list(storage)).toEqual(first);
      });
    });

    test("that runs its tests again leaves the list and ends with the new run", async () => {
      await withProject(async (storage) => {
        await store(storage, { outcome: "blocked" });
        expect(await list(storage)).toMatchObject([{ outcome: "failed", endedAt: minute(41) }]);
        await store(
          storage,
          { ...waiting, startedAt: minute(60), active: true },
          { phase: "preparing" },
        );
        expect(await list(storage)).toEqual([]);
        await store(
          storage,
          { startedAt: minute(60), completedAt: minute(70) },
          { validationRun: testRun("run-3", 61, 69, [{ command: "mise run test" }]) },
        );
        expect(await list(storage)).toMatchObject([
          { outcome: "completed", endedAt: minute(70), tests: { runs: [{ id: "run-3" }] } },
        ]);
      });
    });

    test("keeps its outcome when it is abandoned after the step", async () => {
      await withProject(async (storage) => {
        await store(storage, { outcome: "blocked" });
        const before = await list(storage);
        await store(storage, { outcome: "blocked" }, { phase: "cancelled" });
        await storage.deleteMultiReviewWorkflow("review-1");
        expect(await list(storage)).toEqual(before);
      });
    });

    test("lists every Address Findings turn, up to a fixed number", async () => {
      await withProject(async (storage) => {
        const turnsOf = async () =>
          (await list(storage))[0]!.steps
            .filter((entry) => entry.step === "address-findings")
            .map(({ startedAt, endedAt }) => [startedAt, endedAt]);
        /** One repair turn, saved as it starts and as it ends. */
        const repair = async (start: number) => {
          const startedAt = minute(start);
          const running = { ...waiting, startedAt: minute(start - 1), active: true };
          for (const [testing, runtime] of [
            [running, { startedAt }],
            [{}, { startedAt, completedAt: minute(start + 1) }],
          ] as const) {
            await store(storage, testing, {
              stepRuntimes: { ...review().stepRuntimes, "address-findings": runtime },
            });
          }
          return [startedAt, minute(start + 1)];
        };
        const first = await repair(25);
        expect(await turnsOf()).toEqual([first]);
        const second = await repair(45);
        expect(await turnsOf()).toEqual([first, second]);

        // A lease change writes the record without a save of the review.
        await storage.claimMultiReviewController("review-1", "owner-1", 2_000);
        let last = second;
        for (let turn = 0; turn < MAX_KEPT_ADDRESS_FINDINGS_TURNS + 5; turn += 1) {
          last = await repair(50 + turn * 3);
        }
        const stored = (await storage.getMultiReviewWorkflow("review-1"))!;
        expect(stored.addressFindingsTurns).toHaveLength(MAX_KEPT_ADDRESS_FINDINGS_TURNS);
        const listed = await turnsOf();
        expect(listed).toHaveLength(MAX_KEPT_ADDRESS_FINDINGS_TURNS + 1);
        expect(listed.at(-1)).toEqual(last);
        // The snapshot an older version checks has gained no field.
        expect(JSON.stringify(stored.snapshot)).not.toContain("addressFindingsTurns");
      });
    });

    test("keeps each repair's round when its test history drops the run before it", async () => {
      await withProject(async (storage) => {
        const roundsOf = async () =>
          (await list(storage))[0]!.steps
            .filter((entry) => entry.step === "address-findings")
            .map((entry) => entry.round);
        const commands = [{ command: "mise run test", status: "failed" }];
        let history: NonNullable<ReturnType<typeof summarizeValidationRun>>[] = [];
        let validationRun: ReturnType<typeof testRun> | undefined;
        let fix: { startedAt: string; completedAt?: string } | undefined;
        const save = (testing: object) =>
          store(
            storage,
            { ...testing, history },
            {
              validationRun,
              stepRuntimes: { ...review().stepRuntimes, "address-findings": fix },
            },
          );
        /** One run of the step, kept in its history as `keepRun` (review/test-step.ts) does. */
        const runTests = async (start: number, iteration: number) => {
          validationRun = testRun(`run-${start}`, start, start + 2, commands);
          history = [...history, summarizeValidationRun(validationRun, iteration, false)!].slice(
            -MAX_PIPELINE_VALIDATION_HISTORY,
          );
          await save({ startedAt: minute(start - 1), completedAt: minute(start + 3) });
        };

        const repairs = MAX_KEPT_ADDRESS_FINDINGS_TURNS + 1;
        for (let turn = 0; turn < repairs; turn += 1) {
          const start = 30 + turn * 10;
          fix = { startedAt: minute(start) };
          await save(waiting);
          fix = { ...fix, completedAt: minute(start + 2) };
          await save(waiting);
          await runTests(start + 4, turn);
        }
        const rounds = Array.from({ length: repairs }, (_, turn) => turn + 1);
        expect(await roundsOf()).toEqual(rounds);

        // Tests that only repeat stay in the last round, and push out every earlier run.
        for (let retry = 0; retry <= MAX_PIPELINE_VALIDATION_HISTORY; retry += 1) {
          await runTests(300 + retry * 10, repairs - 1);
        }
        expect(history.every((run) => run.iteration === repairs - 1)).toBe(true);
        expect(await roundsOf()).toEqual(rounds);
      });
    });

    test("deleted before the step ended is stopped", async () => {
      await withProject(async (storage) => {
        await store(storage, waiting, { phase: "ready", validationRun: undefined });
        await storage.deleteMultiReviewWorkflow("review-1");
        expect(await list(storage)).toMatchObject([{ outcome: "stopped" }]);
      });
    });

    test("recorded by the sweep ends when its step ended", async () => {
      await withProject(async (storage) => {
        await store(storage);
        seedStore(storage.getDataDir(), "work-history.json", {});
        await storage.workHistory.sweepWorkHistory();
        expect(await list(storage)).toMatchObject([{ outcome: "completed", endedAt: minute(41) }]);
      });
    });
  });

  test.each([
    ["failed", "failed"],
    ["ready", "completed"],
  ] as const)("abandoning a %s Multi Review leaves it %s", async (phase, outcome) => {
    await withProject(async (storage) => {
      const store = (overrides = {}) =>
        storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review(overrides));
      const ended = await store({ phase });
      const before = await list(storage);
      expect(before).toMatchObject([{ outcome, endedAt: ended.updatedAt }]);
      await Bun.sleep(5);
      await store({ phase: "cancelling" });
      await store({ phase: "cancelled" });
      expect(await list(storage)).toEqual(before);
      await storage.deleteMultiReviewWorkflow("review-1");
      expect(await list(storage)).toEqual(before);
    });
  });

  test("a Multi Review cancelled after a retry or in Address Findings is cancelled", async () => {
    await withProject(async (storage) => {
      for (const [id, step] of [
        ["retried", "consolidate"],
        ["addressing", "address-findings"],
      ] as const) {
        const store = (overrides = {}) =>
          storage.saveMultiReviewWorkflow(id, "environment-1", 1, review({ id, ...overrides }));
        await store({ phase: step === "consolidate" ? "failed" : "ready" });
        await Bun.sleep(5);
        const startedAt = new Date().toISOString();
        const cancelled = await store({
          phase: "cancelled",
          stepRuntimes: { ...review().stepRuntimes, [step]: { startedAt } },
        });
        expect((await list(storage)).find((record) => record.id === id)).toMatchObject({
          outcome: "cancelled",
          endedAt: cancelled.updatedAt,
        });
      }
    });
  });

  test("a deleted Multi Review that was still running is recorded as stopped", async () => {
    await withProject(async (storage) => {
      await storage.saveMultiReviewWorkflow(
        "review-1",
        "environment-1",
        1,
        review({ phase: "reviewing" }),
      );
      await storage.deleteMultiReviewWorkflow("review-1");
      expect(await storage.getMultiReviewWorkflow("review-1")).toBeNull();
      expect(await list(storage)).toMatchObject([{ id: "review-1", outcome: "stopped" }]);
    });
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

  test("the sweep leaves expired work out while its own record is still stored", async () => {
    await withProject(async (storage) => {
      const old = Date.now() - 91 * DAY;
      const at = (minutes: number) => new Date(old + minutes * 60_000).toISOString();
      const stored = () => readStoredValue(storage.getDataDir(), "work-history.json");
      // Both ended long ago and were edited just now.
      await save(storage, finished());
      const pipelines = readStoredValue(storage.getDataDir(), "build-pipelines.json") as Record<
        string,
        object
      >;
      seedStore(storage.getDataDir(), "build-pipelines.json", {
        "pipeline-1": { ...pipelines["pipeline-1"], activityEndedAt: at(30) },
      });
      const [record] = await list(storage);
      seedStore(storage.getDataDir(), "work-history.json", {
        "build:pipeline-1": { ...record!, endedAt: at(30) },
      });
      const over = {
        validationRun: undefined,
        reviewers: [],
        stepRuntimes: { consolidate: { startedAt: at(20), completedAt: at(24) } },
      };
      await storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review(over));
      expect(Object.keys(stored() as object)).toEqual(["build:pipeline-1"]);

      const write = spyOn(
        storageInternals(storage).repos.workHistory as never as { write(): Promise<void> },
        "write",
      );
      try {
        for (const hours of [0, 2]) {
          setNow(storage, Date.now() + hours * 60 * 60 * 1_000);
          await storage.workHistory.sweepWorkHistory();
          expect(stored()).toEqual({});
        }
        expect(write).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
      }
      expect(await storage.getBuildPipeline("pipeline-1")).not.toBeNull();
      expect(await storage.getMultiReviewWorkflow("review-1")).not.toBeNull();
    });
  });

  test("the sweep holds the row limit over records and missing ones together", async () => {
    await withProject(async (storage) => {
      storageInternals(storage).repos.workHistory.maxRows = 2;
      for (let index = 0; index < 4; index += 1) {
        await save(storage, finished({ id: `pipeline-${index}` }));
        await Bun.sleep(3);
      }
      // Two have a record, the oldest and the newest; two do not.
      const rows = readStoredValue(storage.getDataDir(), "work-history.json") as Record<
        string,
        unknown
      >;
      seedStore(storage.getDataDir(), "work-history.json", {
        "build:pipeline-0": rows["build:pipeline-0"],
        "build:pipeline-3": rows["build:pipeline-3"],
      });
      for (const hours of [0, 2]) {
        setNow(storage, Date.now() + hours * 60 * 60 * 1_000);
        await storage.workHistory.sweepWorkHistory();
        expect(
          Object.keys(
            readStoredValue(storage.getDataDir(), "work-history.json") as object,
          ).toSorted(),
        ).toEqual(["build:pipeline-2", "build:pipeline-3"]);
      }
    });
  });

  test("the sweep leaves a row alone that was written again while it looked", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      const { repos } = storageInternals(storage);
      const [record] = await list(storage);
      const expired = { ...record!, endedAt: new Date(Date.now() - 91 * DAY).toISOString() };
      seedStore(storage.getDataDir(), "work-history.json", { "build:pipeline-1": expired });
      const states = spyOn(repos.buildPipelines, "listBuildPipelineStates");
      states.mockImplementation(async () => {
        // Between the sweep's read of the rows and its deletes.
        await save(storage, finished());
        return [];
      });
      try {
        await storage.workHistory.sweepWorkHistory();
      } finally {
        states.mockRestore();
      }
      expect(await list(storage)).toMatchObject([{ id: "pipeline-1", outcome: "completed" }]);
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

  test("shows a pull request opened after the work ended", async () => {
    await withProject(async (storage) => {
      await storage.saveMultiReviewWorkflow("review-1", "environment-1", 1, review());
      expect(await list(storage)).toMatchObject([{ pullRequest: "none" }]);
      await storage.updateEnvironment("environment-1", { prUrl: PR, prState: "open" });
      expect(await list(storage)).toMatchObject([{ pullRequest: { url: PR, state: "open" } }]);
    });
  });

  test("work that ends while its project is removed leaves no record", async () => {
    await withProject(async (storage) => {
      await save(storage, finished());
      const record = (await storage.getBuildPipeline("pipeline-1"))!;
      const { repos } = storageInternals(storage);
      const stored = () => readStoredValue(storage.getDataDir(), "work-history.json");
      // The last cleanup that is awaited before the project's own row goes.
      const cleanup = spyOn(repos.homeStatusRounds, "deleteHomeStatusRepliesForProject");
      let during: unknown;
      cleanup.mockImplementation(async () => {
        await repos.workHistory.noteBuildSaved({ ...record, id: "pipeline-2" });
        during = stored();
      });
      try {
        await storage.removeProject("project-1");
      } finally {
        cleanup.mockRestore();
      }
      expect(during).toHaveProperty(["build:pipeline-2"]);
      expect(stored()).toEqual({});
      await repos.workHistory.noteBuildSaved(record);
      expect(stored()).toEqual({});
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
