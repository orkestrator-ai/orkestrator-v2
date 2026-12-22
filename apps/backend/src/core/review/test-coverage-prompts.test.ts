import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createReviewPrompt } from "@orkestrator/protocol/git-workflow-prompts";
import { SHIPPED_REVIEW_LENS_PRESETS, type ReviewLens } from "@orkestrator/protocol/review-lens";
import {
  LENIENT_TESTS_AND_COVERAGE_INSTRUCTION,
  reviewLensSection,
} from "@orkestrator/protocol/review-lens-prompt";
import { type ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import type { ReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import {
  createMultiReviewConsolidationPrompt,
  createMultiReviewerPrompt,
  createPackagedMultiReviewerPrompt,
  LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE,
} from "./multi-review-prompts.js";
import { createDiscoveryPrompt } from "./prompts.js";

const lens = SHIPPED_REVIEW_LENS_PRESETS.find(({ id }) => id === "tests-and-coverage")!;
const reviewPackage: ReviewPackageReference = {
  kind: "file",
  filePath: ".orkestrator/reviews/package.json",
  sha256: "a".repeat(64),
  bytes: 1_024,
  targetBranch: "main",
  baseRef: "b".repeat(40),
  headRef: "c".repeat(40),
} as ReviewPackageReference;
const report = {
  reviewScope: {
    outcome: "reviewed",
    blockedReason: null,
    filesReviewed: [],
    filesSkipped: [],
    filesLeftUncommitted: [],
    commandsRun: [],
    commandsNotRun: [],
    limitations: [],
  },
  riskProfile: { changeTypes: [], riskAreas: [], overallRisk: "low", reasoning: "Small." },
  issues: [],
  coverageGaps: [],
  testResults: { summary: "", passed: 0, failed: 0, notRun: 0, total: 0, failures: [] },
} as unknown as StructuredReviewReport;
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

const prompts = (testCoverage?: ReviewTestCoverageMode, focus: ReviewLens = lens) => ({
  single: createReviewPrompt("main", undefined, testCoverage),
  discovery: createDiscoveryPrompt({ reviewPackage, testCoverage }),
  packaged: createPackagedMultiReviewerPrompt({
    reviewPackage,
    reviewerNumber: 1,
    reviewerCount: 2,
    lens: focus,
    testCoverage,
  }),
  worktree: createMultiReviewerPrompt({
    targetBranch: "main",
    reviewerNumber: 1,
    reviewerCount: 2,
    lens: focus,
    testCoverage,
  }),
  consolidation: createMultiReviewConsolidationPrompt({
    targetBranch: "main",
    reports: [{ reviewerId: "r1", agent: "codex", model: "m", focus: lens.label, report }],
    testCoverage,
  }),
  lens: reviewLensSection(focus, testCoverage),
});

/**
 * The prompts as they were before the mode existed. Strict must stay identical
 * to them; when the shared review contract is changed on purpose, update these
 * with the digests the failure prints.
 */
const ORIGINAL_DIGESTS = {
  single: "cd6daa4bb26127eb",
  discovery: "6278505cad012fd8",
  packaged: "24c9484b8978219b",
  worktree: "4a2f10e84a2b90bc",
  consolidation: "f85ad30125c3a549",
  lens: "335f7022af57a989",
};

const STRICT_COVERAGE = "Verify meaningful coverage for changed behavior, edge cases";
const LENIENT_COVERAGE =
  "Report a missing test only when you can name a realistic mistake it would catch and explain why the type checker, linter and existing tests would miss it.";

describe("review test coverage mode in prompts", () => {
  test.each([undefined, "strict"] as const)("%p keeps every prompt as it was", (mode) => {
    const digests = Object.fromEntries(
      Object.entries(prompts(mode)).map(([name, text]) => [name, digest(text)]),
    );
    expect(digests).toEqual(ORIGINAL_DIGESTS);
  });

  test("lenient asks every reviewer for a realistic mistake", () => {
    const lenient = prompts("lenient");
    for (const name of ["single", "discovery", "packaged", "worktree"] as const) {
      expect(lenient[name]).toContain(LENIENT_COVERAGE);
      expect(lenient[name]).not.toContain(STRICT_COVERAGE);
    }
    expect(lenient.single).toContain("- Test coverage mode: Lenient");
  });

  test("lenient changes only the lines about tests", () => {
    // Every line strict has and lenient lacks is one of the coverage lines.
    const strict = prompts("strict");
    const lenient = prompts("lenient");
    for (const name of ["single", "discovery"] as const) {
      const kept = new Set(lenient[name].split("\n"));
      const removed = strict[name].split("\n").filter((line) => !kept.has(line));
      expect(removed.length).toBeGreaterThan(0);
      for (const line of removed) {
        expect(line).toMatch(
          /^3\. Verify meaningful coverage|^4\. Report gaps introduced|lacks meaningful coverage\.$/,
        );
      }
    }
  });

  test("lenient rewords the shipped focus and leaves the user's own alone", () => {
    const shipped = prompts("lenient").packaged;
    expect(shipped).not.toContain(lens.instruction);
    expect(shipped).toContain(LENIENT_TESTS_AND_COVERAGE_INSTRUCTION);

    const own = { label: lens.label, instruction: `${lens.instruction} Check the parser twice.` };
    expect(prompts("lenient", own).packaged).toContain(own.instruction);
    expect(prompts("lenient", own).lens).toBe(prompts("strict", own).lens);
  });

  test("lenient consolidation applies the same standard", () => {
    expect(prompts("lenient").consolidation).toContain(LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE);
  });
});
