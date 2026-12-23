import { describe, expect, test } from "bun:test";
import {
  MULTI_REVIEW_MAX_TEST_REPAIRS,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { commit, FakeRepository, testList } from "../build-pipeline/test-step-test-support.js";
import {
  ENGINES,
  settled,
  withTestedReview,
  type TestedReviewOptions,
} from "./test-step-test-support.js";

const item = (value: MultiReviewWorkflow, target: string) =>
  value.testing!.tests!.items.find((entry) => entry.target === target);
/** How often the runner started this test file or command. */
const runs = (repo: FakeRepository, target: string) =>
  repo.ran.filter(({ command }) => command.split(" ").includes(target) || command === target)
    .length;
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

  test.each([
    ["failed", "failed or gave no result"],
    ["hangs", "failed or gave no result"],
    ["skips-itself", "failed or gave no result"],
  ] as const)("a listed test that %s opens no pull request and says why", async (outcome, why) => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", outcome);
    await review(repo, { autoPr: true }, async (r) => {
      const done = await r.settle();
      expect(r.prs).toEqual([]);
      expect(r.fixes).toEqual([]);
      expect(done.testing).toMatchObject({ outcome: "blocked" });
      expect(done.testing!.problem).toContain(why);
      expect(done.testing!.problem).toContain("src/app.test.ts");
      expect(done.autoPrLaunch).toMatchObject({ state: "skipped" });
      expect(done.autoPrLaunch!.message).toContain("src/app.test.ts");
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
