/**
 * What the pipeline already knows about an environment's pull request: which
 * build pipeline or Multi Review tested it last, how that ended and what its
 * tests gave. Read only; the workflows own their records.
 */
import {
  isActiveBuildPhase,
  isBuildPipeline,
  isCancelledBuildPipeline,
  testsRunAfterFixes,
  type BuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import {
  blockingChangeTestFailures,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import {
  isMultiReviewWorkflow,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { isReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import type { Environment } from "../models.js";
import { interactiveAddressFindingsAutoPrSkipMessage } from "../review/index.js";
import type { StorageService } from "../storage/index.js";

export interface PipelineEvidence {
  source: "build-pipeline" | "multi-review";
  /** `source:id`, which a merge check names as what it continues. */
  basis: string;
  status: "passed" | "running" | "failed";
  /** Why it is not passed, in one sentence. */
  reason?: string;
  /** The commit its results are for. */
  headSha?: string;
  tests?: ChangeTestState;
  /**
   * Which results these are: new for each commit and each run of the same
   * workflow, so a merge check never outlives the results it continued.
   */
  fingerprint: string;
  /** Why there may be no list from an agent, for the test list's check. */
  withoutList: string;
}

const COMMIT = /^[a-f0-9]{40}$/;
const commit = (value: unknown): string | undefined =>
  typeof value === "string" && COMMIT.test(value) ? value : undefined;
const packageHead = (reference: unknown): string | undefined =>
  isReviewPackageReference(reference) ? commit(reference.headRef) : undefined;

function fingerprint(
  headSha: string | undefined,
  tests: ChangeTestState | undefined,
  sealed: unknown,
): string {
  const run = tests?.runs.at(-1);
  const results = run
    ? `${run.runId}:${run.completedAt ?? ""}`
    : isReviewPackageReference(sealed)
      ? sealed.id
      : "none";
  return `${headSha ?? "unknown"}@${results}`;
}

const WITHOUT_LIST = "This is the check before a merge, which no agent takes part in.";

export function buildPipelineEvidence(pipeline: BuildPipeline): PipelineEvidence {
  const base = {
    source: "build-pipeline" as const,
    basis: `build-pipeline:${pipeline.id}`,
    fingerprint: "none",
    withoutList: WITHOUT_LIST,
  };
  if (pipeline.phase === "complete") {
    const afterFixes = testsRunAfterFixes(pipeline);
    const headSha = afterFixes
      ? commit(pipeline.changeTests?.headRef)
      : packageHead(pipeline.reviewPackage);
    return {
      ...base,
      status: "passed",
      fingerprint: fingerprint(headSha, pipeline.changeTests, pipeline.reviewPackage),
      ...(headSha ? { headSha } : {}),
      ...(pipeline.changeTests ? { tests: pipeline.changeTests } : {}),
    };
  }
  if (isActiveBuildPhase(pipeline.phase))
    return { ...base, status: "running", reason: "Its build pipeline is still working." };
  if (pipeline.phase === "paused")
    return { ...base, status: "running", reason: "Its build pipeline is paused." };
  return {
    ...base,
    status: "failed",
    reason: isCancelledBuildPipeline(pipeline)
      ? "Its build pipeline was cancelled."
      : "Its build pipeline did not end successfully.",
  };
}

const REVIEW_ENDED = new Set<MultiReviewWorkflow["phase"]>(["ready", "interactive", "completed"]);

/**
 * Whether the only thing left open is entries without a result. Those are gaps
 * for the merge report. A failure, a list nobody could run and a run a person
 * stopped (its entries are still queued) are not.
 */
function onlyGapsLeft(tests: ChangeTestState | undefined): tests is ChangeTestState {
  return (
    tests !== undefined &&
    unsettledChangeTests(tests).length > 0 &&
    tests.listProblem === undefined &&
    blockingChangeTestFailures(tests).length === 0 &&
    !tests.items.some((item) => item.status === "pending")
  );
}

/** Whether the turn that addresses the findings ended without finishing its work. */
function fixesDidNotFinish(review: MultiReviewWorkflow, clean: boolean): boolean {
  const { addressFindingsSession: session, autoPrLaunch, testing } = review;
  if (session?.status === "failed" || session?.status === "cancelled") return true;
  // Its Test step starts once the turn ends well, and always leaves an outcome.
  if (testing) return testing.outcome === undefined;
  return (
    !clean &&
    autoPrLaunch?.state === "skipped" &&
    [
      interactiveAddressFindingsAutoPrSkipMessage("failed"),
      interactiveAddressFindingsAutoPrSkipMessage("interrupted"),
    ].includes(autoPrLaunch.message ?? "")
  );
}

/** Null for a cancelled review, which says nothing about the pull request. */
export function multiReviewEvidence(review: MultiReviewWorkflow): PipelineEvidence | null {
  if (review.phase === "cancelled" || review.phase === "cancelling") return null;
  const base = {
    source: "multi-review" as const,
    basis: `multi-review:${review.id}`,
    fingerprint: "none",
    withoutList: WITHOUT_LIST,
  };
  if (review.phase === "failed")
    return { ...base, status: "failed", reason: "Its Multi Review did not end successfully." };
  if (!REVIEW_ENDED.has(review.phase))
    return {
      ...base,
      status: "running",
      reason:
        review.phase === "paused"
          ? "Its Multi Review is paused."
          : "Its Multi Review is still working.",
    };
  const { testing } = review;
  if (
    review.phase === "interactive" &&
    (review.addressPromptPending === true ||
      review.addressFindingsSession?.status === "running" ||
      testing?.active === true)
  )
    return { ...base, status: "running", reason: "Its Multi Review's findings are being fixed." };
  if (
    testing?.outcome === "passed" ||
    (testing?.outcome === "blocked" && onlyGapsLeft(testing.tests))
  ) {
    const headSha = commit(testing.tests?.headRef) ?? packageHead(testing.resultPackage);
    return {
      ...base,
      status: "passed",
      fingerprint: fingerprint(headSha, testing.tests, testing.resultPackage),
      ...(headSha ? { headSha } : {}),
      ...(testing.tests ? { tests: testing.tests } : {}),
    };
  }
  if (testing?.outcome === "blocked")
    return { ...base, status: "failed", reason: "The tests of its Multi Review did not pass." };
  const report = review.consolidatedReport;
  const clean = report?.issues.length === 0 && report.testCoverageGaps.length === 0;
  if (review.phase === "interactive" && fixesDidNotFinish(review, clean))
    return {
      ...base,
      status: "failed",
      reason: "The turn that fixes its Multi Review's findings did not finish.",
    };
  if (review.phase === "ready" && !clean && !review.autoPrLaunch)
    return {
      ...base,
      status: "failed",
      reason: "Its Multi Review has findings nobody addressed.",
    };
  // Fixes after the package are commits it did not test, which the caller
  // finds by comparing this commit with the pull request's.
  const headSha = packageHead(review.reviewPackage);
  return {
    ...base,
    status: "passed",
    fingerprint: fingerprint(headSha, undefined, review.reviewPackage),
    ...(headSha ? { headSha } : {}),
  };
}

/**
 * The newest work that tested the environment's pull request, or null when
 * none did. A pipeline that shipped another pull request does not count.
 */
export async function readPipelineEvidence(
  storage: Pick<StorageService, "listBuildPipelinesForEnvironment" | "listMultiReviewWorkflows">,
  environment: Pick<Environment, "id" | "projectId" | "prUrl">,
): Promise<PipelineEvidence | null> {
  const [pipelines, reviews] = await Promise.all([
    storage.listBuildPipelinesForEnvironment(environment.projectId, environment.id),
    storage.listMultiReviewWorkflows(environment.id),
  ]);
  const found: Array<{ at: string; evidence: PipelineEvidence }> = [];
  // Never "nothing tested it": that would merge on the setting alone.
  const unreadable = (
    source: PipelineEvidence["source"],
    record: { id: string; updatedAt: string },
  ): void => {
    const name = source === "build-pipeline" ? "build pipeline" : "Multi Review";
    found.push({
      at: record.updatedAt,
      evidence: {
        source,
        basis: `${source}:${record.id}`,
        status: "failed",
        reason: `The record of its ${name} could not be read.`,
        fingerprint: "none",
        withoutList: WITHOUT_LIST,
      },
    });
  };
  for (const record of pipelines) {
    const { snapshot } = record;
    if (!isBuildPipeline(snapshot)) {
      unreadable("build-pipeline", record);
      continue;
    }
    const shipped = snapshot.shippedPullRequestUrl;
    if (shipped && environment.prUrl && shipped !== environment.prUrl) continue;
    found.push({ at: snapshot.createdAt, evidence: buildPipelineEvidence(snapshot) });
  }
  for (const record of reviews) {
    const { snapshot } = record;
    if (!isMultiReviewWorkflow(snapshot)) {
      unreadable("multi-review", record);
      continue;
    }
    const evidence = multiReviewEvidence(snapshot);
    if (evidence) found.push({ at: snapshot.createdAt, evidence });
  }
  found.sort((left, right) => (left.at < right.at ? 1 : -1));
  return found[0]?.evidence ?? null;
}

/**
 * The test gaps of a change, for the merge report: what its test list names as
 * not covered, and the entries that gave no result. The only place that reads
 * them for a merge; gaps never hold one.
 */
export function mergeTestGaps(tests: ChangeTestState | undefined): string[] {
  if (!tests) return [];
  const noResult = (item: ChangeTestItem): string =>
    `\`${item.target}\` gave no result${item.detail ? `: ${item.detail}` : "."}`;
  return [...new Set([...unsettledChangeTests(tests).map(noResult), ...tests.notCovered])];
}
