import { describe, expect, test } from "bun:test";
import { KEPT_ENTRY_NOTE_PREFIX } from "@orkestrator/protocol/fix-report-entries";
import { IMPLEMENTATION_HANDOVER_JSON_SCHEMA } from "@orkestrator/protocol/implementation-handover";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import {
  MULTI_REVIEW_MAX_TEST_REPAIRS,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { needsChangeTestPass, type SubmittedTestList } from "@orkestrator/protocol/change-tests";
import { testGapCount, TESTS_NEED_A_LOOK } from "@orkestrator/protocol/test-gaps";
import { workflowSummary } from "../build-pipeline/control-workflow-summary.js";
import {
  commit,
  FakeRepository,
  NO_DOCKER,
  suiteCommand,
  testList,
} from "../build-pipeline/test-step-test-support.js";
import { multiReviewStatus } from "../coordinator/index.js";
import { resetTestStep } from "./test-step.js";
import {
  ENGINES,
  settled,
  withTestedReview,
  type TestedReview,
  type TestedReviewOptions,
} from "./test-step-test-support.js";

const item = (value: MultiReviewWorkflow, target: string) =>
  value.testing!.tests!.items.find((entry) => entry.target === target);
/** How often the runner started this test file or command. */
const runs = (repo: FakeRepository, target: string) =>
  repo.ran.filter(({ command }) => command.split(" ").includes(target) || command === target)
    .length;
/** Changes the stored review, as a record an older version wrote would differ. */
async function mutateReview(
  { storage, id }: TestedReview,
  mutation: (workflow: MultiReviewWorkflow) => void,
): Promise<void> {
  const record = (await storage.getMultiReviewWorkflow(id))!;
  const snapshot = record.snapshot as MultiReviewWorkflow;
  mutation(snapshot);
  await storage.saveMultiReviewWorkflow(
    id,
    snapshot.environmentId,
    record.version,
    snapshot,
    record.revision,
  );
}
const testing = (value: MultiReviewWorkflow) =>
  value.testing?.active === true && value.validationRun?.status === "running";

function repository(files = ["src/app.test.ts"], fixed: string[] = files): FakeRepository {
  const repo = new FakeRepository();
  repo.handovers = [{ list: testList(files) }, { list: testList(fixed), commit: commit("b") }];
  return repo;
}

describe.each(ENGINES)("a Multi Review that tests after its fixes (%s engine)", (engine) => {
  const review = (
    repo: FakeRepository,
    options: Omit<TestedReviewOptions, "engine">,
    run: Parameters<typeof withTestedReview>[1],
  ) => withTestedReview(repo, run, { ...options, engine });
  const AUTO = { autoAddressFindings: true, autoPr: true };

  test("opens no pull request while the machine has no room, and goes on by itself", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "no-room");
    await review(repo, AUTO, async (r) => {
      const full = await r.until((value) => value.testing?.tests?.capacityStop !== undefined);
      expect(full.testing!.tests!.capacityStop!.reason).toContain("the change is not tested");
      const asked = repo.ran.length;
      for (let count = 0; count < 5; count += 1) await r.pass();
      expect(repo.ran).toHaveLength(asked);
      expect((await r.read()).testing).toMatchObject({ active: true });
      expect(r.prs).toEqual([]);

      repo.outcomes.clear();
      await mutateReview(r, (workflow) => {
        workflow.testing!.tests!.capacityStop!.retryAt = new Date(0).toISOString();
      });
      const done = await r.settle();
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("repairs a failure while another test still waits, and passes only with both", async () => {
    const repo = repository();
    repo.waitedMs = 60 * 60_000;
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.outcomes.set("bun run lint", "no-room");
    await review(repo, AUTO, async (r) => {
      const repairing = await r.until((value) => value.testing?.tests?.repair !== undefined);
      expect(repairing.testing!.tests!.repair!.targets).toEqual(["src/app.test.ts"]);
      expect(item(repairing, "bun run lint")).toMatchObject({
        status: "pending",
        capacityWaitMs: repo.waitedMs,
      });
      expect(runs(repo, "bun run lint")).toBe(1);

      repo.outcomes.delete("src/app.test.ts");
      const repaired = await r.until(
        (value) => item(value, "src/app.test.ts")?.status === "passed",
      );
      // The repair does not start its wait afresh: the limit is for all of it.
      expect(item(repaired, "bun run lint")!.capacityWaitMs).toBe(2 * repo.waitedMs);
      for (let count = 0; count < 5; count += 1) await r.pass();
      expect(r.prs).toEqual([]);
      repo.outcomes.clear();
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(item(done, "bun run lint")).toMatchObject({ status: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("opens no pull request when the worker never starts, and records no gap", async () => {
    const repo = repository();
    repo.neverStarts = {
      limitation: "The validation worker did not start, so this command never ran",
      error: "Validation worker could not start; no command ran",
    };
    await review(repo, AUTO, async (r) => {
      let ended = await r.read();
      const stop = () => ended.testing?.tests?.capacityStop;
      for (let count = 0; count < 60 && !stop(); count += 1) {
        await r.pass();
        ended = await r.read();
        if (!ended.testing?.tests?.startAfter) continue;
        await mutateReview(r, (workflow) => {
          delete workflow.testing!.tests!.startAfter;
        });
      }
      expect(stop()).toMatchObject({ cause: "not-started" });
      expect(ended.testing).toMatchObject({ active: true });
      expect(testGapCount(ended.testing!.tests)).toBe(0);
      expect(r.prs).toEqual([]);

      repo.neverStarts = undefined;
      await mutateReview(r, (workflow) => {
        workflow.testing!.tests!.capacityStop!.retryAt = new Date(0).toISOString();
      });
      const done = await r.settle();
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("keeps waiting for a lost run whose cancel fails, instead of failing the review", async () => {
    const repo = repository();
    repo.unsettledCancels = ["throws"];
    await review(repo, AUTO, async (r) => {
      await r.until(testing);
      repo.workerLost = true;
      await r.until((value) => value.testing!.tests!.runs[0]!.lost !== undefined);
      for (let count = 0; count < 3; count += 1) await r.pass();
      const still = await r.read();
      expect(testing(still)).toBe(true);
      expect(still.testing!.tests!.runs).toHaveLength(1);
      expect(r.prs).toEqual([]);
      await mutateReview(r, (workflow) => {
        workflow.testing!.tests!.runs[0]!.lost!.retryAt = new Date(0).toISOString();
      });
      const done = await r.settle();
      expect(done.testing!.tests!.runs).toHaveLength(2);
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
    });
  });

  test("reviews without a test run, fixes, then tests the whole change's list once", async () => {
    const repo = repository(["src/app.test.ts"], ["src/fix.test.ts"]);
    repo.direct = [{ file: "src/uses-app.test.ts", via: "src/app.ts", reason: "imports" }];
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      const consolidated = await r.until((value) => value.consolidatedReport !== undefined);
      expect(repo.ran).toEqual([]);
      expect(consolidated.validationRun).toBeUndefined();
      expect(consolidated.testing).toMatchObject({ order: "after-fixes" });
      const done = await r.settle();
      // Address Findings, the Test step, then back to the finished session.
      expect(r.phases.slice(-3)).toEqual(["interactive", "preparing", "interactive"]);
      // The original change, the fix and what Orkestrator found, at the fixed commit.
      expect(repo.ran).toEqual([
        { command: "bun run lint", head: commit("b") },
        {
          command: "bun test src/app.test.ts src/fix.test.ts src/uses-app.test.ts",
          head: commit("b"),
        },
      ]);
      expect(item(done, "src/app.test.ts")).toMatchObject({ addedBy: "prepare", status: "passed" });
      expect(item(done, "src/fix.test.ts")).toMatchObject({ addedBy: "fix", status: "passed" });
      expect(item(done, "src/uses-app.test.ts")).toMatchObject({
        addedBy: "orkestrator",
        status: "passed",
      });
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(done.testing!.resultPackage).toBeDefined();
      expect(r.fixes).toHaveLength(1);
      expect(r.prs).toHaveLength(1);
      expect(done.autoPrLaunch).toMatchObject({ state: "launched" });
    });
  });

  test("a clean review tests preparation's list before its automatic pull request", async () => {
    const repo = repository();
    await review(repo, AUTO, async (r) => {
      await r.until(testing);
      expect(r.prs).toEqual([]);
      const done = await r.settle();
      expect(r.fixes).toEqual([]);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      expect(done.phase).toBe("ready");
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toHaveLength(1);
      expect(String(r.prs[0]!.prompt)).toContain("src/app.test.ts");
    });
  });

  test("runs again only the failed test and what the repair affects", async () => {
    const repo = repository(["src/app.test.ts", "src/other.test.ts", "src/shared.test.ts"]);
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("c") });
    repo.affected = [{ from: commit("b"), file: "src/shared.test.ts", via: "src/app.ts" }];
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      await r.until((value) => value.testing?.repairs === 1);
      expect(r.prs).toEqual([]);
      await r.until(() => r.fixes.length === 2);
      expect(r.fixes[1]).toContain("src/app.test.ts [related]");
      repo.outcomes.clear();
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed", repairs: 1 });
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(runs(repo, "src/shared.test.ts")).toBe(2);
      expect(runs(repo, "src/other.test.ts")).toBe(1);
      expect(repo.ran.at(-1)!.head).toBe(commit("c"));
      expect(r.prs).toHaveLength(1);
    });
  });

  test("repairs a clean review whose own tests fail", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    await review(repo, AUTO, async (r) => {
      await r.until(() => r.fixes.length === 1);
      expect(r.fixes[0]).toContain("did not all pass");
      repo.outcomes.clear();
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a failure the change caused opens no pull request and says why", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    await review(repo, { autoPr: true }, async (r) => {
      const done = await r.settle();
      expect(r.prs).toEqual([]);
      expect(r.fixes).toEqual([]);
      expect(done.testing).toMatchObject({ outcome: "blocked" });
      expect(done.testing!.problem).toContain("failed or gave no result");
      expect(done.testing!.problem).toContain("src/app.test.ts");
      expect(done.autoPrLaunch).toMatchObject({ state: "skipped" });
      expect(done.autoPrLaunch!.message).toContain("src/app.test.ts");
    });
  });

  /** The review's kept record, as a coordinator reads it. */
  const keptRecord = async (r: TestedReview) => {
    const { projectId } = await r.read();
    return (await r.storage.workHistory.listRecentWork(projectId)).work;
  };
  /** Records belong to a project, and the bespoke fixture has none. */
  const withProject = async (r: TestedReview) => {
    const { projectId } = await r.read();
    if ((await r.storage.loadProjects()).some((project) => project.id === projectId)) return;
    await r.storage.addProject({
      id: projectId,
      name: "Kept records",
      gitUrl: "https://github.com/acme/app.git",
      localPath: null,
      addedAt: new Date(0).toISOString(),
      order: 0,
    });
  };

  test("the kept record is written when the tests end, with every run of them", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    await review(repo, { autoPr: true, findings: true }, async (r) => {
      await withProject(r);
      await r.settle();
      // The report is ready, and its findings and tests are still ahead.
      expect(await keptRecord(r)).toEqual([]);
      await r.service.address(r.id);
      await r.until(testing);
      expect(await keptRecord(r)).toEqual([]);
      const blocked = await r.settle();
      const [failed, ...others] = await keptRecord(r);
      expect(others).toEqual([]);
      expect(failed).toMatchObject({
        outcome: "failed",
        failureKind: "tests-failed",
        reachedStep: "tests",
        testOrder: "after-fixes",
        endedAt: blocked.testing!.completedAt,
        rounds: 1,
        tests: { runs: [{ id: blocked.validationRun!.id, round: 1, result: "failed" }] },
      });

      // The user asks for another fix: the record shows both rounds.
      repo.outcomes.clear();
      repo.handovers = [{ list: testList(["src/app.test.ts"]), commit: commit("c") }];
      // Rounds are told apart by start times, which have milliseconds.
      await Bun.sleep(3);
      await r.service.address(r.id);
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(await keptRecord(r)).toMatchObject([
        {
          outcome: "completed",
          endedAt: done.testing!.completedAt,
          rounds: 2,
          tests: {
            runs: [
              { id: blocked.validationRun!.id, round: 1, result: "failed" },
              { id: done.validationRun!.id, round: 2, result: "passed" },
            ],
            selected: { files: 1, passed: expect.any(Number), failed: 0, noResult: 0 },
          },
        },
      ]);
    });
  });

  test("the kept record of a review whose tests were stopped has both runs once they end", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await review(repo, { autoPr: true }, async (r) => {
      await withProject(r);
      const running = await r.until(testing);
      await r.service.stopValidation(r.id);
      await r.settle();
      expect(await keptRecord(r)).toMatchObject([
        {
          outcome: "failed",
          failureKind: "tests-stopped",
          tests: { runs: [{ result: "cancelled" }] },
        },
      ]);
      repo.holdRuns = false;
      await r.service.runTests(r.id, false);
      const done = await r.settle();
      // Running what was left is the same round.
      expect(await keptRecord(r)).toMatchObject([
        {
          outcome: "completed",
          rounds: 1,
          tests: {
            runs: [
              { id: running.validationRun!.id, result: "cancelled" },
              { id: done.validationRun!.id, result: "passed" },
            ],
          },
        },
      ]);
    });
  });

  test("a failure the target branch already has does not hold the pull request", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed-on-target");
    await review(repo, { autoPr: true }, async (r) => {
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(item(done, "src/app.test.ts")).toMatchObject({ alreadyBroken: true });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("with automatic fixes off, findings wait and nothing is tested until the user acts", async () => {
    const repo = repository();
    await review(repo, { autoPr: true, findings: true }, async (r) => {
      const ready = await r.settle();
      expect(ready.phase).toBe("ready");
      for (let count = 0; count < 5; count += 1) await r.pass();
      expect(repo.ran).toEqual([]);
      expect(r.prs).toEqual([]);

      await r.service.address(r.id);
      const done = await r.settle();
      expect(done.phase).toBe("interactive");
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      expect(repo.ran.at(-1)!.head).toBe(commit("b"));
      expect(r.prs).toHaveLength(1);
    });
  });

  test("the user can accept the findings and start the tests", async () => {
    const repo = repository();
    await review(repo, { autoPr: true, findings: true }, async (r) => {
      await r.settle();
      await r.service.runTests(r.id, false);
      const done = await r.settle();
      expect(r.fixes).toEqual([]);
      expect(done.phase).toBe("ready");
      expect(done.testing).toMatchObject({ outcome: "passed", accepted: true });
      expect(repo.ran.at(-1)!.head).toBe(commit("1"));
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a custom Address Findings also ends in the Test step, without an automatic pull request", async () => {
    const repo = repository();
    await review(repo, { autoPr: true, findings: true }, async (r) => {
      await r.settle();
      await r.service.customAddressFindings({
        workflowId: r.id,
        instruction: "Only fix the first finding.",
        addressFindingsModel: { agent: "claude", model: "opus" },
      });
      const done = await r.settle();
      expect(r.fixes[0]).toContain("Only fix the first finding.");
      expect(r.fixes[0]).toContain("orkestrator-test-list");
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toEqual([]);
      expect(done.autoPrLaunch).toMatchObject({ state: "skipped" });
    });
  });

  test("an Address Findings turn without a list uses the tests Orkestrator found", async () => {
    const repo = repository();
    repo.handovers[1] = { list: null, commit: commit("b") };
    repo.direct = [{ file: "src/uses-app.test.ts", via: "src/app.ts", reason: "imports" }];
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      const done = await r.settle();
      expect(runs(repo, "src/uses-app.test.ts")).toBe(1);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      expect(done.testing!.tests!.notCovered[0]).toContain("ended without a test list");
      expect(r.prs).toHaveLength(1);
    });
  });

  test("an Address Findings turn that was stopped tests nothing", async () => {
    const repo = repository();
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      r.turn.outcome = "interrupted";
      const done = await r.until((value) => r.fixes.length === 1 && settled(value));
      for (let count = 0; count < 5; count += 1) await r.pass();
      expect(repo.ran).toEqual([]);
      expect(r.prs).toEqual([]);
      expect(done.autoPrLaunch).toMatchObject({ state: "skipped" });
    });
  });

  test("the user can stop the tests and run what is left", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await review(repo, { autoPr: true }, async (r) => {
      await r.until(testing);
      await r.service.stopValidation(r.id);
      const stopped = await r.settle();
      expect(stopped.testing).toMatchObject({ outcome: "blocked" });
      expect(stopped.testing!.problem).toContain("stopped");
      // Nothing runs any more, so a coordinator must not wait for it.
      expect(workflowSummary({ ...stopped }).tests).toMatchObject({ state: "unfinished" });
      expect(r.prs).toEqual([]);

      repo.holdRuns = false;
      await r.service.runTests(r.id, false);
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a commit after the tests passed is tested before the pull request", async () => {
    const repo = repository();
    await review(repo, { autoPr: true }, async (r) => {
      await r.until((value) => value.testing?.outcome === "passed");
      repo.head = commit("d");
      repo.affected = [{ from: commit("1"), file: "src/app.test.ts", via: "src/app.ts" }];
      const done = await r.settle();
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(done.testing!.tests!.headRef).toBe(commit("d"));
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a commit made while the pull request is being launched is tested first", async () => {
    const repo = repository();
    const answer = repo.intercept;
    const serviceOptions = { addressFindingsDispatchRetryMs: 0 };
    await review(repo, { autoPr: true, serviceOptions }, async (r) => {
      await r.until((value) => value.testing?.outcome === "passed");
      repo.affected = [{ from: commit("1"), file: "src/app.test.ts", via: "src/app.ts" }];
      // The launch reads the tested commit first; the branch moves right after.
      repo.intercept = (command, args) => {
        const value = answer(command, args);
        if (command === "get_environment_uncommitted_paths") repo.head = commit("d");
        return value;
      };
      const done = await r.settle();
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(done.testing).toMatchObject({ outcome: "passed", tests: { headRef: commit("d") } });
      expect(r.prs).toHaveLength(1);
      expect(String(r.prs[0]!.prompt)).toContain(`git push origin ${commit("d")}:refs/heads/`);
    });
  });

  test("pausing in the Test step and resuming runs only what has no result", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await review(repo, { autoPr: true }, async (r) => {
      await r.until(testing);
      await r.service.pauseStep(r.id, "prepare");
      const paused = await r.until((value) => value.phase === "paused");
      expect(paused.testing).toMatchObject({ active: true });
      expect(r.prs).toEqual([]);
      repo.holdRuns = false;
      await r.service.resumeStep(r.id, "prepare");
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  test("stops for the user when repairs do not help", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    for (const digit of ["c", "d", "e", "f"]) {
      repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit(digit) });
    }
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      const done = await r.settle();
      // The review's own fixes, then the repairs the step may ask for.
      expect(r.fixes).toHaveLength(1 + MULTI_REVIEW_MAX_TEST_REPAIRS);
      expect(done.testing).toMatchObject({ outcome: "blocked" });
      expect(done.testing!.problem).toContain("repair turns");
      expect(r.prs).toEqual([]);
      expect(done.autoPrLaunch).toMatchObject({ state: "skipped" });
    });
  });

  test("stops when a repair commits nothing", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]) });
    await review(repo, { ...AUTO, findings: true }, async (r) => {
      const done = await r.settle();
      expect(r.fixes).toHaveLength(2);
      expect(done.testing!.problem).toContain("committed nothing");
      expect(r.prs).toEqual([]);
    });
  });

  test("an empty list is what Address Findings is asked to correct, once", async () => {
    const repo = repository([], ["src/app.test.ts"]);
    await review(repo, AUTO, async (r) => {
      const done = await r.settle();
      expect(r.fixes).toHaveLength(1);
      expect(r.fixes[0]).toContain("The test list is empty");
      expect(r.fixes[0]).not.toContain("did not all pass");
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(done.testing!.tests!.listProblem).toBeUndefined();
      expect(done.testing!.tests!.listGap).toBeUndefined();
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a list that is still empty after a correction does not hold the pull request", async () => {
    const repo = repository([]);
    await review(repo, AUTO, async (r) => {
      const done = await r.settle();
      expect(r.fixes).toHaveLength(1);
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(done.testing!.tests!.listGap).toContain("No step named a test");
      expect(String(r.prs[0]!.prompt)).toContain("- No step named a test for this change to code.");
    });
  });

  test("with automatic fixes off nobody is asked for a list, and the review goes on", async () => {
    const repo = repository([]);
    await review(repo, { autoPr: true }, async (r) => {
      const done = await r.settle();
      expect(r.fixes).toEqual([]);
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(testGapCount(done.testing!.tests)).toBe(1);
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a review from before the rules is still held by a list that cannot run", async () => {
    const repo = repository([], ["src/app.test.ts"]);
    await review(repo, { findings: true }, async (r) => {
      await r.settle();
      await mutateReview(r, (value) => {
        delete value.testing!.tests!.rules;
      });
      await r.service.runTests(r.id, false);
      expect((await r.settle()).testing).toMatchObject({ outcome: "blocked", accepted: true });
      await r.service.address(r.id);
      const done = await r.settle();
      expect(r.fixes[0]).toContain("Broken");
      expect(r.fixes[0]).toContain("The test list is empty");
      expect(done.testing).toMatchObject({ outcome: "passed" });
    });
  });

  test("a repair continues the custom Address Findings' own agent and session", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("c") });
    const sent: Array<{ agent: string; model?: string; session: string; prompt: string }> = [];
    // As in the native-agent store, a session belongs to its agent and logical key.
    const session = (agent: string, key: string) => `${agent}:${key}`;
    const nativeAgents = {
      adoptSession: async () => undefined as never,
      ensureSession: async (input: { agent: string; logicalSessionKey: string }) =>
        ({ providerSessionId: session(input.agent, input.logicalSessionKey) }) as never,
      dispatchIntent: async (input: {
        agent: string;
        model?: string;
        logicalSessionKey: string;
        prompt: string;
        requestId?: string;
      }) => {
        sent.push({
          agent: input.agent,
          ...(input.model ? { model: input.model } : {}),
          session: session(input.agent, input.logicalSessionKey),
          prompt: input.prompt,
        });
        return { outcome: "accepted" as const, requestId: input.requestId! };
      },
    } as unknown as NonNullable<TestedReviewOptions["nativeAgents"]>;
    await review(repo, { findings: true, nativeAgents }, async (r) => {
      const ready = await r.settle();
      expect(ready.addressFindingsModel.agent).toBe("claude");
      await r.service.customAddressFindings({
        workflowId: r.id,
        instruction: "Only fix the first finding.",
        addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      });
      expect((await r.settle()).testing).toMatchObject({ outcome: "blocked" });
      repo.outcomes.clear();
      await r.service.address(r.id);
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        agent: "codex",
        model: "gpt-5.6",
        session: sent[0]!.session,
      });
      expect(sent[1]!.prompt).toContain("did not all pass");
      expect(done.addressFindingsSession).toMatchObject({ agent: "codex" });
    });
  });

  test.each(["retry", "restart", "skip"] as const)(
    "%s goes on from an Address Findings that could not start",
    async (action) => {
      const repo = repository();
      const serviceOptions = { maxAddressFindingsDispatchAttempts: 1 };
      await review(repo, { ...AUTO, findings: true, serviceOptions }, async (r) => {
        r.turn.refused = true;
        const failed = await r.settle();
        expect(failed.phase).toBe("failed");
        expect(failed.error).toContain("could not start");
        expect(repo.ran).toEqual([]);
        r.turn.refused = false;

        if (action === "skip") {
          const ready = await r.service.skipStep(r.id, "address-findings");
          expect(ready).toMatchObject({ phase: "ready" });
          expect(ready.error).toBeUndefined();
          await r.service.runTests(r.id, false);
        } else if (action === "retry") await r.service.retry(r.id);
        else await r.service.restartStep(r.id, "address-findings");
        const done = await r.settle();
        // The report was kept, and only this step ran again.
        expect(done.consolidatedReport).toEqual(failed.consolidatedReport);
        expect(r.fixes).toHaveLength(action === "skip" ? 0 : 1);
        if (action !== "skip") expect(r.fixes[0]).toContain("Broken");
        expect(done.testing).toMatchObject({ outcome: "passed" });
        expect(r.prs).toHaveLength(1);
      });
    },
  );

  test("retrying a repair that could not start asks for that repair again", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    const serviceOptions = { maxAddressFindingsDispatchAttempts: 1 };
    await review(repo, { ...AUTO, serviceOptions }, async (r) => {
      r.turn.refused = true;
      expect((await r.settle()).phase).toBe("failed");
      r.turn.refused = false;
      repo.outcomes.clear();
      await r.service.retry(r.id);
      const done = await r.settle();
      expect(r.fixes).toHaveLength(1);
      expect(r.fixes[0]).toContain("did not all pass");
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.prs).toHaveLength(1);
    });
  });

  const KINDS = [
    "passed",
    "failed-on-target",
    "unclear",
    "no-tests",
    "missing-tool",
    "no-docker",
    "hangs",
    "skips-itself",
    "never-written",
    "runner-dies",
  ] as const;
  const FIXED_ONCE: readonly string[] = ["unclear", "no-tests", "hangs", "never-written"];

  test.each(KINDS.flatMap((kind) => [true, false].map((auto) => [kind, auto] as const)))(
    "%s never blocks the review or its pull request (automatic fixes: %p)",
    async (kind, autoAddressFindings) => {
      const target = kind === "no-tests" ? "npm test" : "src/app.test.ts";
      const repo = repository([]);
      const tests = [
        {
          kind: kind === "no-tests" ? ("command" as const) : ("file" as const),
          target,
          reason: "Covers it.",
        },
      ];
      // Each repair commits, so every round is a chance for the gap to be sent round again.
      repo.handovers = [undefined, "b", "c", "d", "e"].map((name) => ({
        list: testList([], { tests }),
        ...(name ? { commit: commit(name) } : {}),
      }));
      repo.affected = ["1", "b", "c", "d"].map((name) => ({
        from: commit(name),
        file: target,
        via: "src/app.ts",
      }));
      if (kind === "never-written") repo.missing = [target];
      else if (kind === "runner-dies") repo.runnerCrashes = 1_000;
      else repo.outcomes.set(target, kind);
      await review(repo, { autoPr: true, autoAddressFindings }, async (r) => {
        const done = await r.settle();
        expect(done.error).toBeUndefined();
        expect(done.testing).toMatchObject({ outcome: "passed" });
        expect(done.testing!.problem).toBeUndefined();
        // Settings may ask for one repair of what the target branch broke, as before.
        const once = FIXED_ONCE.includes(kind) || kind === "failed-on-target";
        expect(r.fixes).toHaveLength(autoAddressFindings && once ? 1 : 0);
        const clean = kind === "passed" || kind === "failed-on-target";
        // A runner that dies takes the lint check with it.
        const gaps = kind === "runner-dies" ? 2 : 1;
        expect(testGapCount(done.testing!.tests)).toBe(clean ? 0 : gaps);
        expect(r.prs).toHaveLength(1);
        const prompt = String(r.prs[0]!.prompt);
        expect(prompt.includes(`### ${TESTS_NEED_A_LOOK}`)).toBe(!clean);
        if (kind === "missing-tool") {
          expect(runs(repo, target)).toBe(2);
          expect(prompt).toContain("The tool `pytest` is missing on this machine.");
        }
        if (kind === "no-docker") {
          expect(runs(repo, target)).toBe(2);
          expect(prompt).toContain(NO_DOCKER);
        }
      });
    },
  );

  test("a repair for a gap leaves every other one for failures the change caused", async () => {
    const files = ["src/app.test.ts", "src/other.test.ts"];
    const repo = repository(files);
    const names = ["b", "c", "d", "e", "f"];
    repo.handovers = [
      { list: testList(files) },
      ...names.map((name) => ({ list: testList(files), commit: commit(name) })),
    ];
    repo.affected = ["1", ...names].map((name) => ({
      from: commit(name),
      file: files[1]!,
      via: "src/app.ts",
    }));
    repo.outcomes.set(files[0]!, "unclear");
    await review(repo, AUTO, async (r) => {
      await r.until((value) => value.testing?.repairRequested === true);
      repo.outcomes.set(files[1]!, "failed");
      const blocked = await r.settle();
      expect(blocked.testing).toMatchObject({ outcome: "blocked" });
      expect(blocked.testing!.problem).toContain(files[1]!);
      expect(blocked.testing!.problem).not.toContain(files[0]!);
      expect(blocked.testing!.tests!.gapRounds).toBe(1);
      expect(r.fixes).toHaveLength(1 + MULTI_REVIEW_MAX_TEST_REPAIRS);
      expect(r.prs).toEqual([]);
    });
  });

  test("a suite's tests that need a missing tool are a gap, and what the change broke is not", async () => {
    const suite = "npm run test:slow";
    const list = (cannotRunHere: SubmittedTestList["cannotRunHere"] = []) =>
      testList([], { tests: [suiteCommand(suite)], cannotRunHere });
    const needsTool = { test: "refuses", is: "related" as const, lacks: ["bwrap"] };
    const said = { test: "opens", is: "undetermined" as const, says: ["pw_run.sh"] };
    const repo = repository();
    repo.handovers = [
      { list: list() },
      { list: list([{ test: "opens", missing: "pw_run.sh" }]), commit: commit("b") },
    ];
    repo.suites.set(suite, [{ test: "adds", is: "related" }, needsTool, said]);
    await review(repo, AUTO, async (r) => {
      await r.until((value) => value.testing?.repairRequested === true);
      expect(needsChangeTestPass(item(await r.read(), suite)!)).toBe(true);
      repo.suites.set(suite, [{ test: "adds", is: "passed" }, needsTool, said]);
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(r.fixes).toHaveLength(1);
      expect(r.fixes[0]).toContain("1 more cannot run here: The tool `bwrap` is missing");
      expect(item(done, suite)!.gap).toStartWith(
        "The tools `bwrap` and `pw_run.sh` are missing on this machine.",
      );
      expect(r.prs).toHaveLength(1);
    });
  });

  test("a claim the machine does not bear out goes back with its reason", async () => {
    const suite = "npm run test:slow";
    const list = (missing?: string) =>
      testList([], {
        tests: [suiteCommand(suite)],
        cannotRunHere: missing ? [{ test: "opens", missing }] : [],
      });
    const repo = repository();
    repo.installed = ["git"];
    repo.handovers = [
      { list: list() },
      { list: list("git"), commit: commit("b") },
      { list: list(), commit: commit("c") },
    ];
    repo.suites.set(suite, [{ test: "opens", is: "related", says: ["git"] }]);
    await review(repo, AUTO, async (r) => {
      await r.until(() => r.fixes.length === 2);
      expect(r.fixes[0]).not.toContain("Not accepted as unable to run here");
      expect(r.fixes[1]).toContain("`git` is installed on this machine.");
      expect(item(await r.read(), suite)!.gap).toBeUndefined();
    });
  });

  test("the user can run a gap's test again, which starts over", async () => {
    const repo = repository();
    repo.runnerCrashes = 2;
    await review(repo, {}, async (r) => {
      const done = await r.settle();
      expect(item(done, "src/app.test.ts")!.gap).toContain("The test runner was killed");
      await r.service.runTests(r.id, false);
      const again = await r.settle();
      expect(item(again, "src/app.test.ts")).toMatchObject({ status: "passed" });
      expect(testGapCount(again.testing!.tests)).toBe(0);
    });
  });

  test("a review from before the rules finishes under its own", async () => {
    const repo = repository();
    repo.runnerCrashes = 3;
    await review(repo, { autoPr: true, findings: true }, async (r) => {
      expect((await r.settle()).testing!.tests!.rules).toBe("required");
      await mutateReview(r, (value) => {
        delete value.testing!.tests!.rules;
      });
      await r.service.runTests(r.id, false);
      const failed = await r.settle();
      expect(failed.phase).toBe("failed");
      expect(failed.testing!.tests!.rules).toBeUndefined();
      await r.service.retry(r.id);
      expect((await r.settle()).testing).toMatchObject({ outcome: "passed" });
    });
  });

  test("restarting preparation keeps the rules the review started with", async () => {
    const repo = repository();
    await review(repo, { findings: true }, async (r) => {
      const ready = await r.settle();
      resetTestStep(ready, "prepare");
      expect(ready.testing).toMatchObject({ order: "after-fixes", tests: { rules: "required" } });
      expect(ready.testing!.tests!.items).toEqual([]);
      delete ready.testing!.tests!.rules;
      resetTestStep(ready, "prepare");
      expect(ready.testing).toEqual({ order: "after-fixes" });
    });
  });

  test.each([false, true])(
    "skipping a repair says the tests still do not pass (findings: %p)",
    async (findings) => {
      const repo = repository();
      repo.outcomes.set("src/app.test.ts", "failed");
      await review(repo, { ...AUTO, findings }, async (r) => {
        await r.until((value) => value.testing?.repairRequested === true);
        const skipped = await r.service.skipStep(r.id, "address-findings");
        expect(skipped.phase).toBe("ready");
        expect(skipped.testing).toMatchObject({ outcome: "blocked" });
        expect(skipped.testing!.problem).toContain("Address Findings was skipped");
        expect(skipped.testing!.problem).toContain("src/app.test.ts");
        expect(skipped.autoPrLaunch).toMatchObject({ state: "skipped" });
        expect(skipped.autoPrLaunch!.message).toContain("Address Findings was skipped");
        const status = multiReviewStatus(skipped as unknown as Record<string, unknown>, r.id)!;
        expect(status).toMatchObject({ state: "tests-failed" });
        const { automation } = workflowSummary({ ...skipped }) as { automation: { next: string } };
        expect(automation.next).toContain("No PR session starts");
        for (let count = 0; count < 5; count += 1) await r.pass();
        expect(r.prs).toEqual([]);

        // The review goes on from there.
        repo.outcomes.clear();
        await r.service.runTests(r.id, false);
        expect((await r.settle()).testing).toMatchObject({ outcome: "passed" });
      });
    },
  );

  test("a review already running keeps its order when the setting changes", async () => {
    const repo = repository();
    await review(repo, AUTO, async (r) => {
      const { projectId } = (await r.storage.getEnvironment((await r.read()).environmentId))!;
      const config = await r.storage.loadConfig();
      config.repositories[projectId] = {
        ...config.repositories[projectId]!,
        pipelineTestOrder: "before-review",
      };
      await r.storage.saveConfig(config);
      const done = await r.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });
});

test("preparation repairs its hand-over, not a validation plan, and what the repair drops stays", async () => {
  const repo = repository();
  const packaged: string[] = [];
  const intercept = repo.intercept.bind(repo);
  repo.intercept = (command, args) => {
    if (command === "generate_review_package")
      packaged.push(...(args.preparation as { limitations: string[] }).limitations);
    return intercept(command, args);
  };
  await withTestedReview(repo, async (r) => {
    const answers: string[] = [];
    const structured = r.provider.structured.bind(r.provider);
    r.provider.structured = async <T>(sessionId: string, requestId: string) => {
      const answer = await structured<T>(sessionId, requestId);
      const handsOver =
        r.provider.sends.get(requestId)?.options.schema === IMPLEMENTATION_HANDOVER_JSON_SCHEMA;
      if (!handsOver || !answer?.ok) return answer;
      if (!answers.includes(requestId)) answers.push(requestId);
      if (answers[0] !== requestId) return answer;
      const value = { ...(answer.value as object), limitations: ["Not tested on Windows."] };
      return { ...answer, value } as StructuredOutputResult<T>;
    };
    await r.until((value) => value.reviewPackage !== undefined);
    expect(answers).toHaveLength(2);
    const repair = r.provider.sends.get(answers[1]!)!;
    expect(repair.options.schema).toBe(IMPLEMENTATION_HANDOVER_JSON_SCHEMA);
    expect(repair.prompt).toContain("implementation hand-over");
    expect(repair.prompt).toContain('"testList"');
    expect(repair.prompt).toContain("Not tested on Windows.");
    expect(repair.prompt).not.toContain("validation discovery plan");
    // The package's limitations are all that is stored of a preparation's report.
    expect(packaged).toContain(`${KEPT_ENTRY_NOTE_PREFIX}limitation: Not tested on Windows.`);
  });
});
