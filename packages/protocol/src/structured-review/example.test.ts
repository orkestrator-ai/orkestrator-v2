import { describe, expect, test } from "bun:test";
import { STRUCTURED_REVIEW_REPORT_JSON_SCHEMA } from "./schema.js";
import { safeParseStructuredReviewReport } from "./validation.js";
import { validateWorkflowJsonSchema } from "../workflow-json-schema.js";
import { buildReviewBody } from "../review-workflow.js";
import { STRUCTURED_REVIEW_REPORT_EXAMPLE, structuredReviewExampleText } from "./example.js";

function shownExample(text: string): unknown {
  const block = /```json\n([\s\S]*?)\n```/.exec(text);
  return JSON.parse(block![1]!);
}

describe("structured review report example", () => {
  test("the example a prompt shows passes the whole report contract", () => {
    const shown = shownExample(structuredReviewExampleText());
    expect(shown).toEqual(STRUCTURED_REVIEW_REPORT_EXAMPLE);
    expect(validateWorkflowJsonSchema(STRUCTURED_REVIEW_REPORT_JSON_SCHEMA, shown)).toEqual([]);
    expect(safeParseStructuredReviewReport(shown).success).toBe(true);
  });

  test("every list has an entry, so each entry's shape is shown", () => {
    const { reviewScope, whatChanged, testResults, strengths, issues, testCoverageGaps } =
      STRUCTURED_REVIEW_REPORT_EXAMPLE;
    for (const list of [
      reviewScope.commandsRun,
      reviewScope.commandsNotRun,
      reviewScope.filesSkipped,
      whatChanged.keyCodeChanges,
      testResults.failures,
      strengths,
      issues,
      testCoverageGaps,
    ])
      expect(list.length).toBeGreaterThan(0);
  });

  test("a review that returns a structured report shows it, a Markdown one does not", () => {
    const options = { targetBranch: "main", allowClarifyingQuestions: false } as const;
    expect(shownExample(buildReviewBody({ ...options, outputFormat: "structured" }))).toEqual(
      STRUCTURED_REVIEW_REPORT_EXAMPLE,
    );
    expect(buildReviewBody({ ...options, outputFormat: "markdown" })).not.toContain(
      "complete valid report",
    );
  });
});
