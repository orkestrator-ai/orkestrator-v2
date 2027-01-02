/**
 * Choosing, checking, running and recording the tests one change needs.
 *
 * Independent of any workflow: the Test steps of the build pipeline
 * (`build-pipeline/test-step.ts`) and Multi Review (`review/test-step.ts`) are
 * the callers, each with its own record. Two modules are imported directly,
 * because the storage layer reaches this surface through the pipeline's
 * prompts and they reach the storage layer: the runner (`run.ts`) and the
 * scan of an environment (`scan-service.ts`). See
 * `docs/architecture/test-step.md`.
 */
export {
  capacityRetryDue,
  clearCapacityStop,
  forgetSilentRunner,
  MAX_CAPACITY_WAIT_MS,
  resumeCapacityWait,
} from "./capacity.js";
export {
  checkTestList,
  earlierResults,
  isDocumentationFile,
  listedTestFiles,
  type CheckedTestList,
} from "./checker.js";
export { parseChangeTestConfig, type ChangeTestConfig } from "./config.js";
export { createOutputReader, type OutputReader } from "./command-output.js";
export { createDockerUnavailableScanner } from "./docker-unavailable.js";
export {
  goOnUnrepaired,
  recordGap,
  recordKnownMachineGaps,
  recordTestGaps,
  recordWaitingTestsAsGaps,
} from "./gaps.js";
export {
  MISSED_GROUPS_LIMITATION,
  MISSING_TOOL_LIMITATION,
  missingToolLimitation,
  NO_TESTS_LIMITATION,
  shownToolName,
} from "./missing-tool.js";
export { planTestRun, runnableItems, type PlannedTestRun } from "./planner.js";
export { TEST_RUN_PREFIX } from "./run-id.js";
export type { ChangeTestScan, ChangeTestScanInput } from "./scanner.js";
export {
  MAX_TEST_RUN_ATTEMPTS,
  MAX_TIMED_OUT_RUNS,
  markRunStarted,
  requeueForRetry,
  requeueUnfinished,
  settleTestRun,
} from "./settle.js";
export {
  buildTicketChecks,
  isCheckCommand,
  type TicketCheckNote,
  type TicketChecks,
} from "./ticket-checks.js";
export {
  nameItems,
  blockingFailureReason,
  summarizeTestResults,
  unsettledReason,
} from "./summary.js";
