/** How long one run waits for a full machine in all. The clock is a fake. */
import { expect, test } from "bun:test";
import { createCapacityBudget } from "./capacity-budget.js";

const MINUTE = 60_000;
const LIMIT = 12 * 60 * MINUTE;

function budget(limitMs = LIMIT) {
  const clock = { at: 1_800_000_000_000 };
  return { clock, budget: createCapacityBudget({ limitMs, now: () => clock.at }) };
}

test("each command may wait for the whole limit until one has", () => {
  const { clock, budget: waits } = budget();
  const since = clock.at;
  clock.at += LIMIT - 1;
  expect(waits.isOver(since)).toBe(false);
  expect(waits.remainingMs()).toBe(LIMIT);
  clock.at += 1;
  expect(waits.isOver(since)).toBe(true);
  // A later one has its own.
  expect(waits.isOver(since + MINUTE)).toBe(false);
});

test("commands that ask one after the other share one more minute", () => {
  const { clock, budget: waits } = budget();
  waits.expire();
  const expiredAt = clock.at;
  for (let command = 0; command < 10; command += 1) {
    const since = clock.at;
    while (!waits.isOver(since)) clock.at += 100;
    // Giving up does not start another minute.
    waits.expire();
  }
  expect(clock.at - expiredAt).toBe(MINUTE);
});

test("a short limit is not made longer", () => {
  const { clock, budget: waits } = budget(2_000);
  waits.expire();
  clock.at += 2_000;
  expect(waits.isOver(clock.at)).toBe(true);
});

test("a cooperative runner that already waits stops with the rest", () => {
  const { clock, budget: waits } = budget();
  const waitingSince = clock.at;
  clock.at += 60 * MINUTE;
  expect(waits.isCooperativeOver(waitingSince, 60 * MINUTE)).toBe(false);
  waits.expire();
  clock.at += MINUTE - 1;
  expect(waits.isCooperativeOver(waitingSince, 61 * MINUTE)).toBe(false);
  clock.at += 1;
  expect(waits.isCooperativeOver(waitingSince, 61 * MINUTE)).toBe(true);
});

test("a cooperative runner with a group running is never cut off", () => {
  const { clock, budget: waits } = budget();
  waits.expire();
  clock.at += 3 * LIMIT;
  expect(waits.isCooperativeOver(undefined, 2 * LIMIT)).toBe(false);
  // Between two groups it gets a moment to take what is free.
  const waitingSince = clock.at;
  expect(waits.isCooperativeOver(waitingSince, 0)).toBe(false);
  clock.at += 5_000;
  expect(waits.isCooperativeOver(waitingSince, 5_000)).toBe(true);
});

test("a cooperative runner that starts later is told what is left", () => {
  const { clock, budget: waits } = budget();
  waits.expire();
  clock.at += 45_000;
  expect(waits.remainingMs()).toBe(15_000);
  clock.at += MINUTE;
  // Enough to ask once; zero would read as no limit at all.
  expect(waits.remainingMs()).toBe(1_000);
});
