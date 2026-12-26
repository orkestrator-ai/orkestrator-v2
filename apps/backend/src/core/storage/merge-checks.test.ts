import { expect, test } from "bun:test";
import type { MergeCheckRecord } from "../merge-decisions/record.js";
import { finishedTests, PR_URL, sha, testItem } from "../merge-decisions/merge-test-support.js";
import { withTemporaryStorage } from "./test-support.js";

function check(id: string, change: Partial<MergeCheckRecord> = {}): MergeCheckRecord {
  return {
    version: 1,
    id,
    environmentId: "env-1",
    projectId: "project",
    prUrl: PR_URL,
    targetBranch: "main",
    basis: "build-pipeline:pipeline-1",
    status: "running",
    headSha: sha("a"),
    updateTarget: false,
    round: 1,
    tests: finishedTests([testItem("src/app.test.ts")]),
    withoutList: "No agent takes part.",
    settled: [],
    passOnTarget: [],
    errors: 0,
    startedAt: "2026-12-26T10:00:00.000Z",
    updatedAt: "2026-12-26T10:00:00.000Z",
    ...change,
  };
}

test("a running check is shared, and a replaced or finished one cannot be written again", async () => {
  await withTemporaryStorage(async (storage) => {
    const { mergeChecks } = storage;
    expect(mergeChecks.createMergeCheck(check("one"))).toBe(true);
    expect(mergeChecks.createMergeCheck(check("two"))).toBe(false);
    expect(
      mergeChecks.saveMergeCheck(check("one", { status: "finished", outcome: "passed" })),
    ).toBe(true);
    expect(mergeChecks.saveMergeCheck(check("one"))).toBe(false);
    expect(mergeChecks.createMergeCheck(check("two"))).toBe(true);
    expect(mergeChecks.saveMergeCheck(check("one"))).toBe(false);
    expect(mergeChecks.getMergeCheck("env-1")).toEqual(check("two"));
    // A check for the environment's next pull request does not wait for the old one.
    const next = check("three", { prUrl: `${PR_URL}1` });
    expect(mergeChecks.createMergeCheck(next)).toBe(true);
    expect(await mergeChecks.listMergeChecks()).toEqual([next]);
    mergeChecks.deleteMergeCheck("env-1", "two");
    expect(mergeChecks.getMergeCheck("env-1")).not.toBeNull();
    mergeChecks.deleteMergeCheck("env-1");
    expect(mergeChecks.getMergeCheck("env-1")).toBeNull();
  });
});
