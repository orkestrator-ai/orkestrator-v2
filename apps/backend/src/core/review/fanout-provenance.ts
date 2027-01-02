import { reviewChunkCoverageFailure } from "./diff-artifact.js";
import { STRUCTURED_REVIEW_MAX_LIST_ITEMS } from "@orkestrator/protocol/structured-review";
import type { ReviewValidationPlan } from "@orkestrator/protocol/review-workflow";
/**
 * Report provenance for the reviewer fan-out (`review/fanout.ts`).
 *
 * Provider output cannot identify its own launch model, so every reviewer
 * finding is attributed by the backend, and a consolidated finding must cite
 * the source findings it merges; the backend derives its review models.
 */
import type {
  ReviewPanelOverlapPosition,
  ReviewPanelOverlapV1,
  ReviewerModelSelection,
  ReviewerRecord,
} from "@orkestrator/protocol/review-fanout";
import {
  stripStructuredReviewProvenance,
  type ReviewContractValidationIssue,
  type StructuredReviewReport,
} from "@orkestrator/protocol/structured-review";
import { graphCitationRefusal } from "@orkestrator/protocol/graphs/provenance";
import type { ConsolidationScopeLists } from "@orkestrator/protocol/workflow-results";
import type { createMultiReviewConsolidationPrompt } from "./multi-review-prompts.js";
import { consolidationScopeLists } from "./consolidation-scope.js";
import {
  disputedCheckDigests,
  disputedReviewChecks,
  recordDisputedChecks,
  type DisputedCheckReruns,
} from "./disputed-checks.js";

export function reviewerProvenanceLabel(
  reviewer: Pick<ReviewerModelSelection, "agent" | "model">,
): string {
  return `${reviewer.agent}/${reviewer.model}`;
}

/** Provider output cannot authoritatively identify its own launch model. */
export function attributeReportFindings(
  report: StructuredReviewReport,
  reviewer: Pick<ReviewerModelSelection, "agent" | "model">,
): StructuredReviewReport {
  const clean = stripStructuredReviewProvenance(report);
  const label = reviewerProvenanceLabel(reviewer);
  return {
    ...clean,
    issues: clean.issues.map((issue) => ({ ...issue, reviewModels: [label] })),
    testCoverageGaps: clean.testCoverageGaps.map((gap) => ({
      ...gap,
      reviewModels: [label],
    })),
  };
}

type SourceFindingKind = "issue" | "coverage-gap";

interface ProvenanceSource {
  kind: SourceFindingKind;
  model: string;
  /** One-based configured position of the reviewer that reported it. */
  position: number;
}

function sourceFindingId(
  reviewerIndex: number,
  kind: SourceFindingKind,
  findingIndex: number,
): string {
  return `reviewer-${reviewerIndex + 1}/${kind}-${findingIndex + 1}`;
}

export function consolidationReports(
  reviewers: readonly ReviewerRecord[],
): Parameters<typeof createMultiReviewConsolidationPrompt>[0]["reports"] {
  return reviewers.flatMap((reviewer, reviewerIndex) => {
    if (reviewer.status !== "completed" || !reviewer.report) return [];
    return [
      {
        reviewerId: reviewer.id,
        agent: reviewer.agent,
        model: reviewer.model,
        ...(reviewer.lens ? { focus: reviewer.lens.label } : {}),
        report: {
          ...reviewer.report,
          issues: reviewer.report.issues.map((issue, findingIndex) => ({
            ...issue,
            reviewSourceIds: [sourceFindingId(reviewerIndex, "issue", findingIndex)],
          })),
          testCoverageGaps: reviewer.report.testCoverageGaps.map((gap, findingIndex) => ({
            ...gap,
            reviewSourceIds: [sourceFindingId(reviewerIndex, "coverage-gap", findingIndex)],
          })),
        },
      },
    ];
  });
}

function provenanceSources(
  reviewers: readonly ReviewerRecord[],
): ReadonlyMap<string, ProvenanceSource> {
  const sources = new Map<string, ProvenanceSource>();
  reviewers.forEach((reviewer, reviewerIndex) => {
    if (reviewer.status !== "completed" || !reviewer.report) return;
    const model = reviewerProvenanceLabel(reviewer);
    reviewer.report.issues.forEach((_issue, findingIndex) => {
      sources.set(sourceFindingId(reviewerIndex, "issue", findingIndex), {
        kind: "issue",
        model,
        position: reviewerIndex + 1,
      });
    });
    reviewer.report.testCoverageGaps.forEach((_gap, findingIndex) => {
      sources.set(sourceFindingId(reviewerIndex, "coverage-gap", findingIndex), {
        kind: "coverage-gap",
        model,
        position: reviewerIndex + 1,
      });
    });
  });
  return sources;
}

export function completedReviewerReports(
  reviewers: readonly ReviewerRecord[],
): StructuredReviewReport[] {
  return reviewers.flatMap((reviewer) =>
    reviewer.status === "completed" && reviewer.report ? [reviewer.report] : [],
  );
}

/**
 * The trusted context of a consolidation result slot: the source finding IDs
 * it may cite and, when they fit, the scope lists the backend fills in
 * (`review/consolidation-scope.ts`). A prompt for this slot must say whether
 * the lists are filled in: pass {@link consolidationScopeFilledByBackend}.
 */
export function consolidationResultContext(
  reviewers: readonly ReviewerRecord[],
  plan?: ReviewValidationPlan,
): {
  type: "consolidated-review";
  sources: Record<string, SourceFindingKind>;
  scope?: ConsolidationScopeLists;
  disputedCheckDigests?: string[];
} {
  const reports = completedReviewerReports(reviewers);
  const scope = consolidationScopeLists(reports, plan);
  const digests = disputedCheckDigests(disputedReviewChecks(reports, plan));
  return {
    type: "consolidated-review",
    sources: Object.fromEntries(
      Array.from(provenanceSources(reviewers), ([sourceId, source]) => [sourceId, source.kind]),
    ),
    ...(scope ? { scope } : {}),
    ...(digests.length ? { disputedCheckDigests: digests } : {}),
  };
}

/**
 * Whether a consolidation over the result tool leaves the scope lists to the
 * backend: the same decision {@link consolidationResultContext} makes.
 */
export function consolidationScopeFilledByBackend(
  reviewers: readonly ReviewerRecord[],
  plan?: ReviewValidationPlan,
): boolean {
  return consolidationScopeLists(completedReviewerReports(reviewers), plan) !== undefined;
}

/**
 * The consolidated report with backend-derived review models, and every way it
 * breaks the finding provenance contract. Disputed validation evidence is
 * projected by the backend for every transport: pass the backend's
 * `reruns` for a report a model just submitted. Without them the backend's
 * own earlier re-run entries are kept (a report it already recorded).
 */
export function deriveConsolidatedProvenance(
  report: StructuredReviewReport,
  reviewers: readonly ReviewerRecord[],
  reruns?: DisputedCheckReruns,
  plan?: ReviewValidationPlan,
  diffChunkCount?: number,
): { report: StructuredReviewReport; issues: ReviewContractValidationIssue[] } {
  const issues: ReviewContractValidationIssue[] = [];
  report = recordDisputedChecks(
    report,
    disputedReviewChecks(completedReviewerReports(reviewers), plan),
    reruns,
    plan,
  );
  const coverageGap = reviewChunkCoverageFailure(
    diffChunkCount,
    reviewers.map((reviewer) => reviewer.status === "completed" && reviewer.report !== undefined),
  );
  if (coverageGap) {
    report = {
      ...report,
      reviewScope: {
        ...report.reviewScope,
        limitations: [
          coverageGap,
          ...report.reviewScope.limitations.filter((entry) => entry !== coverageGap),
        ].slice(0, STRUCTURED_REVIEW_MAX_LIST_ITEMS),
      },
    };
  }
  const sources = provenanceSources(reviewers);
  const listedKinds = new Set<string>();
  const inspect = (
    reviewModels: string[] | undefined,
    reviewSourceIds: string[] | undefined,
    kind: SourceFindingKind,
    path: string,
  ): string[] => {
    if (reviewModels?.length) {
      issues.push({
        path: `${path}.reviewModels`,
        code: "invalid_value",
        message: "Consolidated findings must cite source IDs; the backend derives review models.",
      });
    }
    if (!reviewSourceIds?.length) {
      issues.push({
        path: `${path}.reviewSourceIds`,
        code: "missing_field",
        message: "Every consolidated finding must cite at least one source finding ID.",
      });
      return [];
    }
    const models: string[] = [];
    reviewSourceIds.forEach((sourceId, index) => {
      const source = sources.get(sourceId);
      if (!source || source.kind !== kind) {
        issues.push({
          path: `${path}.reviewSourceIds[${index}]`,
          code: "invalid_value",
          message: graphCitationRefusal(
            sourceId,
            Object.fromEntries([...sources].map(([id, entry]) => [id, entry.kind])),
            kind,
            "the supplied reviewer reports",
            listedKinds,
          ),
        });
      } else if (!models.includes(source.model)) {
        models.push(source.model);
      }
    });
    return models;
  };

  const derived = stripStructuredReviewProvenance(report);
  return {
    issues,
    report: {
      ...derived,
      issues: report.issues.map((finding, index) => ({
        ...derived.issues[index]!,
        reviewModels: inspect(
          finding.reviewModels,
          finding.reviewSourceIds,
          "issue",
          `$.issues[${index}]`,
        ),
      })),
      testCoverageGaps: report.testCoverageGaps.map((finding, index) => ({
        ...derived.testCoverageGaps[index]!,
        reviewModels: inspect(
          finding.reviewModels,
          finding.reviewSourceIds,
          "coverage-gap",
          `$.testCoverageGaps[${index}]`,
        ),
      })),
    },
  };
}

/**
 * Counts how much the reviewers overlapped, from the source IDs a consolidated
 * report cites. Call it with the report as the model returned it, before
 * {@link deriveConsolidatedProvenance} replaces the IDs with model labels.
 *
 * A consolidated finding's sources are the distinct reviewer positions among
 * its valid citations; an ID that names no source finding of the right kind is
 * ignored here (provenance validation rejects it separately). The output holds
 * counts and positions only.
 */
export function consolidationOverlap(
  report: StructuredReviewReport,
  reviewers: readonly ReviewerRecord[],
): ReviewPanelOverlapV1 {
  const sources = provenanceSources(reviewers);
  const positions = new Map<number, ReviewPanelOverlapPosition>();
  reviewers.forEach((reviewer, index) => {
    if (reviewer.status !== "completed" || !reviewer.report) return;
    positions.set(index + 1, {
      position: index + 1,
      sourceFindings: reviewer.report.issues.length + reviewer.report.testCoverageGaps.length,
      citedSourceFindings: 0,
      consolidatedFindings: 0,
      singleSourceFindings: 0,
      novelFindings: 0,
    });
  });
  const cited = new Set<string>();
  let singleSourceFindings = 0;
  const findings = [
    ...report.issues.map((finding) => ({ kind: "issue" as const, ids: finding.reviewSourceIds })),
    ...report.testCoverageGaps.map((finding) => ({
      kind: "coverage-gap" as const,
      ids: finding.reviewSourceIds,
    })),
  ];
  for (const finding of findings) {
    const cites = new Set<number>();
    for (const sourceId of finding.ids ?? []) {
      const source = sources.get(sourceId);
      if (!source || source.kind !== finding.kind) continue;
      cites.add(source.position);
      if (cited.has(sourceId)) continue;
      cited.add(sourceId);
      positions.get(source.position)!.citedSourceFindings += 1;
    }
    if (cites.size === 0) continue;
    for (const position of cites) positions.get(position)!.consolidatedFindings += 1;
    positions.get(Math.min(...cites))!.novelFindings += 1;
    if (cites.size === 1) {
      singleSourceFindings += 1;
      positions.get(Math.min(...cites))!.singleSourceFindings += 1;
    }
  }
  const entries = [...positions.values()];
  return {
    version: 1,
    reviewers: entries.length,
    sourceFindings: entries.reduce((total, entry) => total + entry.sourceFindings, 0),
    citedSourceFindings: cited.size,
    consolidatedFindings: findings.length,
    singleSourceFindings,
    positions: entries,
  };
}
