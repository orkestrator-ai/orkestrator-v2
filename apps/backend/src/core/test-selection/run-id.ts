/** Id prefix of a Test step's run and of the package that seals its results. */
export const TEST_RUN_PREFIX = "change-tests-";
/**
 * How long everything left in a Test step's run waits for room, once a test has
 * failed, before the run is ended so that Fix can start on the failure. The same
 * holds for the groups of one suite (`endsForFailure` in its plan).
 */
export const FAILURE_WAIT_MS = 60_000;
