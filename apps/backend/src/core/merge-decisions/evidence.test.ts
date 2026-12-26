import { describe, expect, test } from "bun:test";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import { cleanReview } from "../build-pipeline/service-test-support.js";
import { reviewWithFinding } from "../build-pipeline/test-step-test-support.js";
import { interactiveAddressFindingsAutoPrSkipMessage } from "../review/index.js";
import { review } from "../work-history/test-support.js";
import {
  buildPipelineEvidence,
  mergeTestGaps,
  multiReviewEvidence,
  readPipelineEvidence,
} from "./evidence.js";
import { buildPipelineRecord, finishedTests, PR_URL, sha, testItem } from "./merge-test-support.js";

const environment = { id: "env-1", projectId: "project", prUrl: PR_URL };
const read = (pipelines: unknown[], reviews: unknown[] = []) =>
  readPipelineEvidence(
    {
      listBuildPipelinesForEnvironment: async () => pipelines as never,
      listMultiReviewWorkflows: async () => reviews as never,
    },
    environment,
  );
const record = (snapshot: { id: string }) => ({
  id: snapshot.id,
  updatedAt: "2026-12-20T00:00:00.000Z",
  snapshot,
});

test("a complete build passed at the commit its Test step tested", () => {
  expect(buildPipelineEvidence(buildPipelineRecord())).toMatchObject({
    status: "passed",
    basis: "build-pipeline:pipeline-1",
    headSha: sha("a"),
  });
  expect(
    buildPipelineEvidence(
      buildPipelineRecord({ phase: "failed", cancelledAt: "2026-12-01T00:00:00.000Z" }),
    ),
  ).toMatchObject({ status: "failed", reason: expect.any(String) });
});

describe("a Multi Review", () => {
  const evidence = (change: Partial<MultiReviewWorkflow>) => multiReviewEvidence(review(change));
  const tests = finishedTests([testItem("src/app.test.ts")]);
  const testing = { order: "after-fixes" as const, startedAt: "2026-12-01T00:00:00.000Z", tests };
  const report = (value: StructuredReviewReport) => ({ consolidatedReport: value });

  test("counts once its tests passed, and not while it works or when they failed", () => {
    expect(
      evidence({ phase: "interactive", testing: { ...testing, outcome: "passed" } }),
    ).toMatchObject({ status: "passed", headSha: sha("a"), tests });
    const failing = finishedTests([testItem("src/app.test.ts", { status: "failed" })]);
    expect(
      evidence({
        phase: "interactive",
        testing: { ...testing, tests: failing, outcome: "blocked" },
      }),
    ).toMatchObject({ status: "failed" });
    expect(evidence({ phase: "reviewing" })).toMatchObject({ status: "running" });
    expect(evidence({ phase: "failed" })).toMatchObject({ status: "failed" });
  });

  test("blocked only by entries without a result counts, and they are gaps", () => {
    const withItem = (status: "unfinished" | "pending", change = {}) => ({
      ...testing,
      tests: finishedTests([testItem("a.test.ts"), testItem("b.test.ts", { status })], change),
      outcome: "blocked" as const,
    });
    const gap = evidence({ phase: "ready", testing: withItem("unfinished") })!;
    expect(gap).toMatchObject({ status: "passed", headSha: sha("a") });
    expect(mergeTestGaps(gap.tests)).toEqual(["`b.test.ts` gave no result."]);
    // A run someone stopped, and a list nobody could run, are no results at all.
    expect(evidence({ phase: "ready", testing: withItem("pending") })).toMatchObject({
      status: "failed",
    });
    expect(
      evidence({ phase: "ready", testing: withItem("unfinished", { listProblem: "Empty." }) }),
    ).toMatchObject({ status: "failed" });
  });

  test("findings that are still being fixed, or whose fix did not finish, hold the merge", () => {
    const session = (status: "running" | "idle" | "failed" | "cancelled") => ({
      sessionKey: "multi-review:review-1:interactive",
      providerSessionId: "provider",
      requestIds: ["request"],
      status,
      startedAt: "2026-12-01T00:00:00.000Z",
    });
    const interactive = (change: Partial<MultiReviewWorkflow>) =>
      evidence({ phase: "interactive", ...report(reviewWithFinding), ...change } as never);
    const status = (change: Record<string, unknown>) =>
      interactive(change as Partial<MultiReviewWorkflow>)?.status;
    expect(status({ addressPromptPending: true })).toBe("running");
    expect(status({ addressFindingsSession: session("running") })).toBe("running");
    expect(status({ testing: { ...testing, active: true } })).toBe("running");
    expect(status({ addressFindingsSession: session("failed") })).toBe("failed");
    expect(status({ addressFindingsSession: session("cancelled") })).toBe("failed");
    // The Test step starts once the turn ended well, so no outcome means it did not.
    expect(status({ addressFindingsSession: session("idle"), testing })).toBe("failed");
    const skipped = (message: string) => ({
      addressFindingsSession: session("idle"),
      autoPrLaunch: { state: "skipped", requestId: "pr", message },
    });
    expect(status(skipped(interactiveAddressFindingsAutoPrSkipMessage("interrupted")))).toBe(
      "failed",
    );
    expect(status(skipped("A pull request already exists."))).toBe("passed");
    expect(status({ addressFindingsSession: session("idle") })).toBe("passed");
  });

  test("findings nobody addressed hold the merge; a clean report does not", () => {
    expect(evidence({ phase: "ready", ...report(reviewWithFinding) })).toMatchObject({
      status: "failed",
      reason: "Its Multi Review has findings nobody addressed.",
    });
    expect(evidence({ phase: "ready", ...report(cleanReview) })).toMatchObject({
      status: "passed",
    });
  });

  test("a cancelled one says nothing", () => {
    expect(evidence({ phase: "cancelled" })).toBeNull();
  });
});

test("each run and commit of one workflow has its own fingerprint", () => {
  const of = (change: Parameters<typeof finishedTests>[1]) =>
    buildPipelineEvidence(
      buildPipelineRecord({ changeTests: finishedTests([testItem("a.test.ts")], change) }),
    ).fingerprint;
  const run = (runId: string) => ({
    runs: [{ runId, headRef: sha("a"), startedAt: "2026-12-01T00:00:00.000Z", items: 1 }],
  });
  const all = [of({}), of({ headRef: sha("b") }), of(run("one")), of(run("two"))];
  expect(new Set(all).size).toBe(4);
  expect(of(run("one"))).toBe(all[2]!);
});

describe("the newest work decides", () => {
  test("by when it started, and only for this pull request", async () => {
    const old = buildPipelineRecord({ id: "old", phase: "failed" });
    const newer = buildPipelineRecord({ id: "newer", createdAt: "2026-12-02T00:00:00.000Z" });
    const elsewhere = buildPipelineRecord({
      id: "elsewhere",
      createdAt: "2026-12-03T00:00:00.000Z",
      shippedPullRequestUrl: "https://github.com/acme/repo/pull/8",
    });
    expect(await read([old, elsewhere, newer].map(record))).toMatchObject({
      basis: "build-pipeline:newer",
      status: "passed",
    });
    expect(await read([record(elsewhere)])).toBeNull();
    expect(await read([])).toBeNull();
  });

  test("a record that cannot be read holds the merge instead of counting as untested", async () => {
    expect(await read([{ id: "broken", updatedAt: "2026-12-20", snapshot: {} }])).toMatchObject({
      status: "failed",
      reason: "The record of its build pipeline could not be read.",
    });
    expect(
      await read([], [{ id: "broken", updatedAt: "2026-12-20", snapshot: null }]),
    ).toMatchObject({
      status: "failed",
      reason: "The record of its Multi Review could not be read.",
    });
  });
});

test("gaps are what the list names as not covered and what gave no result, once each", () => {
  expect(mergeTestGaps(undefined)).toEqual([]);
  expect(
    mergeTestGaps(
      finishedTests([testItem("a.test.ts"), testItem("b.test.ts", { status: "unfinished" })], {
        notCovered: ["The installer.", "The installer."],
      }),
    ),
  ).toEqual(["`b.test.ts` gave no result.", "The installer."]);
});
