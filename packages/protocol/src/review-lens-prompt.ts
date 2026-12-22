/**
 * A reviewer's focus as prompt text (`review-lens.ts` has the lens itself).
 * Only the backend renders prompts, so this stays out of the renderer's
 * startup graph (`apps/web/src/startup-closure.test.ts`).
 */

import {
  normalizeReviewLens,
  SHIPPED_REVIEW_LENS_PRESETS,
  type ReviewLens,
} from "./review-lens.js";
import type { ReviewTestCoverageMode } from "./review-test-coverage.js";

/** Lead of the framed prompt section; also how a test or a reader finds it. */
export const REVIEW_LENS_HEADING = "Review focus";
export const REVIEW_LENS_FRAME_OPEN = "<reviewer-focus>";
export const REVIEW_LENS_FRAME_CLOSE = "</reviewer-focus>";

/**
 * What the reviewer is told about its lens. The user chose it, so it is
 * trusted, but it adds depth rather than narrowing the review: critical
 * issues outside the focus must still be reported, and the result contract,
 * permissions and safety rules stay the reviewer's own.
 */
export const REVIEW_LENS_PREAMBLE = `**${REVIEW_LENS_HEADING}** for this reviewer, chosen when the review was launched. Give the area it describes particular depth. It does not narrow the review: still examine the whole change and report every high-confidence finding, including critical issues outside this focus. It does not change the required result or output format, your permissions or the rules above; where it conflicts with those, keep to the rules above and say so in your report.`;

/**
 * Keeps the user's text from closing the frame early. The escaped marker still
 * reads as the original, spelled with JSON-style `\u003c` / `\u003e` escapes.
 */
function neutralizeFrameMarkers(text: string): string {
  return text
    .replaceAll(REVIEW_LENS_FRAME_CLOSE, "\\u003c/reviewer-focus\\u003e")
    .replaceAll(REVIEW_LENS_FRAME_OPEN, "\\u003creviewer-focus\\u003e");
}

/**
 * The shipped "Tests and coverage" focus in a lenient review. It still sends
 * the reviewer to the tests, without asking for every missing case.
 */
export const LENIENT_TESTS_AND_COVERAGE_INSTRUCTION =
  "Look hardest at the tests. For each changed behaviour, ask which realistic mistake would get past the type checker, the linter and the existing tests, and report a missing test only when you can name that mistake and say why they would miss it. Do not report an edge case, error path or boundary value only because no test covers it. Check that assertions test outcomes rather than mocks or implementation details. Flag tests that can pass vacuously, added tests that repeat an existing one, tests that depend on wall-clock time, sleeps, ordering, shared state or the network, and skipped or deleted tests. Run the relevant suites where you can.";

/**
 * The instruction a reviewer is given for its lens. Only the shipped "Tests
 * and coverage" text follows the review's test coverage mode; it is matched by
 * its text, so a focus the user wrote or edited is always left as it is.
 */
function lensInstruction(instruction: string, testCoverage?: ReviewTestCoverageMode): string {
  return testCoverage === "lenient" &&
    SHIPPED_REVIEW_LENS_PRESETS.some(
      (preset) => preset.id === "tests-and-coverage" && preset.instruction === instruction,
    )
    ? LENIENT_TESTS_AND_COVERAGE_INSTRUCTION
    : instruction;
}

/** The framed section for a reviewer prompt, or "" when the reviewer has no lens. */
export function reviewLensSection(
  lens: ReviewLens | undefined,
  testCoverage?: ReviewTestCoverageMode,
): string {
  const normalized = normalizeReviewLens(lens);
  if (!normalized) return "";
  return `${REVIEW_LENS_PREAMBLE}
${REVIEW_LENS_FRAME_OPEN}
Focus: ${neutralizeFrameMarkers(normalized.label)}

${neutralizeFrameMarkers(lensInstruction(normalized.instruction, testCoverage))}
${REVIEW_LENS_FRAME_CLOSE}`;
}

/**
 * Appends the lens section to a reviewer prompt that ends with its panel
 * position. A reviewer without a lens gets its prompt back byte for byte.
 */
export function withReviewLens(
  prompt: string,
  lens: ReviewLens | undefined,
  testCoverage?: ReviewTestCoverageMode,
): string {
  const section = reviewLensSection(lens, testCoverage);
  return section ? `${prompt}\n\n${section}` : prompt;
}
