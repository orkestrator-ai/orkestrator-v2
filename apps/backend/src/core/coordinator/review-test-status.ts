import { testGapLine } from "@orkestrator/protocol/test-gaps";
import {
  isMultiReviewTestStep,
  multiReviewTestStepText,
  multiReviewTestsEnded,
  type MultiReviewTesting,
} from "@orkestrator/protocol/multi-review";
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import { isReviewValidationRun } from "@orkestrator/protocol/review-workflow";

/** What a coordinator does with gaps, said with them: nothing waits for an approval. */
const GAPS_NEED_NO_APPROVAL = "Nobody has to approve this; name it in your report.";
/** Leaves room for the sentence above in one bounded line of a message. */
const GAP_LINE_LENGTH = 320;

/** The test gaps of a build or a Multi Review as one line of the message sent anyway. */
export function testGapNotice(state: ChangeTestState | undefined): string[] {
  const line = testGapLine(state, GAP_LINE_LENGTH);
  return line ? [`${line} ${GAPS_NEED_NO_APPROVAL}`] : [];
}

/** What a coordinator hears about the Test step of a Multi Review that tests after its fixes. */
export interface ReviewTestNotice {
  /** A run of the step ended; absent until one did. */
  outcome?: "passed" | "blocked";
  /** What to call an outcome that is not blocked: "tests passed" only when some did. */
  ended: string;
  /** Names this result, so a later run of the step is news again. */
  key: string;
  line: string;
  /** What has no pass and does not hold the review; empty without any. */
  gaps: string[];
}

/** `undefined` for a review that validates before its reviewers. */
export function reviewTestNotice(snapshot: Record<string, unknown>): ReviewTestNotice | undefined {
  const testing = snapshot.testing as MultiReviewTesting | undefined;
  if (typeof testing !== "object" || testing === null) return undefined;
  const outcome = isMultiReviewTestStep({ testing }) ? undefined : testing.outcome;
  const workflow = {
    testing,
    ...(isReviewValidationRun(snapshot.validationRun)
      ? { validationRun: snapshot.validationRun }
      : {}),
  };
  return {
    ended: multiReviewTestsEnded(workflow).toLowerCase(),
    ...(outcome ? { outcome } : {}),
    key: outcome ? `:tests:${testing.completedAt ?? outcome}` : "",
    line: multiReviewTestStepText(workflow)!,
    gaps: outcome === "passed" ? testGapNotice(testing.tests) : [],
  };
}
