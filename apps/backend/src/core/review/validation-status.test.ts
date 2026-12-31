import { describe, expect, test } from "bun:test";
import {
  isReviewValidationRun,
  REVIEW_VALIDATION_WORKER_LOST,
  newReviewValidationRun,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import {
  askValidationRun,
  forgetUnread,
  isUnreadMessage,
  MAX_UNREAD_TRIES,
  unreadPauseMessage,
  unreadPauseMs,
  VALIDATION_IDENTITY_CHANGED,
  VALIDATION_STATE_MISSING,
  ValidationRunEndedError,
  ValidationUnreadError,
  type ValidationQuestion,
} from "./validation-status.js";
import { lostWorkerNote } from "./validation-worker-ends.js";

const MINUTE = 60_000;
const planned = (): ReviewValidationRun => ({
  ...newReviewValidationRun("review-validation-1", {
    headRef: "a".repeat(40),
    commands: [],
    limitations: ["None"],
  }),
  status: "running",
});

/** An environment whose answers a test scripts, on a clock of its own. */
function host() {
  const state = {
    at: Date.parse("2026-12-31T09:05:00.000Z"),
    run: planned(),
    sent: 0,
    fails: undefined as Error | undefined,
    environment: { status: "running" } as Awaited<ReturnType<ValidationQuestion["environment"]>>,
  };
  const ask = async (more: Partial<ValidationQuestion> = {}) => {
    state.run = await askValidationRun({
      run: state.run,
      request: "status",
      send: async () => {
        state.sent += 1;
        if (state.fails) throw state.fails;
        return { ...state.run, status: "completed" };
      },
      environment: async () => state.environment,
      now: () => state.at,
      ...more,
    });
    return state.run;
  };
  return { state, ask };
}

/** Asks until the limit ends it, and says how long the pauses were together. */
async function untilLimit({ state, ask }: ReturnType<typeof host>) {
  const from = state.at;
  for (;;) {
    try {
      const run = await ask();
      state.at += unreadPauseMs(run, state.at);
    } catch (error) {
      if (!(error instanceof ValidationUnreadError)) throw error;
      return { error, waited: state.at - from };
    }
  }
}

describe("a request about a run that gets no answer", () => {
  test("is made again after a growing pause, and an answer forgets the count", async () => {
    const { state, ask } = host();
    state.fails = new Error("docker timed out after 20000ms");
    const pauses: number[] = [];
    for (let count = 0; count < 6; count += 1) {
      const run = await ask();
      expect(run.status).toBe("running");
      expect(isReviewValidationRun(JSON.parse(JSON.stringify(run)))).toBe(true);
      pauses.push(unreadPauseMs(run, state.at));
      state.at += pauses.at(-1)!;
    }
    expect(pauses).toEqual([5_000, 10_000, 20_000, 40_000, MINUTE, MINUTE]);
    state.fails = undefined;
    const answered = await ask();
    expect(answered.status).toBe("completed");
    expect(answered.unread).toBeUndefined();
  });

  test("is not repeated during the pause, and leaves the run as it is", async () => {
    const { state, ask } = host();
    state.fails = new Error("timed out");
    const paused = await ask();
    state.at += 4_999;
    expect(await ask()).toBe(paused);
    expect(state.sent).toBe(1);
    state.at += 1;
    await ask();
    expect(state.sent).toBe(2);
  });

  test("does not wait longer because the clock was set back", async () => {
    const { state, ask } = host();
    state.fails = new Error("timed out");
    await ask();
    state.at -= 24 * 60 * MINUTE;
    await ask();
    expect(state.sent).toBe(2);
  });

  test("ends at the limit, within the stated time, naming what could not be read", async () => {
    const world = host();
    world.state.fails = new Error("docker timed out");
    const { error, waited } = await untilLimit(world);
    expect(world.state.sent).toBe(MAX_UNREAD_TRIES);
    expect(waited).toBeGreaterThan(20 * MINUTE);
    expect(waited).toBeLessThanOrEqual(27 * MINUTE);
    expect(error.message).toContain("status of the tests");
    expect(error.message).toContain("docker timed out");
    expect(isUnreadMessage(error.message)).toBe(true);
    // A merge check and a graph node have no Resume; what pauses adds it.
    expect(error.message).not.toContain("Resume");
    expect(unreadPauseMessage(error.message)).toContain("Resume to ask again");
    expect(isUnreadMessage(unreadPauseMessage(error.message))).toBe(true);
    expect(error.run).toMatchObject({ status: "running", unread: { exhausted: true } });

    // Resumed, it has the whole limit again.
    world.state.run = error.run;
    forgetUnread(world.state.run);
    expect((await world.ask()).unread).toMatchObject({ tries: 1 });
  });

  test("counts nothing while the machine sleeps", async () => {
    const { state, ask } = host();
    state.fails = new Error("timed out");
    await ask();
    state.at += 10 * 60 * MINUTE;
    expect((await ask()).unread).toMatchObject({ tries: 2 });
  });
});

describe("what proves that a run is over ends it at once", () => {
  test.each([
    ["deleted", null],
    ["being deleted", { status: "running", deletionRequestedAt: "2026-12-31T09:00:00.000Z" }],
    ["stopped", { status: "stopped" }],
    ["stopped", { status: "stopping" }],
  ])("an environment that is %s", async (word, environment) => {
    const { state, ask } = host();
    state.fails = new Error("timed out");
    state.environment = environment;
    const error = await ask().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationRunEndedError);
    expect((error as Error).message).toContain(word);
  });

  test("also during a pause, without another request", async () => {
    const { state, ask } = host();
    state.fails = new Error("timed out");
    await ask();
    state.environment = null;
    await expect(ask()).rejects.toBeInstanceOf(ValidationRunEndedError);
    expect(state.sent).toBe(1);
  });

  test.each([
    `${VALIDATION_IDENTITY_CHANGED}. Validation control failed`,
    `${VALIDATION_STATE_MISSING}. Validation control failed`,
    `${REVIEW_VALIDATION_WORKER_LOST}${lostWorkerNote(1, true)}. Validation control failed`,
    REVIEW_VALIDATION_WORKER_LOST,
  ])("the answer %s", async (message) => {
    const { state, ask } = host();
    state.fails = new Error(message);
    await expect(ask()).rejects.toThrow(message);
  });

  test("but not a worker that is only silent, nor an environment that cannot be looked up", async () => {
    const { state, ask } = host();
    state.fails = new Error(`${REVIEW_VALIDATION_WORKER_LOST}${lostWorkerNote(1, false)}. Failed`);
    const run = await ask({
      environment: async () => {
        throw new Error("The store is busy");
      },
    });
    expect(run.unread).toMatchObject({ tries: 1 });
  });

  test("errors the caller handles reach it as they are", async () => {
    const { state, ask } = host();
    state.fails = new Error("mine");
    state.environment = null;
    await expect(ask({ handles: () => true })).rejects.toBe(state.fails);
  });
});
