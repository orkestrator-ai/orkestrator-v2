/**
 * Whether a pull request may merge while "Require checks to pass" is off:
 * `docs/architecture/merge-decisions.md`.
 */
export { createMergeDecisionService, unmetRequiredChecksMessage } from "./create.js";
export { readPipelineEvidence } from "./evidence.js";
export type { GitHubChecksReading } from "./github-checks.js";
export { MergeLanes } from "./lane.js";
export {
  MergeDecisionService,
  NOT_TESTED_REPORT,
  type MergeDecision,
  type MergeDecisionDependencies,
  type MergeDecisionInput,
} from "./service.js";
export type { MergeOrigin } from "./record.js";
export { readTargetChanges } from "./target-changes.js";
export { MergeWorkspace } from "./workspace.js";
