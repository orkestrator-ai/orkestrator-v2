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
  /** Why there may be no list from an agent, for the test list's check. */
  withoutList: string;
}

const COMMIT = /^[a-f0-9]{40}$/;
const commit = (value: unknown): string | undefined =>
  typeof value === "string" && COMMIT.test(value) ? value : undefined;
const packageHead = (reference: unknown): string | undefined =>
  isReviewPackageReference(reference) ? commit(reference.headRef) : undefined;

const WITHOUT_LIST = "This is the check before a merge, which no agent takes part in.";

export function buildPipelineEvidence(pipeline: BuildPipeline): PipelineEvidence {
  const base = {
    source: "build-pipeline" as const,
    basis: `build-pipeline:${pipeline.id}`,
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

/** Null for a cancelled review, which says nothing about the pull request. */
export function multiReviewEvidence(review: MultiReviewWorkflow): PipelineEvidence | null {
  if (review.phase === "cancelled" || review.phase === "cancelling") return null;
  const base = {
    source: "multi-review" as const,
    basis: `multi-review:${review.id}`,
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
  if (testing?.outcome === "passed") {
    const headSha = commit(testing.tests?.headRef) ?? packageHead(testing.resultPackage);
    return {
      ...base,
      status: "passed",
      ...(headSha ? { headSha } : {}),
      ...(testing.tests ? { tests: testing.tests } : {}),
    };
  }
  if (testing?.outcome === "blocked")
    return { ...base, status: "failed", reason: "The tests of its Multi Review did not pass." };
  const report = review.consolidatedReport;
  const clean = report?.issues.length === 0 && report.testCoverageGaps.length === 0;
  if (review.phase === "ready" && !clean && !review.autoPrLaunch)
    return {
      ...base,
      status: "failed",
      reason: "Its Multi Review has findings nobody addressed.",
    };
  // Fixes after the package are commits it did not test, which the caller
  // finds by comparing this commit with the pull request's.
  const headSha = packageHead(review.reviewPackage);
  return { ...base, status: "passed", ...(headSha ? { headSha } : {}) };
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
