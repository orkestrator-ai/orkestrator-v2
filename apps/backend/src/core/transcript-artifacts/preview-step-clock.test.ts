/**
 * The step clock without a browser: what counts against a step's limit, and
 * that only the whole limit ends a page that neither answers nor computes.
 * Every wait here is a lower bound, so a busy host only makes the cases slower.
 */
import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";

import { StepEnded, runWithinStep, type StepEndReason } from "./preview-step-clock.js";

/** Long enough that reaching it means the limit under test never ended the step. */
const NEVER_MS = 60_000;

/** A page whose answers the test holds back, and the processor time it reports. */
function fakePage() {
  const state = { answers: true, seconds: 0, beats: 0 };
  const waiting: Array<() => void> = [];
  const page = {
    evaluate: () => {
      state.beats += 1;
      if (state.answers) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => waiting.push(() => resolve(true)));
    },
  } as unknown as Page;
  return {
    page,
    state,
    seconds: async () => new Map([[1, state.seconds]]),
    resume: () => {
      state.answers = true;
      for (const answer of waiting.splice(0)) answer();
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => undefined);

async function reasonOf(run: Promise<unknown>): Promise<StepEndReason | "finished"> {
  try {
    await run;
    return "finished";
  } catch (error) {
    if (error instanceof StepEnded) return error.reason;
    throw error;
  }
}

describe("probe step clock", () => {
  test("a page that answers while the step never completes uses up the limit", async () => {
    const { page, seconds } = fakePage();
    const run = runWithinStep(page, { limitMs: 200, hardMs: NEVER_MS, seconds }, never);
    expect(await reasonOf(run)).toBe("unfinished");
  });

  test("a stall longer than the limit is not charged to the step", async () => {
    const fake = fakePage();
    fake.state.answers = false;
    const run = runWithinStep(
      fake.page,
      { limitMs: 200, hardMs: NEVER_MS, seconds: fake.seconds },
      async () => {
        await sleep(900);
        fake.resume();
        return "done";
      },
    );
    expect(await run).toBe("done");
  });

  test("a page whose own script keeps the processor uses up the limit", async () => {
    const fake = fakePage();
    fake.state.answers = false;
    const seconds = async () => {
      fake.state.seconds += 0.15;
      return new Map([[1, fake.state.seconds]]);
    };
    const run = runWithinStep(fake.page, { limitMs: 200, hardMs: NEVER_MS, seconds }, never);
    expect(await reasonOf(run)).toBe("page-busy");
  });

  test("work done while the page answers is not charged to a later stall", async () => {
    const fake = fakePage();
    let readings = 0;
    const seconds = async () => {
      readings += 1;
      return new Map([[1, fake.state.seconds]]);
    };
    const stallForTwoReadings = async () => {
      const from = readings;
      fake.state.answers = false;
      while (readings < from + 2) await sleep(5);
      fake.resume();
    };
    const limits = { limitMs: 20_000, hardMs: NEVER_MS, seconds };
    const run = runWithinStep(fake.page, limits, async () => {
      await stallForTwoReadings();
      const beats = fake.state.beats;
      while (fake.state.beats < beats + 2) await sleep(5);
      // More than the whole limit, while every beat is answered.
      fake.state.seconds += 30;
      await stallForTwoReadings();
      return "done";
    });
    expect(await run).toBe("done");
  });

  test.each([
    ["spends no processor time", async () => new Map([[1, 4]])],
    ["has no processor time reported", async () => null],
  ])("a silent page that %s ends only with the whole limit", async (_name, seconds) => {
    const fake = fakePage();
    fake.state.answers = false;
    const started = Date.now();
    const run = runWithinStep(fake.page, { limitMs: 100, hardMs: 800, seconds }, never);
    expect(await reasonOf(run)).toBe("out-of-time");
    // Timers may fire a millisecond early against the wall clock.
    expect(Date.now() - started).toBeGreaterThanOrEqual(795);
  });

  test("an ended step aborts its action, and a finished one stops asking the page", async () => {
    const fake = fakePage();
    let signal: AbortSignal | undefined;
    const ended = runWithinStep(
      fake.page,
      { limitMs: 100, hardMs: NEVER_MS, seconds: fake.seconds },
      (given) => {
        signal = given;
        return never();
      },
    );
    expect(await reasonOf(ended)).toBe("unfinished");
    expect(signal?.aborted).toBe(true);

    const limits = { limitMs: NEVER_MS, hardMs: NEVER_MS, seconds: fake.seconds };
    expect(await runWithinStep(fake.page, limits, async () => 7)).toBe(7);
    const beats = fake.state.beats;
    // Four beat intervals in which a loop that was not stopped would ask again.
    const beatsAfterQuiet = async () => {
      await sleep(200);
      return fake.state.beats;
    };
    expect(await beatsAfterQuiet()).toBe(beats);
  });

  test("the step's own failure is passed on unchanged", async () => {
    const { page, seconds } = fakePage();
    const failure = new Error("the control rejected the value");
    const run = runWithinStep(page, { limitMs: 5_000, hardMs: NEVER_MS, seconds }, async () => {
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
  });
});
