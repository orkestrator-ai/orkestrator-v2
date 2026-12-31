/** A build whose environment does not say how the tests are doing, in both test orders. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { newReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { buildPipelineStatus } from "../coordinator/build-pipeline-status.js";
import { MAX_UNREAD_TRIES } from "../review/validation-status.js";
import { mutateStored, pipeline, startBuilding, withService } from "./service-test-support.js";
import { FakeRepository, testList, withNewOrderBuild } from "./test-step-test-support.js";

const TIMED_OUT = "Command timed out after 20000ms";

afterEach(() => {
  setSystemTime();
});

const skipPause = () => setSystemTime(new Date(Date.now() + 60_001));

async function untilStopped(pass: () => Promise<BuildPipeline>): Promise<BuildPipeline> {
  for (let count = 0; count <= MAX_UNREAD_TRIES; count += 1) {
    const current = await pass();
    if (current.phase !== "preparing-package") return current;
    skipPause();
  }
  throw new Error("The build never stopped asking");
}

describe("a build that tests after its fixes", () => {
  async function testing(
    run: (
      build: Parameters<Parameters<typeof withNewOrderBuild>[1]>[0],
      host: { down: string | undefined },
    ) => Promise<void>,
  ): Promise<void> {
    const repo = new FakeRepository();
    repo.handovers = [{ list: testList(["src/app.test.ts"]) }];
    repo.holdRuns = true;
    const host = { down: undefined as string | undefined };
    const answer = repo.intercept;
    repo.intercept = (command, args) => {
      if (host.down && command.endsWith("_review_validation")) throw new Error(host.down);
      return answer(command, args);
    };
    await withNewOrderBuild(repo, async (build) => {
      await build.until((value) => value.validationRun?.status === "running");
      await run(build, host);
    });
  }

  test("goes on after a status read without an answer", async () => {
    await testing(async (build, host) => {
      host.down = TIMED_OUT;
      expect(await build.pass()).toMatchObject({
        phase: "preparing-package",
        validationRun: { unread: { tries: 1 } },
      });
      host.down = undefined;
      build.repo.holdRuns = false;
      skipPause();
      const done = await build.until((value) => value.phase === "complete");
      expect(done.changeTests!.runs).toHaveLength(1);
    });
  });

  test("pauses at the limit, and Resume goes on with the same run", async () => {
    await testing(async (build, host) => {
      const before = await build.read();
      host.down = TIMED_OUT;
      const stopped = await untilStopped(build.pass);
      expect(stopped).toMatchObject({
        phase: "paused",
        pausedFromPhase: "preparing-package",
        pauseCause: "supervisor",
      });
      expect(stopped.error).toContain(TIMED_OUT);
      expect(stopped.error).toContain("Resume to ask again");
      expect(buildPipelineStatus(stopped, build.id)).toMatchObject({ state: "paused" });

      const ran = build.repo.ran.length;
      host.down = undefined;
      build.repo.holdRuns = false;
      const resumed = await build.service.resume(build.id);
      expect(resumed).toMatchObject({
        phase: "preparing-package",
        validationRun: { id: before.validationRun!.id },
      });
      expect(resumed.error).toBeUndefined();
      await build.until((value) => value.phase === "complete");
      expect(build.repo.ran).toHaveLength(ran);
    });
  });

  test("a second pause after a resume is news to the coordinator, with the same words", async () => {
    await testing(async (build, host) => {
      host.down = TIMED_OUT;
      const first = await untilStopped(build.pass);
      const key = buildPipelineStatus(first, build.id)!.key;
      expect(buildPipelineStatus(await build.read(), build.id)!.key).toBe(key);
      await build.service.resume(build.id);
      skipPause();
      const second = await untilStopped(build.pass);
      expect(second).toMatchObject({ phase: "paused", error: first.error });
      expect(second.validationRun!.id).toBe(first.validationRun!.id);
      expect(buildPipelineStatus(second, build.id)!.key).not.toBe(key);
    });
  });

  test("fails at once when its environment was stopped", async () => {
    await testing(async (build, host) => {
      host.down = TIMED_OUT;
      await build.storage.updateEnvironment("env-1", { status: "stopped" });
      const ended = await build.pass();
      expect(ended.phase).toBe("failed");
      expect(ended.error).toContain("environment was stopped");
    });
  });
});

describe("a build that tests before its review", () => {
  /** A build whose own agent's plan is running in the environment. */
  async function validating(
    run: (build: {
      service: Parameters<Parameters<typeof withService>[0]>[0];
      host: { down: string | undefined; calls: string[] };
      id: string;
      read(): Promise<BuildPipeline>;
      pass(): Promise<BuildPipeline>;
    }) => Promise<void>,
  ): Promise<void> {
    const host = { down: undefined as string | undefined, calls: [] as string[] };
    await withService(
      async (service, storage) => {
        const { started } = await startBuilding(service, storage);
        await mutateStored(storage, started.id, (snapshot) => {
          snapshot.phase = "preparing-package";
          snapshot.validationRun = {
            ...newReviewValidationRun("review-validation-1", {
              headRef: "1".repeat(40),
              commands: [],
              limitations: ["Fixture plan."],
            }),
            status: "running",
          };
        });
        await run({
          service,
          host,
          id: started.id,
          read: () => pipeline(storage, started.id),
          pass: async () => {
            await service.advanceNow(started.id);
            return pipeline(storage, started.id);
          },
        });
      },
      {
        completeEmptyValidation: true,
        intercept: (command) => {
          if (!command.endsWith("_review_validation")) return undefined;
          host.calls.push(command);
          if (host.down) throw new Error(host.down);
          return undefined;
        },
      },
    );
  }

  test("goes on after a failed read, and after a pause at the limit", async () => {
    await validating(async ({ service, host, id, pass }) => {
      host.down = TIMED_OUT;
      expect((await pass()).validationRun).toMatchObject({ unread: { tries: 1 } });
      const stopped = await untilStopped(pass);
      expect(stopped).toMatchObject({ phase: "paused", pauseCause: "supervisor" });
      expect(host.calls).not.toContain("cancel_review_validation");
      host.down = undefined;
      await service.resume(id);
      const next = await pass();
      expect(next.phase).toBe("reviewing");
      expect(next.validationRun).toMatchObject({ id: "review-validation-1", status: "completed" });
    });
  });

  test("a skip asks at once, and a pause that stopped the run is an ordinary one", async () => {
    await validating(async ({ service, host, id, pass }) => {
      host.down = TIMED_OUT;
      await pass();
      host.down = undefined;
      const paused = await service.pause(id);
      expect(paused).toMatchObject({ phase: "paused", pauseCause: "requested" });
      expect(paused.validationRun?.unread).toBeUndefined();
    });
    await validating(async ({ service, host, id, pass, read }) => {
      host.down = TIMED_OUT;
      await pass();
      host.down = undefined;
      await service.skipStep(id, "validation:review-validation-1");
      await pass();
      expect(host.calls.at(-1)).toBe("cancel_review_validation");
      expect((await read()).phase).not.toBe("paused");
    });
  });
});
