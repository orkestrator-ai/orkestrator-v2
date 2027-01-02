/**
 * A complete review report, as the shape template a reviewer's prompt shows.
 *
 * Reviewers guessed at the nested shapes the prose guide only names
 * (`reviewScope.commit` as a plain string, a `commandsRun` entry without its
 * `summary`, a `symbol` on a key code change), and each guess cost another
 * full report. Every string describes what goes there, so a copied template
 * reads as a template and not as a plausible review.
 *
 * Import it from `@orkestrator/protocol/structured-review-example`: it is
 * prompt text, so `structured-review.ts` leaves it out of the web bundle.
 * `structured-review/example.test.ts` checks it against the report contract.
 */

/**
 * The wire shape, as a submission carries it (nullable fields as `null`), not
 * the parsed `StructuredReviewReport`, which reads those as absent.
 */
export const STRUCTURED_REVIEW_REPORT_EXAMPLE = {
  reviewScope: {
    targetBranch: "<branch>",
    baseRef: "<base SHA>...<head SHA>",
    commit: { sha: "<head SHA>", subject: "<subject>" },
    filesReviewed: ["<path>"],
    filesSkipped: [{ file: "<path>", reason: "<why>" }],
    filesLeftUncommitted: [],
    commandsRun: [
      {
        command: "<command>",
        result: "passed",
        summary: "<what it showed>",
      },
    ],
    commandsNotRun: [{ command: "<command>", reason: "<why>" }],
    limitations: ["<what was not covered>"],
    outcome: "reviewed",
    blockedReason: null,
  },
  whatChanged: {
    overview: "<what the change does and why>",
    before: "<behaviour before>",
    after: "<behaviour after>",
    keyCodeChanges: [
      {
        file: "<path>",
        line: 42,
        description: "<how this code does it>",
      },
    ],
    userImpact: "<who is affected>",
  },
  riskProfile: {
    changeTypes: ["bugfix"],
    riskAreas: ["<risk area>"],
    overallRisk: "medium",
    reasoning: "<why>",
  },
  testResults: {
    total: 3,
    passed: 2,
    failed: 1,
    notRun: 0,
    failures: [
      {
        testName: "<test>",
        file: "<path>",
        errorMessage: "<message>",
      },
    ],
  },
  strengths: [
    {
      description: "<strength>",
      file: "<path>",
      line: null,
    },
  ],
  issues: [
    {
      severity: "P1",
      confidence: 90,
      category: "correctness",
      title: "<title>",
      file: "<path>",
      line: 17,
      symbol: "<symbol name, or an empty string>",
      description: "<what is wrong>",
      evidence: "<what shows it>",
      suggestion: "<fix>",
      verification: "<how to confirm the fix>",
      alternativeFixes: ["<another fix>"],
      reviewModels: null,
      reviewSourceIds: null,
    },
  ],
  testCoverageGaps: [
    {
      file: "<path>",
      untestedBehavior: "<untested behaviour>",
      reviewModels: null,
      reviewSourceIds: null,
    },
  ],
  verdict: { ready: "with-fixes", reasoning: "<why>" },
  summaryOfChange: "<paragraph on the change>",
  reviewSummary: "<paragraph on the conclusions>",
};

/** Valid JSON with one top-level key per line: readable, at half the indented size. */
function compactJson(value: Record<string, unknown>): string {
  const lines = Object.entries(value).map(
    ([key, entry]) => `${JSON.stringify(key)}:${JSON.stringify(entry)}`,
  );
  return `{\n${lines.join(",\n")}\n}`;
}

/** The part of the reviewer's format guide with the complete valid example. */
export function structuredReviewExampleText(): string {
  return `This is a complete valid report. Every key shown is required and no other is allowed. Replace each \`<...>\`; a list takes as many entries as needed, or none. \`reviewScope.commit\` is this object or \`null\`.

\`\`\`json
${compactJson(STRUCTURED_REVIEW_REPORT_EXAMPLE)}
\`\`\``;
}
