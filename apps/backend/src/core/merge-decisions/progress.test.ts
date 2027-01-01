import { expect, test } from "bun:test";
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { checkProgress } from "./progress.js";
import type { MergeCheckRecord } from "./record.js";

const EARLY = "2026-12-26T10:00:00.000Z";
const LATE = "2026-12-26T10:05:00.000Z";

/** A check whose commands all run, each since the time given for it. */
function running(commands: Array<[target: string, startedAt: string | undefined]>) {
  const results = commands.map(([target, startedAt]) => ({
    id: `command-${target}`,
    status: "running",
    ...(startedAt ? { startedAt } : {}),
  })) as unknown as ReviewValidationResult[];
  return checkProgress({
    runIds: ["run"],
    validationRun: { id: "run", status: "running", results } as unknown as ReviewValidationRun,
    tests: {
      items: commands.map(([target]) => ({
        id: target,
        target,
        kind: "file",
        status: "pending",
        runId: "run",
        commandId: `command-${target}`,
      })) as unknown as ChangeTestItem[],
    } as unknown as MergeCheckRecord["tests"],
  });
}

test.each([
  ["no start time", undefined],
  ["an unreadable start time", "soon"],
])("a command with %s never hides the one that runs longest", (_name, startedAt) => {
  const undated: [string, string | undefined] = ["undated.test.ts", startedAt];
  const early: [string, string] = ["early.test.ts", EARLY];
  const late: [string, string] = ["late.test.ts", LATE];
  for (const order of [
    [undated, early, late],
    [late, early, undated],
    [early, undated, late],
  ]) {
    expect(running(order)).toMatchObject({
      running: 3,
      now: { name: "early.test.ts", since: EARLY },
    });
  }
});

test("a command without a start time is named when nothing else runs", () => {
  expect(running([["undated.test.ts", undefined]])?.now).toEqual({ name: "undated.test.ts" });
});

test("times in different zones are compared as times", () => {
  // 10:00 in UTC, written with a later clock reading.
  expect(
    running([
      ["late.test.ts", "2026-12-26T10:05:00.000Z"],
      ["early.test.ts", "2026-12-26T12:00:00.000+02:00"],
    ])?.now?.name,
  ).toBe("early.test.ts");
});
