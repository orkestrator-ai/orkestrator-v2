import {
  isMultiReviewTestStep,
  multiReviewTestStepText,
  type MultiReviewTesting,
} from "@orkestrator/protocol/multi-review";
import { isReviewValidationRun } from "@orkestrator/protocol/review-workflow";

/** What a coordinator hears about the Test step of a Multi Review that tests after its fixes. */
export interface ReviewTestNotice {
  /** A run of the step ended; absent until one did. */
  outcome?: "passed" | "blocked";
  /** Names this result, so a later run of the step is news again. */
  key: string;
  line: string;
}

/** `undefined` for a review that validates before its reviewers. */
export function reviewTestNotice(snapshot: Record<string, unknown>): ReviewTestNotice | undefined {
  const testing = snapshot.testing as MultiReviewTesting | undefined;
  if (typeof testing !== "object" || testing === null) return undefined;
  const outcome = isMultiReviewTestStep({ testing }) ? undefined : testing.outcome;
  return {
    ...(outcome ? { outcome } : {}),
    key: outcome ? `:tests:${testing.completedAt ?? outcome}` : "",
    line: multiReviewTestStepText({
      testing,
      ...(isReviewValidationRun(snapshot.validationRun)
        ? { validationRun: snapshot.validationRun }
        : {}),
    })!,
  };
}
