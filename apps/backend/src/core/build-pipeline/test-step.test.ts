import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { MAX_UNSTARTED_RUNS } from "../test-selection/capacity.js";
import { mutateStored, pipeline, startInput, withService } from "./service-test-support.js";
import {
  commit,
  FakeRepository,
  reviewWithFinding,
  testList,
  withNewOrderBuild,
  type NewOrderBuild,
} from "./test-step-test-support.js";

const complete = (value: BuildPipeline) => value.phase === "complete";
const paused = (value: BuildPipeline) => value.phase === "paused";
const testing = (value: BuildPipeline) =>
  value.phase === "preparing-package" && value.validationRun?.status === "running";

const stages = (value: BuildPipeline) => value.sessions.map((session) => session.phase);
const item = (value: BuildPipeline, target: string) =>
  value.changeTests!.items.find((entry) => entry.target === target);
/** How often the runner started this test file or command. */
const runs = (repo: FakeRepository, target: string) =>
  repo.ran.filter(({ command }) => command.split(" ").includes(target) || command === target)
    .length;
const prompt = (build: NewOrderBuild, phase: string) =>
  build.provider.sent.findLast((sent) => sent.sessionId.startsWith(phase))!.prompt;

function repository(files = ["src/app.test.ts"]): FakeRepository {
  const repo = new FakeRepository();
  repo.handovers = [{ list: testList(files), commit: commit("a") }];
  return repo;
}

describe("a build that tests after its fixes", () => {
  test("runs Build, Review, Fix, Test, Verify, PR and tests the list once", async () => {
    const repo = repository();
    repo.reviews = [reviewWithFinding];
    repo.handovers = [
      { list: testList(["src/app.test.ts"]), commit: commit("a") },
      { list: testList(["src/fix.test.ts"]), commit: commit("b") },
    ];
    repo.direct = [{ file: "src/uses-app.test.ts", via: "src/app.ts", reason: "imports" }];
    await withNewOrderBuild(repo, async (build) => {
      const reviewing = await build.until((value) => value.phase === "reviewing");
      expect(repo.ran).toEqual([]);
      expect(reviewing.testOrder).toBe("after-fixes");
      const done = await build.until(complete);
      expect(build.phases).toEqual([
        "waiting-for-setup",
        "building",
        "reviewing",
        "addressing-findings",
        "preparing-package",
        "verifying",
        "creating-pr",
        "complete",
      ]);
      expect(stages(done)).toEqual(["build", "review", "address-findings", "verify", "pr"]);
      expect(done.sessions[2]!.label).toBe("Fix Session");
      // The original change, the fix and what Orkestrator found, at the final commit.
      expect(repo.ran).toEqual([
        { command: "bun run lint", head: commit("b") },
        {
          command: "bun test src/app.test.ts src/fix.test.ts src/uses-app.test.ts",
          head: commit("b"),
        },
      ]);
      expect(item(done, "src/app.test.ts")).toMatchObject({ addedBy: "build", status: "passed" });
      expect(item(done, "src/fix.test.ts")).toMatchObject({ addedBy: "fix", status: "passed" });
      expect(item(done, "src/uses-app.test.ts")).toMatchObject({
        addedBy: "orkestrator",
        reason: "Uses src/app.ts directly.",
        status: "passed",
        durationMs: 10,
      });
      expect(done.changeTests).toMatchObject({ status: "finished", suiteFiles: 500 });
    });
  });

  test("tests Build's list without a Fix step when the review finds nothing", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });

  test("a panel of reviewers reads one package without test results, then Test runs once", async () => {
    const repo = repository();
    const reviewers = [
      { agent: "claude" as const, model: "opus" },
      { agent: "claude" as const, model: "sonnet" },
    ];
    await withNewOrderBuild(
      repo,
      async (build) => {
        const reviewing = await build.until((value) => value.reviewFanout !== undefined);
        expect(repo.ran).toEqual([]);
        expect(reviewing.reviewPackage).toMatchObject({
          id: expect.stringMatching(/^review-package-/),
        });
        const done = await build.until(complete);
        expect(build.phases.filter((phase) => phase === "reviewing")).toHaveLength(1);
        expect(stages(done).filter((phase) => phase === "review").length).toBeGreaterThan(1);
        expect(stages(done).slice(-2)).toEqual(["verify", "pr"]);
        expect(runs(repo, "src/app.test.ts")).toBe(1);
      },
      { reviewers },
    );
  });

  test("tells Review, Verify and PR what the recorded results are", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      await build.until(complete);
      expect(prompt(build, "build")).toContain("Do not run a test suite");
      expect(prompt(build, "review")).toContain("Tests have not run yet");
      expect(prompt(build, "review")).not.toContain("Validation already ran once");
      expect(prompt(build, "verify")).toContain("The tests have already run.");
      expect(prompt(build, "verify")).toContain("src/app.test.ts");
      expect(prompt(build, "pr")).toContain("**Recorded test results**");
      expect(prompt(build, "pr")).toContain("Run no test or other check in this stage.");
      expect(prompt(build, "pr")).toContain("1 of 500 test files and 1 check");
    });
  });

  test("runs again only the failed test and what the repair affects", async () => {
    const repo = repository(["src/app.test.ts", "src/other.test.ts", "src/shared.test.ts"]);
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    repo.affected = [{ from: commit("a"), file: "src/shared.test.ts", via: "src/app.ts" }];
    await withNewOrderBuild(repo, async (build) => {
      const fixing = await build.until((value) => value.phase === "reworking");
      expect(fixing.iteration).toBe(1);
      expect(prompt(build, "rework")).toContain("src/app.test.ts [related]");
      repo.outcomes.clear();
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(runs(repo, "src/shared.test.ts")).toBe(2);
      expect(runs(repo, "src/other.test.ts")).toBe(1);
      expect(item(done, "src/app.test.ts")!.rerunReason).toContain("before the repair");
      expect(item(done, "src/shared.test.ts")!.rerunReason).toContain("src/app.ts");
      expect(item(done, "src/other.test.ts")!.headRef).toBe(commit("a"));
      expect(done.changeTests!.runs).toHaveLength(2);
      expect(done.changeTests!.runs[1]!.reason).toBeDefined();
    });
  });

  test("a rejected Verify goes to Fix and Test, not to another review", async () => {
    const repo = repository();
    repo.verdicts = [{ complete: false, rationale: "The empty state is missing." }];
    repo.handovers.push({ list: testList(["src/empty.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "reworking");
      expect(prompt(build, "rework")).toContain("The empty state is missing.");
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "verify", "rework", "verify", "pr"]);
      expect(runs(repo, "src/empty.test.ts")).toBe(1);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });

  test("a listed test that never gives a result gets one Fix and is then named as a gap", async () => {
    const repo = repository(["src/app.test.ts", "src/slow.test.ts"]);
    repo.outcomes.set("src/slow.test.ts", "hangs");
    repo.handovers.push(
      { list: testList(["src/slow.test.ts"]), commit: commit("b") },
      { list: testList(["src/slow.test.ts"]), commit: commit("c") },
    );
    await withNewOrderBuild(
      repo,
      async (build) => {
        const done = await build.until(complete);
        expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
        expect(item(done, "src/slow.test.ts")).toMatchObject({ status: "unfinished" });
        expect(item(done, "src/slow.test.ts")!.gap).toContain("Too long for its time limit");
        // The one that finished is kept through every attempt.
        expect(runs(repo, "src/app.test.ts")).toBe(1);
        // Once more after the Fix, not as often as before it.
        expect(repo.ran.filter(({ head }) => head === commit("b"))).toHaveLength(2);
      },
      { maxIterations: 1 },
    );
  });

  test("a verdict cannot pass over a test without a result", async () => {
    const repo = repository();
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "verifying");
      await mutateStored(build.storage, build.id, (value) => {
        const entry = value.changeTests!.items.find((one) => one.target === "src/app.test.ts")!;
        entry.status = "unfinished";
        entry.detail = "Stopped at its time limit.";
      });
      const fixing = await build.until((value) => value.phase === "reworking");
      expect(fixing.verificationResult).toBe("fail");
      expect(fixing.verificationFeedback).toContain("test `src/app.test.ts`");
    });
  });

  test("passes over a test that is already broken on the target branch", async () => {
    const repo = repository(["src/app.test.ts", "src/old.test.ts"]);
    repo.outcomes.set("src/old.test.ts", "failed-on-target");
    repo.handovers.push({ list: testList(["src/old.test.ts"]) });
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(item(done, "src/old.test.ts")).toMatchObject({
        status: "failed",
        alreadyBroken: true,
        verdict: "unrelated",
      });
      // The setting to repair such failures is on by default: Fix saw it once.
      expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
      expect(prompt(build, "rework")).toContain("Repair the `alreadyBroken` tests as well");
      expect(runs(repo, "src/old.test.ts")).toBe(1);
    });
  });

  test("pauses instead of looping when Fix changes nothing, and Resume asks again", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    await withNewOrderBuild(repo, async (build) => {
      const stopped = await build.until(paused);
      expect(stopped.error).toContain("src/app.test.ts");
      expect(stopped.pausedFromPhase).toBe("preparing-package");
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      repo.handovers = [{ list: testList(["src/app.test.ts"]), commit: commit("b") }];
      repo.outcomes.clear();
      await build.service.resume(build.id);
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "rework", "rework", "verify", "pr"]);
    });
  });

  test("an empty list for a code change goes back to Fix once, and is never a pass", async () => {
    const repo = repository([]);
    await withNewOrderBuild(repo, async (build) => {
      const asked = await build.until((value) => value.phase === "addressing-findings");
      expect(asked.sessions.at(-1)!.label).toBe("Fix Session");
      expect(prompt(build, "address-findings")).toContain("The test list is empty");
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "address-findings", "verify", "pr"]);
      expect(done.changeTests!.listGap).toContain("No step named a test");
      expect(prompt(build, "pr")).toContain("No step named a test for this change to code.");
    });
  });

  test("an empty list that Fix completes leaves no gap", async () => {
    const repo = repository([]);
    repo.handovers.push({ list: testList(["src/app.test.ts"]) });
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      expect(done.changeTests!.listGap).toBeUndefined();
      expect(done.changeTests!.listProblem).toBeUndefined();
    });
  });

  test("a project without a traceable test is asked for the suite it names", async () => {
    const repo = repository([]);
    repo.suiteFiles = 0;
    repo.changed = ["app/main.py"];
    const compile = { kind: "command" as const, target: "make build", reason: "Compiles it." };
    repo.handovers.push({ list: testList([], { tests: [compile] }) });
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(repo.ran.map(({ command }) => command)).toEqual(["bun run lint", "make build"]);
      expect(done.changeTests!.notCovered.join()).toContain("cannot trace tests for app/main.py");
    });
  });

  test("a file that skips all its tests never costs a Fix, also beside a failure that does", async () => {
    const repo = repository(["src/app.test.ts", "src/live.test.ts"]);
    repo.outcomes.set("src/live.test.ts", "skips-itself");
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    repo.affected = [{ from: commit("a"), file: "src/app.test.ts", via: "src/app.ts" }];
    await withNewOrderBuild(repo, async (build) => {
      const fixing = await build.until((value) => value.phase === "reworking");
      expect(item(fixing, "src/live.test.ts")).toMatchObject({ status: "skipped" });
      expect(item(fixing, "src/live.test.ts")!.gap).toContain("skipped itself");
      expect(prompt(build, "rework")).toContain("Leave the entries under `gaps` alone");
      expect(prompt(build, "rework")).toContain("Do not change the project's test rules");
      repo.outcomes.delete("src/app.test.ts");
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
      expect(item(done, "src/live.test.ts")!.gap).toContain("skipped itself");
      expect(prompt(build, "pr")).toContain("- `src/live.test.ts`: Every test in this file");
    });
  });

  test("suites the worker skips as covered or not needed do not block", async () => {
    const repo = repository();
    const command = (target: string) => ({ kind: "command" as const, target, reason: "Covers." });
    repo.handovers = [
      {
        list: testList([], { tests: [command("bun run all"), command("bun run part")] }),
        commit: commit("a"),
      },
    ];
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "reviewing");
      repo.holdRuns = true;
      const running = await build.until(testing);
      const id = running.validationRun!.results.find((one) => one.command === "bun run all")!.id;
      repo.workerSkips.set("bun run part", `Covered by ${id} (repository-declared coverage)`);
      repo.workerSkips.set("bun run lint", "On demand, not run: no changed file matches it.");
      repo.holdRuns = false;
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
      expect(item(done, "bun run part")).toMatchObject({
        status: "passed",
        detail: "Ran as part of `bun run all`.",
      });
      expect(item(done, "bun run lint")!.status).toBe("skipped");
      expect(done.changeTests!.runs).toHaveLength(1);
      expect(done.changeTests!.notCovered.join()).toContain("On demand, not run");
    });
  });

  test("a documentation change runs no code test", async () => {
    const repo = repository(["docs/links.test.ts"]);
    repo.changed = ["docs/guide.md"];
    repo.handovers = [{ list: testList([], { checks: ["bun run lint", "bun run format:check"] }) }];
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(repo.ran.map(({ command }) => command)).toEqual([
        "bun run lint",
        "bun run format:check",
      ]);
      expect(done.changeTests!.notes).toContain(
        "Only documentation changed, so no code test runs.",
      );
    });
  });

  test("a shared settings change grows the list by the project's rules and says why", async () => {
    const repo = repository();
    repo.changed = ["src/app.ts", "package.json"];
    repo.globalChanges = ["package.json"];
    repo.rules = JSON.stringify({
      suites: [{ when: ["package.json"], command: "bun run test:all", reason: "Dependencies" }],
      checks: ["bun run lint"],
    });
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(runs(repo, "bun run test:all")).toBe(1);
      expect(item(done, "bun run test:all")).toMatchObject({
        addedBy: "project-rule",
        reason: "Dependencies (package.json)",
      });
      expect(done.changeTests!.notes.join()).toContain("because package.json changed");
    });
  });
});

describe("the Test step's controls", () => {
  test("a restarted backend follows the run it finds and repeats nothing", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      await build.until(testing);
      await build.service.shutdown();
      await withService(async () => {
        const { BuildPipelineService } = await import("./service.js");
        const restarted = new BuildPipelineService(
          build.storage,
          async <T>(command: string, args: Record<string, unknown> = {}) => {
            const answer = repo.intercept(command, args);
            if (answer !== undefined) return answer as T;
            if (command === "verify_review_package") return { valid: true } as T;
            return undefined as T;
          },
          { autoAdvance: false, provider: async () => build.provider },
        );
        repo.holdRuns = false;
        for (let count = 0; count < 20; count += 1) await restarted.advanceNow(build.id);
        const after = await pipeline(build.storage, build.id);
        expect(after.changeTests!.status).toBe("finished");
        expect(after.changeTests!.runs).toHaveLength(1);
        expect(runs(repo, "src/app.test.ts")).toBe(1);
        await restarted.shutdown();
      });
    });
  });

  test("pause stops the run and Resume runs what had not finished", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      await build.until(testing);
      const stopped = await build.service.pause(build.id);
      expect(stopped).toMatchObject({ phase: "paused", pausedFromPhase: "preparing-package" });
      // The finished Build session is not the Test step's: a pause leaves it alone.
      expect(build.provider.aborted).toEqual([]);
      repo.holdRuns = false;
      await build.service.resume(build.id);
      const done = await build.until(complete);
      expect(done.changeTests!.runs).toHaveLength(2);
      expect(item(done, "src/app.test.ts")!.rerunReason).toContain("no result the first time");
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
    });
  });

  test("cancel stops the run", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      await build.until(testing);
      const stopped = await build.service.cancel(build.id);
      expect(stopped.phase).toBe("failed");
      expect(stopped.validationRun!.status).toBe("cancelled");
    });
  });

  test("restarting the Test step runs every listed test again and says so", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      const verifying = await build.until((value) => value.phase === "verifying");
      await build.service.restartStep(build.id, `validation:${verifying.validationRun!.id}`);
      const done = await build.until(complete);
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(item(done, "src/app.test.ts")!.rerunReason).toBe("The Test step was started again.");
      const live = done.sessions.filter((session) => !session.supersededBy);
      expect(live.map((session) => session.phase)).toEqual(["build", "review", "verify", "pr"]);
      expect(done.rewinds).toHaveLength(1);
    });
  });

  test("restarting Fix before it finishes keeps the rejection it answers", async () => {
    const repo = repository();
    repo.verdicts = [{ complete: false, rationale: "The empty state is missing." }];
    repo.handovers.push({ list: testList(["src/empty.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      build.provider.runningPhases.add("rework");
      const fixing = await build.until((value) =>
        value.sessions.some(({ phase, status }) => phase === "rework" && status === "running"),
      );
      const before = build.provider.sent.length;
      await build.service.restartStep(build.id, fixing.sessions.at(-1)!.sessionKey);
      const again = await build.until(() => build.provider.sent.length > before);
      expect(prompt(build, "rework")).toContain("The empty state is missing.");
      expect(again.verificationFeedback).toBe("The empty state is missing.");
      build.provider.runningPhases.clear();
      const done = await build.until(complete);
      expect(done.verificationResult).toBe("pass");
    });
  });

  test("restarting a Fix that answers failed tests brings up no old rejection", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      build.provider.runningPhases.add("rework");
      const fixing = await build.until((value) =>
        value.sessions.some(({ phase, status }) => phase === "rework" && status === "running"),
      );
      const before = build.provider.sent.length;
      await build.service.restartStep(build.id, fixing.sessions.at(-1)!.sessionKey);
      const again = await build.until(() => build.provider.sent.length > before);
      expect(prompt(build, "rework")).toContain("src/app.test.ts [related]");
      expect(again.verificationResult).toBeUndefined();
    });
  });

  test("Verify started again at a newer commit first tests what that commit affects", async () => {
    const repo = repository(["src/app.test.ts", "src/other.test.ts"]);
    repo.affected = [{ from: commit("a"), file: "src/app.test.ts", via: "src/app.ts" }];
    await withNewOrderBuild(repo, async (build) => {
      build.provider.runningPhases.add("verify");
      const verifying = await build.until((value) => value.sessions.at(-1)?.phase === "verify");
      repo.head = commit("c");
      build.phases.length = 0;
      await build.service.restartStep(build.id, verifying.sessions.at(-1)!.sessionKey);
      build.provider.runningPhases.clear();
      const done = await build.until(complete);
      expect(done.changeTests!.headRef).toBe(commit("c"));
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(item(done, "src/app.test.ts")!.headRef).toBe(commit("c"));
      expect(runs(repo, "src/other.test.ts")).toBe(1);
      const live = done.sessions.filter((session) => !session.supersededBy);
      expect(live.map((session) => session.phase)).toEqual(["build", "review", "verify", "pr"]);
    });
  });

  test("a runner that keeps failing is tried twice and then a gap", async () => {
    const repo = repository();
    repo.runnerCrashes = 2;
    await withNewOrderBuild(repo, async (build) => {
      const done = await build.until(complete);
      expect(runs(repo, "src/app.test.ts")).toBe(2);
      expect(item(done, "src/app.test.ts")!.gap).toContain("The test runner was killed");
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
    });
  });

  test("restarting Build starts a new list; restarting Review tests nothing twice", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      let current = await build.until((value) => value.phase === "verifying");
      await build.service.restartStep(build.id, current.sessions[1]!.sessionKey);
      current = await build.until((value) => value.phase === "verifying");
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      repo.handovers = [{ list: testList(["src/new.test.ts"]), commit: commit("b") }];
      await build.service.restartStep(build.id, current.sessions[0]!.sessionKey);
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts")).toBeUndefined();
      expect(runs(repo, "src/new.test.ts")).toBe(1);
    });
  });

  test("the Test step cannot be skipped and takes no message", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      const current = await build.until(testing);
      await expect(
        build.service.skipStep(build.id, `validation:${current.validationRun!.id}`),
      ).rejects.toThrow("The Test step cannot be skipped");
      await expect(build.service.sendMessage(build.id, "Also do this")).rejects.toThrow(
        "The Test step is running",
      );
    });
  });

  test("a skipped Build turn is asked for the list before the tests run", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      build.provider.runningPhases.add("build");
      const building = await build.until((value) => value.sessions[0]?.status === "running");
      await build.service.skipStep(build.id, building.sessions[0]!.sessionKey);
      build.provider.runningPhases.clear();
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "address-findings", "verify", "pr"]);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });

  test("a commit made while tests ran is tested at that commit", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      await build.until(testing);
      repo.head = commit("c");
      repo.holdRuns = false;
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts")!.headRef).toBe(commit("c"));
    });
  });
});

describe("the order a build takes", () => {
  test("a project that never chose tests after the fixes", async () => {
    await withService(
      async (service, storage) => {
        expect((await storage.getRepositoryConfig("project-1")).pipelineTestOrder).toBeUndefined();
        const started = await service.start(startInput());
        expect(started.testOrder).toBe("after-fixes");
      },
      { defaultTestOrder: true },
    );
  });

  test("an existing project saved before the setting existed uses it too", async () => {
    await withService(
      async (service, storage) => {
        await storage.updateRepositoryConfig("project-1", {
          defaultBranch: "main",
          prBaseBranch: "main",
          reviewTestCoverage: "lenient",
        });
        expect((await service.start(startInput())).testOrder).toBe("after-fixes");
      },
      { defaultTestOrder: true },
    );
  });

  test("a project can choose full validation before every review", async () => {
    await withService(
      async (service, storage) => {
        await storage.updateRepositoryConfig("project-1", {
          defaultBranch: "main",
          prBaseBranch: "main",
          pipelineTestOrder: "before-review",
        });
        const started = await service.start(startInput());
        expect(started.testOrder).toBeUndefined();
      },
      { defaultTestOrder: true },
    );
  });

  test("a build another machine starts keeps that machine's choice", async () => {
    await withService(
      async (service) => {
        const started = await service.start(
          startInput(),
          undefined,
          undefined,
          undefined,
          undefined,
          "before-review",
        );
        expect(started.testOrder).toBeUndefined();
      },
      { defaultTestOrder: true },
    );
  });

  test("a build started before the upgrade keeps its order, whatever the project says", async () => {
    await withService(async (service, storage, provider, invocations) => {
      const started = await service.start(startInput());
      expect(started.testOrder).toBeUndefined();
      // The project now follows the default, as after an upgrade.
      storage.getRepositoryConfig = async () => ({ defaultBranch: "main", prBaseBranch: "main" });
      for (let count = 0; count < 12; count += 1) await service.advanceNow(started.id);
      const done = await pipeline(storage, started.id);
      expect(done.phase).toBe("complete");
      expect(done.changeTests).toBeUndefined();
      expect(invocations.map(({ command }) => command)).not.toContain("scan_change_tests");
      expect(provider.sent[0]!.prompt).not.toContain("testList");
    });
  });
});

describe("a build whose machine is full", () => {
  const stopped = (value: BuildPipeline) => value.changeTests?.capacityStop !== undefined;
  const dueNow = (build: NewOrderBuild) =>
    mutateStored(build.storage, build.id, (snapshot) => {
      snapshot.changeTests!.capacityStop!.retryAt = new Date(0).toISOString();
    });

  test("keeps a waiting test queued and passes once it ran", async () => {
    const repo = repository(["src/app.test.ts", "src/other.test.ts"]);
    repo.waitedMs = 60 * 60_000;
    repo.outcomes.set("bun run lint", "no-room");
    await withNewOrderBuild(repo, async (build) => {
      const waited = await build.until(
        (value) =>
          value.changeTests !== undefined &&
          (item(value, "bun run lint")?.capacityWaitMs ?? 0) > 2 * 60 * 60_000,
      );
      expect(item(waited, "bun run lint")).toMatchObject({ status: "pending" });
      expect(waited.changeTests!.items.some((entry) => entry.gap)).toBe(false);
      expect(waited.phase).toBe("preparing-package");
      repo.outcomes.clear();
      const done = await build.until(complete);
      expect(item(done, "bun run lint")).toMatchObject({ status: "passed" });
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });

  test("does not pass, verify or open a pull request without them, and goes on by itself", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "no-room");
    await withNewOrderBuild(repo, async (build) => {
      const full = await build.until(stopped);
      expect(full.changeTests!.capacityStop!.reason).toContain("the change is not tested");
      const asked = repo.ran.length;
      for (let count = 0; count < 5; count += 1) await build.pass();
      const still = await build.read();
      // Not before its time, not paused, and nothing after the Test step.
      expect(repo.ran).toHaveLength(asked);
      expect(still.phase).toBe("preparing-package");
      expect(stages(still)).toEqual(["build", "review"]);
      expect(still.changeTests!.items.some((entry) => entry.gap)).toBe(false);

      await dueNow(build);
      await build.until((value) => stopped(value) && repo.ran.length > asked);
      expect(stages(await build.read())).toEqual(["build", "review"]);

      repo.outcomes.clear();
      await dueNow(build);
      const done = await build.until(complete);
      expect(done.changeTests!.capacityStop).toBeUndefined();
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
      expect(stages(done)).toEqual(["build", "review", "verify", "pr"]);
    });
  });

  test("sends a failure to Fix while another test still waits, and never verifies without that one", async () => {
    const repo = repository(["src/app.test.ts"]);
    repo.waitedMs = 60 * 60_000;
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.outcomes.set("bun run lint", "no-room");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      const fixing = await build.until((value) => value.phase === "reworking");
      expect(fixing.changeTests!.repair!.targets).toEqual(["src/app.test.ts"]);
      // It has neither a result nor a gap: it runs against the repaired code.
      expect(item(fixing, "bun run lint")).toMatchObject({ status: "pending" });
      expect(item(fixing, "bun run lint")!.gap).toBeUndefined();
      expect(item(fixing, "bun run lint")!.capacityWaitMs).toBe(repo.waitedMs);
      expect(runs(repo, "bun run lint")).toBe(1);

      repo.outcomes.delete("src/app.test.ts");
      const repaired = await build.until(
        (value) => item(value, "src/app.test.ts")?.status === "passed",
      );
      // The repair does not start its wait afresh: the limit is for all of it.
      expect(item(repaired, "bun run lint")!.capacityWaitMs).toBe(2 * repo.waitedMs);
      for (let count = 0; count < 5; count += 1) await build.pass();
      expect(stages(await build.read())).not.toContain("verify");
      repo.outcomes.clear();
      const done = await build.until(complete);
      expect(item(done, "bun run lint")).toMatchObject({ status: "passed" });
      expect(stages(done).slice(-2)).toEqual(["verify", "pr"]);
    });
  });

  test("a failure whose cause is unclear gets its one Fix, and is no reason to skip the others", async () => {
    const repo = repository(["src/app.test.ts"]);
    repo.waitedMs = 60 * 60_000;
    repo.outcomes.set("src/app.test.ts", "unclear");
    repo.outcomes.set("bun run lint", "no-room");
    repo.handovers.push({ list: testList(["src/app.test.ts"]), commit: commit("b") });
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "reworking");
      const again = await build.until(
        (value) =>
          value.phase === "preparing-package" &&
          runs(repo, "src/app.test.ts") === 2 &&
          item(value, "src/app.test.ts")?.status === "failed",
      );
      expect(item(again, "bun run lint")).toMatchObject({ status: "pending" });
      for (let count = 0; count < 5; count += 1) await build.pass();
      expect(stages(await build.read())).not.toContain("verify");
      repo.outcomes.delete("bun run lint");
      const done = await build.until(complete);
      expect(item(done, "bun run lint")).toMatchObject({ status: "passed" });
      expect(item(done, "src/app.test.ts")!.gap).toBeDefined();
    });
  });

  test("starts a new run by itself once a lost runner is certainly gone", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      const first = await build.until(testing);
      repo.workerLost = true;
      const next = await build.until(
        (value) =>
          value.changeTests!.runs.length > 1 && value.validationRun?.id !== first.validationRun!.id,
      );
      expect(item(next, "src/app.test.ts")).toMatchObject({ status: "pending" });
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
    });
  });

  test("ends as not completed when every runner is lost before the test started, and never as a pass", async () => {
    const repo = repository();
    repo.startLost = true;
    repo.startsLost = Infinity;
    await withNewOrderBuild(repo, async (build) => {
      const ended = await build.until(stopped);
      expect(ended.changeTests!.runs).toHaveLength(MAX_UNSTARTED_RUNS);
      expect(ended.changeTests!.capacityStop!.reason).toContain("could not start");
      expect(ended.changeTests!.capacityStop!.cause).toBe("runner-lost");
      expect(ended.changeTests!.items.some((entry) => entry.gap)).toBe(false);
      expect(repo.ran).toHaveLength(0);
      for (let count = 0; count < 5; count += 1) await build.pass();
      const still = await build.read();
      expect(still.phase).toBe("preparing-package");
      expect(stages(still)).toEqual(["build", "review"]);

      repo.startLost = false;
      repo.startsLost = 0;
      await dueNow(build);
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
      expect(runs(repo, "src/app.test.ts")).toBe(1);
    });
  });

  // Whatever kept them from starting: that is decided by whether they started.
  test.each([
    [
      "The validation worker did not start, so this command never ran",
      "Validation worker could not start; no command ran",
    ],
    ["Git status could not be read", undefined],
    ["Validation reservation could not be recorded", undefined],
  ])(
    "a test that never started becomes no gap and opens no pull request: %s",
    async (why, error) => {
      const repo = repository();
      repo.neverStarts = { limitation: why, ...(error ? { error } : {}) };
      await withNewOrderBuild(repo, async (build) => {
        let ended = await build.read();
        const pauses: number[] = [];
        for (let count = 0; count < 60 && !stopped(ended); count += 1) {
          ended = await build.pass();
          const { startAfter } = ended.changeTests ?? {};
          if (!startAfter) continue;
          const runCount = ended.changeTests!.runs.length;
          expect((await build.pass()).changeTests!.runs).toHaveLength(runCount);
          pauses.push(Math.round((Date.parse(startAfter) - Date.now()) / 30_000));
          await mutateStored(build.storage, build.id, (snapshot) => {
            delete snapshot.changeTests!.startAfter;
          });
        }
        expect(stopped(ended)).toBe(true);
        // The first new run starts at once, the later ones ever later.
        expect(pauses).toEqual([1, 2, 4]);
        expect(ended.changeTests!.runs).toHaveLength(MAX_UNSTARTED_RUNS);
        expect(ended.changeTests!.capacityStop).toMatchObject({
          cause: "not-started",
          reason: expect.stringContaining(why),
        });
        expect(ended.changeTests!.items.some((entry) => entry.gap)).toBe(false);
        expect(item(ended, "src/app.test.ts")).toMatchObject({ status: "pending", attempts: 0 });
        expect(ended.phase).toBe("preparing-package");
        expect(stages(ended)).toEqual(["build", "review"]);

        repo.neverStarts = undefined;
        await dueNow(build);
        const done = await build.until(complete);
        expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
      });
    },
  );

  test.each(["throws", "stays-running"] as const)(
    "a lost run whose cancel settles nothing (%s) keeps the step waiting, then one new run starts",
    async (cancel) => {
      const repo = repository();
      repo.unsettledCancels = [cancel, cancel];
      await withNewOrderBuild(repo, async (build) => {
        const first = await build.until(testing);
        const lost = (value: BuildPipeline) => value.changeTests!.runs[0]!.lost;
        const askAgain = () =>
          mutateStored(build.storage, build.id, (snapshot) => {
            snapshot.changeTests!.runs[0]!.lost!.retryAt = new Date(0).toISOString();
          });
        repo.workerLost = true;
        for (const tries of [1, 2]) {
          const waits = await build.until((value) => lost(value)?.tries === tries);
          // Not asked again before its time, not failed, and no second worker.
          for (let count = 0; count < 3; count += 1) await build.pass();
          const still = await build.read();
          expect(lost(still)).toEqual(lost(waits));
          expect(still.phase).toBe("preparing-package");
          expect(still.changeTests!.runs).toHaveLength(1);
          expect(still.validationRun).toMatchObject({
            id: first.validationRun!.id,
            status: "running",
          });
          expect(Date.parse(lost(still)!.retryAt) - Date.now()).toBeGreaterThan(
            tries * 30_000 - 15_000,
          );
          await askAgain();
        }
        const done = await build.until(complete);
        expect(done.changeTests!.runs).toHaveLength(2);
        expect(done.changeTests!.runs.some((entry) => entry.lost)).toBe(false);
        expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
        expect(repo.ran.filter(({ command }) => command.includes("src/app.test.ts"))).toHaveLength(
          2,
        );
      });
    },
  );

  test("also when it was lost right after its start was claimed", async () => {
    const repo = repository();
    repo.startLost = true;
    await withNewOrderBuild(repo, async (build) => {
      const next = await build.until((value) => (value.changeTests?.runs.length ?? 0) > 1);
      expect(item(next, "src/app.test.ts")).toMatchObject({ status: "pending", attempts: 1 });
      const done = await build.until(complete);
      expect(done.changeTests!.runs).toHaveLength(2);
      expect(runs(repo, "src/app.test.ts")).toBe(1);
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
    });
  });

  test("a runner that was alive after all costs its waiting tests no try", async () => {
    const repo = repository();
    repo.lostResults = {
      status: "incomplete",
      exitCode: null,
      limitation: "Validation was cancelled while queued",
    };
    await withNewOrderBuild(repo, async (build) => {
      await build.until(testing);
      repo.workerLost = true;
      const next = await build.until((value) => value.changeTests!.runs.length > 1);
      // The one try is the new run's.
      expect(item(next, "src/app.test.ts")).toMatchObject({ status: "pending", attempts: 1 });
      expect(item(next, "src/app.test.ts")!.machineRetried).toBeUndefined();
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts")).toMatchObject({ status: "passed" });
    });
  });
});
