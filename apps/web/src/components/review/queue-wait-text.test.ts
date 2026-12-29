import { expect, test } from "bun:test";
import type {
  ReviewValidationQueueWait,
  ReviewValidationResult,
} from "@orkestrator/protocol/review-workflow";
import { clockText, queueWaitLines } from "./queue-wait-text";

const NOW = new Date(2026, 11, 26, 12, 0).getTime();
const result = (
  wait: Partial<ReviewValidationQueueWait>,
  status: ReviewValidationResult["status"] = "queued",
) =>
  ({
    status,
    queueWait: {
      kind: "slots",
      usedWorkers: 14,
      totalWorkers: 16,
      neededWorkers: 4,
      usedMemoryMiB: 6_144,
      totalMemoryMiB: 8_192,
      neededMemoryMiB: 2_560,
      holders: [],
      ...wait,
    },
  }) as ReviewValidationResult;

test("each kind of wait says what is missing", () => {
  const first = (wait: Partial<ReviewValidationQueueWait>) => queueWaitLines(result(wait), NOW)![0];
  expect(first({})).toBe(
    "Waits for room on this machine: 14 of 16 test slots are taken and it needs 4.",
  );
  expect(first({ kind: "memory" })).toBe(
    "Waits for memory: 6 GB of 8 GB is taken and it needs 2.5 GB.",
  );
  expect(first({ kind: "resource" })).toContain("only one command can use");
  expect(first({ kind: "turn" })).toContain("another command goes first");
});

test("names three holders and counts the rest", () => {
  const holders = ["one", "two", "three", "four"].map((name) => ({
    name,
    workers: name === "one" ? 1 : 4,
    commands: 1,
    since: NOW,
  }));
  const text = queueWaitLines(result({ holders, otherHolders: 2 }), NOW)![1];
  expect(text).toContain("one (1 slot, since ");
  expect(text).toContain("three (4 slots, since ");
  expect(text).not.toContain("four");
  expect(text).toEndWith("3 more.");
});

test("says when it starts by itself, never for a lock, and nothing once it runs", () => {
  const startsItselfAt = NOW + 5 * 60_000;
  expect(queueWaitLines(result({ startsItselfAt }), NOW)!.at(-1)).toContain(
    `starts by itself at ${clockText(startsItselfAt, NOW)}`,
  );
  expect(queueWaitLines(result({ kind: "resource", startsWhenRoom: true }), NOW)).toHaveLength(1);
  expect(queueWaitLines(result({}, "running"), NOW)).toBeUndefined();
});

test("a time on another day carries its date", () => {
  expect(clockText(NOW - 24 * 60 * 60_000, NOW)).toMatch(/25/);
});
