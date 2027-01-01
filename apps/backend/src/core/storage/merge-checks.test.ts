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
    evidence: "results-1",
    origin: { kind: "auto-merge", enabledAt: "2026-12-26T09:00:00.000Z" },
    status: "running",
    headSha: sha("a"),
    updateTarget: false,
    round: 1,
    tests: finishedTests([testItem("src/app.test.ts")]),
    withoutList: "No agent takes part.",
    knownGaps: [],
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

test("newer results, or a new commit during a hold, replace a running check", async () => {
  await withTemporaryStorage(async ({ mergeChecks }) => {
    const hold = { reason: "Busy.", count: 1, until: "2026-12-26T10:05:00.000Z" };
    mergeChecks.createMergeCheck(check("one"));
    expect(mergeChecks.createMergeCheck(check("two", { headSha: sha("b") }))).toBe(false);
    expect(mergeChecks.createMergeCheck(check("two", { evidence: "results-2" }))).toBe(true);
    const held = check("two", { evidence: "results-2", hold, mergedFrom: sha("d") });
    mergeChecks.saveMergeCheck(held);
    expect(mergeChecks.getMergeCheck("env-1")).toEqual(held);
    for (const headSha of [sha("a"), sha("d")])
      expect(mergeChecks.createMergeCheck(check("three", { evidence: "results-2", headSha }))).toBe(
        false,
      );
    expect(
      mergeChecks.createMergeCheck(check("three", { evidence: "results-2", headSha: sha("b") })),
    ).toBe(true);
  });
});

test("a check without a valid request is not read, so it writes nothing", async () => {
  await withTemporaryStorage(async ({ mergeChecks }) => {
    for (const origin of [undefined, { kind: "auto-merge" }, { kind: "someone" }]) {
      mergeChecks.createMergeCheck(check("one", { origin } as never));
      expect(mergeChecks.getMergeCheck("env-1")).toBeNull();
    }
  });
});

test("the pull request's own branch is kept with its check, and only as text", async () => {
  await withTemporaryStorage(async ({ mergeChecks }) => {
    const onAnother = check("one", { headBranch: "feature" });
    mergeChecks.createMergeCheck(onAnother);
    expect(mergeChecks.getMergeCheck("env-1")).toEqual(onAnother);
    mergeChecks.deleteMergeCheck("env-1");
    mergeChecks.createMergeCheck(check("two", { headBranch: 7 } as never));
    expect(mergeChecks.getMergeCheck("env-1")).toBeNull();
  });
});
