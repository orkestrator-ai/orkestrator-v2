import { expect, test } from "bun:test";
import { isHostTestQueueWait, type HostTestQueueWait } from "./host-test-queue.js";
import { isReviewValidationRun, newReviewValidationRun } from "./review-validation.js";

const WAIT: HostTestQueueWait = {
  kind: "slots",
  usedWorkers: 16,
  totalWorkers: 16,
  neededWorkers: 1,
  usedMemoryMiB: 4_096,
  totalMemoryMiB: 32_768,
  neededMemoryMiB: 512,
  holders: [{ name: "feature", workers: 16, commands: 2, since: 1_000 }],
  startsItselfAt: 601_000,
};

const run = (result: Record<string, unknown>, timeoutMs = 60_000) => {
  const created = newReviewValidationRun("run-1", {
    headRef: "a".repeat(40),
    commands: [
      {
        id: "tests",
        command: "bun test",
        cwd: ".",
        dependsOn: [],
        resources: [],
        weight: 1,
        timeoutMs,
      },
    ],
    limitations: [],
  });
  return { ...created, results: created.results.map((entry) => ({ ...entry, ...result })) };
};

test("a wait names what is missing and who holds it, within bounds", () => {
  expect(isHostTestQueueWait(WAIT)).toBe(true);
  expect(isHostTestQueueWait({ ...WAIT, startsItselfAt: undefined, startsWhenRoom: true })).toBe(
    true,
  );
  for (const wrong of [
    { kind: "other" },
    { neededWorkers: -1 },
    { holders: [{ ...WAIT.holders[0], name: "" }] },
    { holders: Array.from({ length: 17 }, () => WAIT.holders[0]) },
    { startsWhenRoom: false },
  ]) {
    expect(isHostTestQueueWait({ ...WAIT, ...wrong })).toBe(false);
  }
});

test("a recorded run keeps the wait, and a command may run for up to twelve hours", () => {
  expect(isReviewValidationRun(run({ status: "queued", queueWait: WAIT }))).toBe(true);
  expect(isReviewValidationRun(run({ status: "queued", queueWait: { kind: "slots" } }))).toBe(
    false,
  );
  expect(isReviewValidationRun(run({ capacityWaitMs: -1 }))).toBe(false);
  expect(isReviewValidationRun(run({}, 12 * 60 * 60_000))).toBe(true);
  expect(isReviewValidationRun(run({}, 12 * 60 * 60_000 + 1))).toBe(false);
});
