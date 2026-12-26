/**
 * What a Build or Fix turn hands over in a build that tests after the fixes:
 * the fix result's fields, and the list of tests the whole change needs.
 *
 * The list is a claim. The Test step checks and extends it before anything
 * runs (`change-tests.ts`, `docs/architecture/test-step.md`).
 */
import {
  parseSubmittedTestList,
  SUBMITTED_TEST_LIST_JSON_SCHEMA,
  type SubmittedTestList,
} from "./change-tests.js";
import {
  parseAddressFindingsResult,
  REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA,
  type ReviewAddressFindingsResult,
} from "./review-results.js";
import type { JsonSchema } from "./structured-output.js";

export interface ImplementationHandover {
  result: ReviewAddressFindingsResult;
  testList: SubmittedTestList;
}

const FIX_RESULT = REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA as {
  required: string[];
  properties: Record<string, JsonSchema>;
};

export const IMPLEMENTATION_HANDOVER_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [...FIX_RESULT.required, "testList"],
  properties: {
    ...FIX_RESULT.properties,
    testList: SUBMITTED_TEST_LIST_JSON_SCHEMA as JsonSchema,
  },
};

/**
 * Whether a list runs the whole suite although the project can run less. A
 * project whose only way to test is its whole suite has nothing smaller to name.
 */
function namesFullSuite(list: SubmittedTestList): boolean {
  return (
    list.fullSuiteCommand !== null &&
    (list.testFilesCommand !== null || list.tests.length > 1) &&
    list.tests.some((test) => test.kind === "command" && test.target === list.fullSuiteCommand)
  );
}

/** Reads a hand-over, or throws with what the agent has to correct. */
export function parseImplementationHandover(value: unknown): ImplementationHandover {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The hand-over must be an object");
  }
  const { testList, ...fields } = value as Record<string, unknown>;
  const list = parseSubmittedTestList(testList);
  if (list.tests.length === 0 && !list.noTestsReason) {
    throw new Error(
      "testList.tests is empty. Name the tests the change needs, or say in noTestsReason why it needs none",
    );
  }
  // `null` is an answer; a result from before the question has no such field.
  if (list.fullSuiteRequest === null && namesFullSuite(list)) {
    throw new Error(
      "testList.tests names the full suite, but fullSuiteRequest is null. Copy into fullSuiteRequest the sentence of the project's instructions or the ticket that asks for the full suite for this change, or take the command off testList.tests",
    );
  }
  return { result: parseAddressFindingsResult(fields), testList: list };
}
