/**
 * A complete consolidated report, as a shape template the consolidation
 * prompt shows (`createMultiReviewConsolidationPrompt`).
 *
 * Consolidation agents kept sending a 20 KB report that missed a required
 * top-level object (`testResults`, `whatChanged`, `riskProfile`), added a key
 * to `reviewScope`, or put `null` where a string belongs (`symbol`, a
 * strength's `file`), and each miss cost another full resend. The schema
 * alone did not prevent it; one example of every key, enum spelling and null
 * in place does. Every string here describes what goes there, so a model that
 * copied it verbatim would hand in a report of descriptions, not a plausible
 * fake. `review/consolidation-example.test.ts` checks the template against
 * the consolidated-review contract (schema, domain checks and citations), so
 * a schema change that this template does not follow fails there first.
 */
import { STRUCTURED_REVIEW_REPORT_JSON_SCHEMA } from "@orkestrator/protocol/structured-review";
import { STRUCTURED_REVIEW_REPORT_EXAMPLE } from "@orkestrator/protocol/structured-review-example";
import { CONSOLIDATION_SCOPE_LIST_FIELDS } from "./consolidation-scope.js";

/** The source ID strings the template cites, for the test's trusted context. */
export const CONSOLIDATED_REVIEW_EXAMPLE_SOURCE_IDS = Object.freeze({
  issue: "<reviewSourceIds value of a source issue>",
  coverageGap: "<reviewSourceIds value of a source coverage gap>",
});

/**
 * The reviewers' own template (`structured-review/example.ts`) with what only
 * a consolidation has: cited source IDs, and wording for merged reports.
 */
export const CONSOLIDATED_REVIEW_EXAMPLE = {
  ...STRUCTURED_REVIEW_REPORT_EXAMPLE,
  reviewScope: {
    ...STRUCTURED_REVIEW_REPORT_EXAMPLE.reviewScope,
    commandsRun: [
      {
        command: "<command a reviewer ran>",
        result: "passed",
        summary: "<what it showed>",
      },
    ],
    limitations: ["<what the reviews could not cover>"],
  },
  issues: STRUCTURED_REVIEW_REPORT_EXAMPLE.issues.map((issue) => ({
    ...issue,
    evidence: "<the evidence the reviewers gave>",
    reviewSourceIds: [CONSOLIDATED_REVIEW_EXAMPLE_SOURCE_IDS.issue],
  })),
  testCoverageGaps: STRUCTURED_REVIEW_REPORT_EXAMPLE.testCoverageGaps.map((gap) => ({
    ...gap,
    reviewSourceIds: [CONSOLIDATED_REVIEW_EXAMPLE_SOURCE_IDS.coverageGap],
  })),
};

/**
 * The template as a submission takes it when the backend fills in the scope
 * lists (`review/consolidation-scope.ts`): the same report without them.
 */
export const CONSOLIDATED_REVIEW_SUBMISSION_EXAMPLE = {
  ...CONSOLIDATED_REVIEW_EXAMPLE,
  reviewScope: Object.fromEntries(
    Object.entries(CONSOLIDATED_REVIEW_EXAMPLE.reviewScope).filter(
      ([key]) => !(CONSOLIDATION_SCOPE_LIST_FIELDS as readonly string[]).includes(key),
    ),
  ),
};

/**
 * The bracket slip behind most failed first submissions: consolidation agents
 * closed the whole report right after the last array (`testCoverageGaps`)
 * and carried on with the keys that follow it, so the text no longer parsed.
 * Named from the template's own key order, so a reorder keeps it true.
 */
function lastArrayNote(example: Record<string, unknown>): string | undefined {
  const keys = Object.keys(example);
  const last = keys.findLast((key) => Array.isArray(example[key]));
  const after = last === undefined ? [] : keys.slice(keys.indexOf(last) + 1);
  if (last === undefined || after.length === 0) return undefined;
  const named = after.map((key) => `\`${key}\``);
  const list =
    named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  return `\`${last}\` is not the last key: ${list} follow it inside the same top-level object, so the \`]\` that ends \`${last}\` is followed by \`,"${after[0]}":\` with no \`}\` between them. One \`}\` too many there closes the report early, and the text no longer parses.`;
}

/**
 * The prompt section carrying the template. It names the common misses
 * explicitly, because those are the ones a second call was spent on.
 *
 * With `scopeFilledByBackend`, the template and the checks leave out the
 * scope lists the backend fills in, and the section says so: they are most of
 * what a consolidation would otherwise copy verbatim.
 */
export function consolidatedReviewExampleSection(
  options: { scopeFilledByBackend?: boolean } = {},
): string {
  const filled = options.scopeFilledByBackend === true;
  const example = filled ? CONSOLIDATED_REVIEW_SUBMISSION_EXAMPLE : CONSOLIDATED_REVIEW_EXAMPLE;
  const bracketNote = lastArrayNote(example);
  const filledNote = filled
    ? `\n\nThe backend fills in ${CONSOLIDATION_SCOPE_LIST_FIELDS.map((field) => `\`reviewScope.${field}\``).join(", ")} itself, from the reviewer reports, so the submission leaves them out. Every other \`reviewScope\` key is yours to reconcile: record scope disagreements and narrower snapshots under \`limitations\`.`
    : "";
  return `## Consolidated report shape

The JSON below has the exact shape the consolidated report must have: every required key at every level, the enum spellings, and \`null\` where a nullable field has no value. It is a shape template, not content. Replace every \`<...>\` string with content from the reviewer reports, use as many array entries as the reports need (including none), and copy real \`reviewSourceIds\` values from the source findings: an entry of \`issues\` cites only source issues, and an entry of \`testCoverageGaps\` only source coverage gaps. Its authoritative JSON Schema is the result's own schema (the submission tool's input schema when a result tool is assigned).${filledNote}

\`\`\`json
${JSON.stringify(example, null, 2)}
\`\`\`

Before sending it, check the misses that most often cost a resend: all ${STRUCTURED_REVIEW_REPORT_JSON_SCHEMA.required.length} top-level keys are present (\`testResults\`, \`whatChanged\` and \`riskProfile\` included, even when there is little to say); \`reviewScope\` has exactly the keys shown; \`file\` and \`symbol\` are always strings, never \`null\`; \`line\` is a positive integer or \`null\`; ${bracketNote ? "" : "and "}\`testResults.total\` equals \`passed + failed + notRun\`, with one \`failures\` entry per failed test${bracketNote ? `; and ${bracketNote}` : "."}`;
}
