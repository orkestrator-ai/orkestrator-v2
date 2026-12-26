/**
 * The record a finished build or Multi Review leaves behind
 * (docs/architecture/work-history.md). The store is
 * `storage/work-history.ts`.
 */
export { nextAddressFindingsTurns } from "./address-findings-turns.js";
export { bounded, commandRan, summarizeKeptTests, withKeptOutput } from "./kept-tests.js";
export { KeptTestOutputReader } from "./kept-test-output.js";
export {
  lastActivityAt,
  reviewHasEnded,
  reviewLastStartedAt,
  summarizeBuild,
  summarizeReview,
  type WorkContext,
} from "./summary.js";
