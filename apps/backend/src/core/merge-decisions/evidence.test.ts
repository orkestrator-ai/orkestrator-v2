import { describe, expect, test } from "bun:test";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import { cleanReview } from "../build-pipeline/service-test-support.js";
import { reviewWithFinding } from "../build-pipeline/test-step-test-support.js";
import { interactiveAddressFindingsAutoPrSkipMessage } from "../review/index.js";
import { review } from "../work-history/test-support.js";
import {
  buildPipelineEvidence,
  mergeGapLine,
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

test("a build that has not ended gives its results only for a check it left failing", () => {
  const lint = testItem("npm run lint", { kind: "check", status: "failed", verdict: "related" });
  const evidence = (unrepaired: boolean) =>
    buildPipelineEvidence(
      buildPipelineRecord({
        phase: "creating-pr",
        changeTests: finishedTests([unrepaired ? { ...lint, unrepaired } : lint]),
      }),
    );
  expect(evidence(true)).toMatchObject({ status: "running", headSha: sha("a") });
  expect(evidence(true).tests).toBeDefined();
  expect(evidence(false)).not.toHaveProperty("headSha");
  expect(evidence(false)).not.toHaveProperty("tests");
});

test("a build whose pull request step alone failed keeps the results it had", () => {
  const stoppedIn = (phase: "creating-pr" | "resolving-conflicts" | "reviewing", change = {}) =>
    buildPipelineEvidence(
      buildPipelineRecord({
        phase: "failed",
        failureContext: { phase, kind: "stage-transition" },
        ...change,
      }),
    );
  expect(stoppedIn("creating-pr")).toEqual(buildPipelineEvidence(buildPipelineRecord()));
  for (const other of [
    stoppedIn("reviewing"),
    stoppedIn("resolving-conflicts"),
    stoppedIn("creating-pr", { cancelledAt: "2026-12-01T00:00:00.000Z" }),
    // It only pushes the branch: when that failed, nothing was delivered.
    stoppedIn("creating-pr", { delivery: { policy: "push-no-pr" } }),
  ])
    expect(other.status).toBe("failed");
  // While it waits there it can still go on, so it has not ended.
  expect(
    buildPipelineEvidence(buildPipelineRecord({ phase: "paused", pausedFromPhase: "creating-pr" })),
  ).toMatchObject({ status: "running" });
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

  test("says that the machine had no room for the tests, and does not count", () => {
    const at = "2026-12-26T10:00:00.000Z";
    const capacityStop = { reason: "No room.", at, retryAt: at };
    const waiting = { ...tests, status: "listed" as const, capacityStop };
    const reason = expect.stringContaining("the machine had no room for them");
    expect(
      evidence({ phase: "preparing", testing: { ...testing, active: true, tests: waiting } }),
    ).toMatchObject({ status: "running", reason });
    expect(
      buildPipelineEvidence(
        buildPipelineRecord({ phase: "preparing-package", changeTests: waiting }),
      ),
    ).toMatchObject({ status: "running", reason });
  });

  test.each([
    ["runner-lost", "their runner was lost before they could start. They are queued"],
    ["queue-broken", "the machine's test queue did not answer. They are queued again"],
    ["not-started", "they could not start. They are queued again"],
  ] as const)("names another cause than a full machine: %s", (cause, because) => {
    const at = "2026-12-26T10:00:00.000Z";
    const capacityStop = { reason: "It did not run.", at, retryAt: at, cause };
    const waiting = { ...tests, status: "listed" as const, capacityStop };
    const reasons = [
      evidence({ phase: "preparing", testing: { ...testing, active: true, tests: waiting } }),
      buildPipelineEvidence(
        buildPipelineRecord({ phase: "preparing-package", changeTests: waiting }),
      ),
    ].map((found) => found?.reason);
    expect(reasons).toHaveLength(2);
    for (const reason of reasons) {
      expect(reason).toContain(`have not run: ${because}`);
      expect(reason).not.toContain("no room");
    }
  });

  test("blocked only by entries without a result counts, and they are gaps", () => {
    const withItem = (status: "unfinished" | "pending", change = {}) => ({
      ...testing,
      tests: finishedTests([testItem("a.test.ts"), testItem("b.test.ts", { status })], change),
      outcome: "blocked" as const,
    });
    const gap = evidence({ phase: "ready", testing: withItem("unfinished") })!;
    expect(gap).toMatchObject({ status: "passed", headSha: sha("a") });
    expect(mergeGapLine(gap.tests, 300)).toBe(
      "Tests need a look: `b.test.ts` (It gave no result).",
    );
    // A run someone stopped, and a list nobody could run, are no results at all.
    expect(evidence({ phase: "ready", testing: withItem("pending") })).toMatchObject({
      status: "failed",
    });
    expect(
      evidence({ phase: "ready", testing: withItem("unfinished", { listProblem: "Empty." }) }),
    ).toMatchObject({ status: "failed" });
  });

  test("under the rules for required checks its own outcome counts", () => {
    const strict = (outcome: "passed" | "blocked", change = {}) =>
      evidence({
        phase: "ready",
        testing: {
          ...testing,
          tests: finishedTests([testItem("b.test.ts", { status: "unfinished", ...change })], {
            rules: "required",
          }),
          outcome,
        },
      });
    // Gaps never block a review there, so whatever did is no gap.
    expect(strict("blocked")).toMatchObject({ status: "failed" });
    const passed = strict("passed", { gap: "No browser." })!;
    expect(passed).toMatchObject({ status: "passed", headSha: sha("a") });
    expect(mergeGapLine(passed.tests, 300)).toBe("Tests need a look: `b.test.ts` (No browser).");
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

test("a merge check learns what the build's ticket asks to run, and whether outsiders wrote it", () => {
  const checks = (change: Parameters<typeof buildPipelineRecord>[0]) =>
    buildPipelineEvidence(
      buildPipelineRecord({
        taskSnapshot: {
          title: "Build it",
          description: "## Checks\n\n- `bun run e2e`",
          acceptanceCriteria: "",
          comments: [],
          images: [],
        },
        changeTests: finishedTests([testItem("a.test.ts")], { rules: "required" }),
        ...change,
      }),
    ).ticketChecks;
  expect(checks({})).toEqual({ commands: ["bun run e2e"], refused: [], notRunnable: [] });
  expect(
    checks({ source: { type: "linear", issueId: "issue-1", issueIdentifier: "ENG-1" } }),
  ).toMatchObject({ commands: ["bun run e2e"], external: true });
  // The sentence its step quoted from the ticket goes along, for the check before a merge.
  const asked = finishedTests([testItem("a.test.ts")], {
    rules: "required",
    submission: {
      tests: [],
      checks: [],
      testFilesCommand: null,
      fullSuiteCommand: "all",
      fullSuiteRequest: "`bun run e2e`",
      notCovered: [],
      noTestsReason: null,
    },
  });
  expect(checks({ changeTests: asked })?.quoted).toEqual([
    { text: "`bun run e2e`", passages: [{ text: "- `bun run e2e`" }] },
  ]);
  // A list from before those rules never read its ticket.
  expect(checks({ changeTests: finishedTests([testItem("a.test.ts")]) })).toBeUndefined();
});

describe("test gaps", () => {
  const unfinished = testItem("b.test.ts", { status: "unfinished" });

  test("are the recorded ones", () => {
    const strict = (item: typeof unfinished, change = {}) =>
      mergeGapLine(finishedTests([item], { rules: "required", ...change }), 300);
    expect(mergeGapLine(undefined, 300)).toBeUndefined();
    expect(strict({ ...unfinished, gap: "No browser." })).toBe(
      "Tests need a look: `b.test.ts` (No browser).",
    );
    expect(strict(testItem("a.test.ts"), { listGap: "No step named a test." })).toBe(
      "Tests need a look: No step named a test.",
    );
    // What a list only notes as left out is no gap.
    expect(strict(testItem("a.test.ts"), { notCovered: ["The installer."] })).toBeUndefined();
  });

  test("of an older list are read by the same rules, and its record stays as it is", () => {
    const tests = finishedTests([
      unfinished,
      testItem("c.test.ts", { status: "failed", verdict: "related" }),
    ]);
    const before = structuredClone(tests);
    expect(mergeGapLine(tests, 300)).toBe("Tests need a look: `b.test.ts` (It gave no result).");
    expect(tests).toEqual(before);
  });
});
