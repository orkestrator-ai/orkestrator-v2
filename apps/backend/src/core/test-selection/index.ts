/**
 * Choosing, checking, running and recording the tests one change needs.
 *
 * Independent of any workflow: the build pipeline's Test step
 * (`build-pipeline/test-step.ts`) is the first caller, and another workflow
 * can use the same parts with its own record. See
 * `docs/architecture/test-step.md`.
 */
export {
  checkTestList,
  earlierResults,
  isDocumentationFile,
  listedTestFiles,
  type CheckedTestList,
} from "./checker.js";
export { parseChangeTestConfig, type ChangeTestConfig } from "./config.js";
export { planTestRun, runnableItems, type PlannedTestRun } from "./planner.js";
export type { ChangeTestScan, ChangeTestScanInput } from "./scanner.js";
export { scanEnvironmentTests } from "./scan-service.js";
export {
  MAX_TEST_RUN_ATTEMPTS,
  markRunStarted,
  requeueForRetry,
  requeueUnfinished,
  settleTestRun,
} from "./settle.js";
export {
  nameItems,
  relatedFailureReason,
  summarizeTestResults,
  unsettledReason,
} from "./summary.js";
