# Cancelled cleanup command: the PID file is read while it is empty

- **ID:** 10713
- **Status:** resolved
- **Test:** `nested Docker cancellation > aborting … waits for its command and
  leaves the step pending`
- **File:** `apps/backend/src/core/environments/cleanup.test.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`

Seen first on a Mac (Darwin 27.3.0, Bun 1.5.0, commit `f65deae3a4`) while
#3093 was being checked: `aborting retained-ownership …` failed 1 of 10 runs
of the file beside CPU load. `expect(() => process.kill(pid, 0)).toThrow()`
reported “Received function did not throw”. #3093 did not change this test.
The same error was then produced on Linux, as described below.

## Resolution (2026-12-30)

- **Root cause:** `writeFileSync` creates the file before it writes to it. The
  test waited only for the file to exist, so it could read an empty file.
  `Number("")` is 0, and `process.kill(0, 0)` addresses the test's own process
  group and always succeeds, so the command looked alive for ever.
- **Fix:** `waitForPublishedPid` (`tests/helpers/published-pid.ts`) returns
  only a complete PID. The same pattern was replaced in
  `apps/backend/src/core/commands/environment-cleanup.test.ts` and
  `apps/desktop/scripts/dev/bridge-builds.test.ts`.
- **Reproduced:** yes — with 200 ms between the file's creation and its write,
  the old test failed 4 of 4 and the new one passed 4 of 4.
  `tests/unit/published-pid.test.ts` covers the empty and the partly written
  file.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` passed 10 of 10 for the two
  cleanup files and 10 of 10 for the bridge build file.
