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
export { acceptChangeTest, settleAcceptedState } from "./acceptance.js";
export {
  checkTestList,
  earlierResults,
  isDocumentationFile,
  listedTestFiles,
  type CheckedTestList,
} from "./checker.js";
export { parseChangeTestConfig, type ChangeTestConfig } from "./config.js";
export {
  MISSING_TOOL_LIMITATION,
  missingToolLimitation,
  NO_TESTS_LIMITATION,
} from "./missing-tool.js";
export { planTestRun, runnableItems, type PlannedTestRun } from "./planner.js";
export type { ChangeTestScan, ChangeTestScanInput } from "./scanner.js";
export {
  MAX_TEST_RUN_ATTEMPTS,
  markRunStarted,
  requeueForRetry,
  requeueUnfinished,
  settleTestRun,
} from "./settle.js";
export {
  isCheckCommand,
  ticketNamedChecks,
  type TicketCheckNote,
  type TicketChecks,
} from "./ticket-checks.js";
export {
  acceptedText,
  machineProblemReason,
  nameItems,
  blockingFailureReason,
  summarizeTestResults,
  unsettledReason,
} from "./summary.js";
