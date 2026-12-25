import { describe, expect, test } from "bun:test";
import type { BuildPipeline, TaskSnapshot } from "@orkestrator/protocol/build-pipeline";
import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { mutateStored } from "./service-test-support.js";
import {
  commit,
  FakeRepository,
  testList,
  withNewOrderBuild,
  type NewOrderBuild,
} from "./test-step-test-support.js";

const complete = (value: BuildPipeline) => value.phase === "complete";
const paused = (value: BuildPipeline) => value.phase === "paused";
const item = (value: BuildPipeline, target: string) =>
  value.changeTests!.items.find((entry) => entry.target === target)!;
const stages = (value: BuildPipeline) => value.sessions.map((session) => session.phase);
const commands = (repo: FakeRepository) => repo.ran.map(({ command }) => command);
const prompt = (build: NewOrderBuild, phase: string) =>
  build.provider.sent.findLast((sent) => sent.sessionId.startsWith(phase))!.prompt;

function repository(files = ["src/app.test.ts"]): FakeRepository {
  const repo = new FakeRepository();
  repo.handovers = [{ list: testList(files), commit: commit("a") }];
  return repo;
}

const ticket = (...checks: string[]): { taskSnapshot: TaskSnapshot } => ({
  taskSnapshot: {
    title: "Ship feature",
    description: `Do it.\n\n## Checks\n\n${checks.map((check) => `- ${check}`).join("\n")}`,
    acceptanceCriteria: "It works.",
    comments: [],
    images: [],
  },
});

describe("a build with required checks", () => {
  test("a documentation change runs every test its ticket names on the final commit", async () => {
    const repo = repository([]);
    repo.changed = ["docs/guide.md"];
    const named = ["python3 -m pytest tests/test_docs.py -q", "git diff --check"];
    await withNewOrderBuild(
      repo,
      async (build) => {
        const done = await build.until(complete);
        expect(isBuildPipeline(done)).toBe(true);
        for (const command of named) {
          expect(item(done, command)).toMatchObject({
            ticket: true,
            status: "passed",
            headRef: commit("a"),
          });
          expect(repo.ran).toContainEqual({ command, head: commit("a") });
        }
      },
      ticket(...named),
    );
  });

  test("a check only the ticket names runs, and Verify and the PR read that it was asked for", async () => {
    const repo = repository();
    await withNewOrderBuild(
      repo,
      async (build) => {
        const done = await build.until(complete);
        expect(commands(repo)).toContain("npm run e2e");
        expect(item(done, "npm run e2e")).toMatchObject({
          addedBy: "orkestrator",
          reason: "The ticket asks for it.",
        });
        expect(prompt(build, "pr")).toContain("Press the button");
      },
      ticket("npm run e2e", "Press the button"),
    );
  });

  test("a failure whose cause is unclear stops the build when Fix changes nothing", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "unclear");
    await withNewOrderBuild(repo, async (build) => {
      const stopped = await build.until(paused);
      expect(item(stopped, "src/app.test.ts").verdict).toBe("undetermined");
      expect(stopped.error).toContain("src/app.test.ts");
      expect(stages(stopped)).toEqual(["build", "review", "rework"]);
    });
  });

  test("a command that ran no tests does not pass", async () => {
    const repo = repository([]);
    const tests = [{ kind: "command" as const, target: "npm test", reason: "Covers it." }];
    repo.handovers = [{ list: testList([], { tests }), commit: commit("a") }];
    repo.outcomes.set("npm test", "no-tests");
    await withNewOrderBuild(repo, async (build) => {
      const stopped = await build.until(paused);
      expect(stopped.error).toContain("Ran no tests.");
      expect(stages(stopped)).not.toContain("verify");
    });
  });

  test("a missing tool is tried twice and pauses the build by name, without a Fix", async () => {
    const repo = repository();
    repo.outcomes.set("python3 -m pytest", "missing-tool");
    await withNewOrderBuild(
      repo,
      async (build) => {
        const stopped = await build.until(paused);
        expect(stopped.error).toContain("The tool `pytest` is missing on this machine.");
        expect(stopped.pausedFromPhase).toBe("preparing-package");
        expect(commands(repo).filter((one) => one === "python3 -m pytest")).toHaveLength(2);
        expect(stages(stopped)).toEqual(["build", "review"]);
        repo.outcomes.clear();
        await build.service.resume(build.id);
        await build.until(complete);
      },
      ticket("python3 -m pytest"),
    );
  });

  test("Verify cannot pass over a required failure, and no PR opens without its result", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "verifying");
      await mutateStored(build.storage, build.id, (value) => {
        Object.assign(item(value, "src/app.test.ts"), {
          status: "failed",
          verdict: "undetermined",
        });
      });
      const fixing = await build.until((value) => value.phase === "reworking");
      expect(fixing.verificationFeedback).toContain("src/app.test.ts");
      expect(stages(fixing)).not.toContain("pr");
    });
  });

  test("a build about to deliver another commit than the tested one tests that commit first", async () => {
    const repo = repository();
    await withNewOrderBuild(repo, async (build) => {
      const verifying = await build.until((value) => value.phase === "verifying");
      repo.head = commit("c");
      repo.affected = [{ from: commit("a"), file: "src/app.test.ts", via: "src/app.ts" }];
      await build.service.skipStep(build.id, verifying.sessions.at(-1)!.sessionKey);
      const done = await build.until(complete);
      expect(item(done, "src/app.test.ts").headRef).toBe(commit("c"));
      expect(stages(done).filter((phase) => phase === "pr")).toHaveLength(1);
    });
  });

  test("a build from before the rules finishes under its own", async () => {
    const repo = repository();
    repo.outcomes.set("src/app.test.ts", "unclear");
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.phase === "building");
      await mutateStored(build.storage, build.id, (value) => {
        delete value.testRules;
      });
      const done = await build.until(complete);
      expect(done.changeTests!.rules).toBeUndefined();
      expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
    });
  });
});

describe("accepting a check", () => {
  test("the build goes on once the user accepted everything that blocks it", async () => {
    const repo = repository(["src/app.test.ts", "src/other.test.ts"]);
    repo.outcomes.set("src/app.test.ts", "failed");
    repo.outcomes.set("src/other.test.ts", "failed");
    await withNewOrderBuild(repo, async (build) => {
      let stopped = await build.until(paused);
      const id = item(stopped, "src/app.test.ts").id;
      await expect(build.service.acceptTest(build.id, id, "  ")).rejects.toThrow("Say why");
      await expect(build.service.acceptTest(build.id, "t99", "Known.")).rejects.toThrow(
        "nothing to accept",
      );
      stopped = await build.service.acceptTest(build.id, id, "Known on this machine.");
      expect(stopped.phase).toBe("paused");
      expect(item(stopped, "src/app.test.ts").accepted).toMatchObject({
        reason: "Known on this machine.",
        headRef: commit("a"),
      });
      await build.service.acceptTest(build.id, item(stopped, "src/other.test.ts").id, "Same.");
      const done = await build.until(complete);
      expect(stages(done)).toEqual(["build", "review", "rework", "verify", "pr"]);
      expect(prompt(build, "pr")).toContain("Accepted by the user on");
      expect(prompt(build, "pr")).toContain("Known on this machine.");
      expect(prompt(build, "verify")).toContain("acceptedByUser");
    });
  });

  test("nothing can be accepted while the build runs", async () => {
    const repo = repository();
    repo.holdRuns = true;
    await withNewOrderBuild(repo, async (build) => {
      const running = await build.until((value) => value.validationRun !== undefined);
      await expect(
        build.service.acceptTest(build.id, item(running, "src/app.test.ts").id, "No."),
      ).rejects.toThrow("only while the build is stopped at Test");
    });
  });

  test("a handed-over list cannot carry an acceptance", async () => {
    const repo = repository();
    const accepted = {
      reason: "Fine.",
      acceptedAt: new Date().toISOString(),
      headRef: commit("a"),
    };
    const list = testList(["src/app.test.ts"]);
    repo.handovers = [
      {
        list: { ...list, tests: list.tests.map((entry) => ({ ...entry, accepted })) },
        commit: commit("a"),
      },
    ];
    repo.outcomes.set("src/app.test.ts", "failed");
    await withNewOrderBuild(repo, async (build) => {
      const stopped = await build.until(paused);
      expect(item(stopped, "src/app.test.ts").accepted).toBeUndefined();
    });
  });
});
