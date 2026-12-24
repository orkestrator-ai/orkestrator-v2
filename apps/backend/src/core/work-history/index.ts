/**
 * The record a finished build or Multi Review leaves behind
 * (docs/architecture/work-history.md). The store is
 * `storage/work-history.ts`.
 */
export {
  lastActivityAt,
  reviewHasEnded,
  reviewLastStartedAt,
  summarizeBuild,
  summarizeReview,
  type WorkContext,
} from "./summary.js";
