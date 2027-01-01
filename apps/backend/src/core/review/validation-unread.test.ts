/**
 * A Multi Review whose environment does not say how the tests are doing, in both
 * test orders: before the reviewers, and after the fixes.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  multiReviewPausedByUser,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import type {
  ReviewValidationPlan,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { commit, FakeRepository, testList } from "../build-pipeline/test-step-test-support.js";
import { multiReviewStatus } from "../coordinator/index.js";
import type { StorageService } from "../storage/service.js";
import { MultiReviewService } from "./service.js";
import {
  Provider,
  REVIEW_HEAD,
  stableReviewInvoker,
  waitUntil,
  withService,
} from "./service-test-support.js";
import { ENGINES, withTestedReview, type TestedReview } from "./test-step-test-support.js";
import { MAX_UNREAD_TRIES } from "./validation-status.js";

const TIMED_OUT = "Command timed out after 20000ms";
const MINUTE = 60_000;

afterEach(() => {
  setSystemTime();
});

/** Lets the pause before the next request pass. */
const skipPause = () => setSystemTime(new Date(Date.now() + MINUTE + 1));

/** The validation commands of one environment, which fail while `down`. */
function worker() {
  const state = {
    down: undefined as string | undefined,
    /** A start takes effect, but its answer is lost. */
    loseStart: false,
    /** Runs that really began, by id. */
    began: [] as string[],
    calls: [] as string[],
    ends: false,
  };
  const answer = (command: string, args: Record<string, unknown>): unknown => {
    const run = args.run as ReviewValidationRun;
    state.calls.push(command);
    if (state.down) throw new Error(state.down);
    if (command === "cancel_review_validation") return { ...run, status: "cancelled" };
    if (command === "start_review_validation") {
      // As the control program does: the state file is claimed once per run.
      if (!state.began.includes(run.id)) state.began.push(run.id);
      if (state.loseStart) {
        state.loseStart = false;
        throw new Error(TIMED_OUT);
      }
    }
    return state.ends
      ? {
          ...run,
          status: "completed",
          completedAt: new Date().toISOString(),
          results: run.results.map((result) => ({ ...result, status: "passed", exitCode: 0 })),
        }
      : { ...run, status: "running" };
  };
  return { state, answer };
}

interface EarlyReview {
  service: MultiReviewService;
  storage: StorageService;
  provider: Provider;
  host: ReturnType<typeof worker>["state"];
  id: string;
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  read(): Promise<MultiReviewWorkflow>;
  pass(): Promise<MultiReviewWorkflow>;
}

/** A review that runs its tests before the reviewers, up to its planned run. */
async function withEarlyReview(run: (review: EarlyReview) => Promise<void>): Promise<void> {
  const provider = new Provider();
  provider.statusValue = "running";
  provider.preparationResult = {
    headRef: REVIEW_HEAD,
    commands: [
      {
        id: "check",
        command: "bun run check",
        cwd: ".",
        dependsOn: [],
        resources: [],
        weight: 1,
        timeoutMs: 60_000,
      },
    ],
    limitations: [],
  } satisfies ReviewValidationPlan;
  const { state: host, answer } = worker();
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> =>
    command.endsWith("_review_validation")
      ? (answer(command, args) as T)
      : stableReviewInvoker<T>(command, args);
  await withService(
    "env-unread",
    provider,
    async ({ service, storage, start, snapshot }) => {
      const { id } = await start();
      const read = async () => (await snapshot(id))!;
      await waitUntil(async () => Boolean((await read()).activeRequest));
      provider.statusValue = "idle";
      await waitUntil(async () => {
        await service.advanceNow(id);
        return (await read()).validationRun !== undefined;
      });
      const pass = async () => {
        await service.advanceNow(id);
        return read();
      };
      await run({ service, storage, provider, host, id, invoke, read, pass });
    },
    { packageFlow: true, invoke },
  );
}

/** Passes until the limit has stopped the review. */
async function untilStopped(
  pass: () => Promise<MultiReviewWorkflow>,
): Promise<MultiReviewWorkflow> {
  for (let count = 0; count <= MAX_UNREAD_TRIES; count += 1) {
    const current = await pass();
    if (current.phase !== "preparing") return current;
    skipPause();
  }
  throw new Error("The review never stopped asking");
}

const running = (value: MultiReviewWorkflow) => value.validationRun?.status === "running";

describe("tests that run before the reviewers", () => {
  test("one status read without an answer does not end the review", async () => {
    await withEarlyReview(async ({ host, pass, read }) => {
      expect(running(await pass())).toBe(true);
      host.down = TIMED_OUT;
      const asked = await pass();
      expect(asked).toMatchObject({ phase: "preparing", validationRun: { unread: { tries: 1 } } });
      expect(asked.error).toBeUndefined();
      const calls = host.calls.length;
      await pass();
      expect(host.calls).toHaveLength(calls);

      host.down = undefined;
      host.ends = true;
      skipPause();
      await pass();
      const next = await read();
      expect(next.phase).toBe("reviewing");
      expect(next.validationRun?.unread).toBeUndefined();
      expect(next.validationRun?.results[0]).toMatchObject({ status: "passed" });
      expect(host.calls).not.toContain("cancel_review_validation");
    });
  });

  test("a start whose answer was lost starts no second run", async () => {
    await withEarlyReview(async ({ host, pass }) => {
      host.loseStart = true;
      const lost = await pass();
      expect(lost).toMatchObject({ phase: "preparing", validationRun: { status: "planned" } });
      skipPause();
      const found = await pass();
      expect(running(found)).toBe(true);
      expect(host.began).toEqual([lost.validationRun!.id]);
    });
  });

  test("at the limit the review can be resumed, and goes on with the same run", async () => {
    await withEarlyReview(async ({ service, storage, host, id, pass, read }) => {
      await pass();
      host.down = TIMED_OUT;
      const stopped = await untilStopped(pass);
      expect(stopped).toMatchObject({ phase: "paused", pausedStep: "prepare" });
      expect(stopped.error).toContain("status of the tests");
      expect(stopped.error).toContain("Resume to ask again");
      expect(stopped.error).toContain(TIMED_OUT);
      // The tests may still run, so nobody stopped them.
      expect(host.calls).not.toContain("cancel_review_validation");
      const environment = await storage.getEnvironment("env-unread");
      expect(environment?.agentActivitySources?.["multi-review"]?.state).not.toBe("working");
      const told = multiReviewStatus(stopped, id)!;
      expect(told).toMatchObject({ state: "paused", tone: "attention" });
      expect(told.details.join(" ")).toContain("Resume it with resume_multi_review");
      expect(told.tools).toContain(`resume_multi_review { "workflowId": "${id}" }`);
      const calls = host.calls.length;
      await pass();
      await pass();
      expect(host.calls).toHaveLength(calls);

      host.down = undefined;
      host.ends = true;
      // As a coordinator resumes it: nobody paused it by hand, so that is allowed.
      expect(multiReviewPausedByUser(stopped)).toBe(false);
      await service.resumeStep(id, "prepare", true);
      await waitUntil(async () => {
        return (await pass()).reviewPackage !== undefined;
      });
      const resumed = await read();
      expect(["paused", "failed"]).not.toContain(resumed.phase);
      expect(resumed.error).toBeUndefined();
      expect(host.began).toEqual([stopped.validationRun!.id]);
    });
  });

  test("a stop nobody answered up to the limit is still a stop after Resume", async () => {
    await withEarlyReview(async ({ service, host, id, pass }) => {
      const { validationRun } = await pass();
      host.down = TIMED_OUT;
      const before = host.calls.length;
      await service.stopValidation(id);
      const stopped = await untilStopped(pass);
      expect(stopped).toMatchObject({ phase: "paused", validationStopRequested: true });
      expect(stopped.error).toContain("to stop the tests");
      const asked = host.calls.slice(before);
      expect(new Set(asked)).toEqual(new Set(["cancel_review_validation"]));
      expect(asked).toHaveLength(MAX_UNREAD_TRIES);

      host.down = undefined;
      const calls = host.calls.length;
      await service.resumeStep(id, "prepare");
      await waitUntil(async () => (await pass()).reviewPackage !== undefined);
      expect(host.calls.slice(calls)).toEqual(["cancel_review_validation"]);
      expect(host.began).toEqual([validationRun!.id]);
    });
  });

  test("a review its user pauses stops its tests, also while it waits to ask again", async () => {
    await withEarlyReview(async ({ service, host, id, pass }) => {
      await pass();
      host.down = TIMED_OUT;
      await pass();
      host.down = undefined;
      const paused = await service.pauseStep(id, "prepare");
      expect(paused.phase).toBe("paused");
      expect(paused.error).toBeUndefined();
      expect(host.calls.at(-1)).toBe("cancel_review_validation");
      expect(multiReviewStatus(paused, id)).toBeNull();
    });
  });

  test("a person's Pause on a review that stopped by itself makes the pause theirs", async () => {
    await withEarlyReview(async ({ service, host, id, pass, read }) => {
      await pass();
      host.down = TIMED_OUT;
      expect(multiReviewPausedByUser(await untilStopped(pass))).toBe(false);
      host.down = undefined;
      expect(multiReviewPausedByUser(await service.pauseStep(id, "prepare"))).toBe(true);
      await expect(service.resumeStep(id, "prepare", true)).rejects.toThrow("user paused");
      expect(await read()).toMatchObject({ phase: "paused", pausedStep: "prepare" });
      expect((await service.resumeStep(id, "prepare")).phase).toBe("preparing");
    });
  });

  // Deleting one records the request first, and removes its reviews with it.
  test.each([
    ["is being deleted", { deletionRequestedAt: new Date(0).toISOString() }],
    ["was stopped", { status: "stopped" }],
  ])("an environment that %s ends the review at once, with that reason", async (how, change) => {
    await withEarlyReview(async ({ storage, host, pass }) => {
      await pass();
      host.down = TIMED_OUT;
      await storage.updateEnvironment("env-unread", change);
      const ended = await pass();
      expect(ended.phase).toBe("failed");
      expect(ended.error).toContain(`The environment ${how}`);
    });
  });

  test("a run that belongs to something else ends the review at once", async () => {
    await withEarlyReview(async ({ host, pass }) => {
      await pass();
      host.down = "Validation identity changed. Validation control failed";
      const ended = await pass();
      expect(ended.phase).toBe("failed");
      expect(ended.error).toContain("identity changed");
    });
  });

  test("a restart goes on counting from the saved state, and with the same run", async () => {
    await withEarlyReview(async ({ service, storage, provider, host, id, invoke, pass, read }) => {
      await pass();
      host.down = TIMED_OUT;
      await pass();
      skipPause();
      const before = await pass();
      expect(before.validationRun?.unread).toMatchObject({ tries: 2 });
      await service.shutdown();

      const restarted = new MultiReviewService(storage, invoke, {
        autoAdvance: false,
        provider: async () => provider,
      });
      try {
        await restarted.init();
        skipPause();
        await restarted.advanceNow(id);
        expect((await read()).validationRun?.unread).toMatchObject({ tries: 3 });
        host.down = undefined;
        host.ends = true;
        skipPause();
        await restarted.advanceNow(id);
        expect((await read()).phase).toBe("reviewing");
        expect(host.began).toEqual([before.validationRun!.id]);
      } finally {
        await restarted.shutdown();
      }
    });
  });
});

describe.each(ENGINES)("tests that run after the fixes (%s engine)", (engine) => {
  const FAST = "src/app.test.ts";

  /** A review in its Test step, with a running test and its reviewer's report. */
  async function testing(
    run: (review: TestedReview, host: { down: string | undefined }) => Promise<void>,
  ): Promise<void> {
    const repo = new FakeRepository();
    repo.handovers = [{ list: testList([FAST]) }, { list: testList([FAST]), commit: commit("b") }];
    repo.holdRuns = true;
    const host = { down: undefined as string | undefined };
    const answer = repo.intercept;
    repo.intercept = (command, args) => {
      if (host.down && command.endsWith("_review_validation")) throw new Error(host.down);
      return answer(command, args);
    };
    await withTestedReview(
      repo,
      async (review) => {
        await review.until((value) => value.testing?.active === true && running(value));
        await run(review, host);
      },
      { engine, findings: true, autoAddressFindings: true, autoPr: true },
    );
  }

  test("goes on after a failed read, with every report and result", async () => {
    await testing(async (review, host) => {
      const before = await review.read();
      host.down = TIMED_OUT;
      const asked = await review.pass();
      expect(asked).toMatchObject({ phase: "preparing", validationRun: { unread: { tries: 1 } } });
      host.down = undefined;
      review.repo.holdRuns = false;
      skipPause();
      const done = await review.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(done.consolidatedReport).toEqual(before.consolidatedReport!);
      expect(done.testing!.tests!.runs).toHaveLength(1);
      expect(review.prs).toHaveLength(1);
    });
  });

  test("stops at the limit, and Resume repeats neither reviewers nor tests", async () => {
    await testing(async (review, host) => {
      const before = await review.read();
      host.down = TIMED_OUT;
      const stopped = await untilStopped(review.pass);
      expect(stopped).toMatchObject({ phase: "paused", pausedStep: "prepare" });
      expect(stopped.error).toContain(TIMED_OUT);
      expect(stopped.validationRun?.id).toBe(before.validationRun!.id);
      expect(stopped.reviewers).toEqual(before.reviewers);
      expect(review.prs).toEqual([]);

      const ran = review.repo.ran.length;
      const fixes = review.fixes.length;
      host.down = undefined;
      review.repo.holdRuns = false;
      await review.service.resumeStep(review.id, "prepare");
      const done = await review.settle();
      expect(done.testing).toMatchObject({ outcome: "passed" });
      expect(done.consolidatedReport).toEqual(before.consolidatedReport!);
      expect(review.repo.ran).toHaveLength(ran);
      expect(review.fixes).toHaveLength(fixes);
      expect(review.prs).toHaveLength(1);
    });
  });

  test("ends promptly when its environment was stopped", async () => {
    await testing(async (review, host) => {
      host.down = TIMED_OUT;
      const { environmentId } = await review.read();
      await review.storage.updateEnvironment(environmentId, { status: "stopped" });
      const ended = await review.pass();
      expect(ended.phase).toBe("failed");
      expect(ended.error).toContain("environment was stopped");
    });
  });
});
