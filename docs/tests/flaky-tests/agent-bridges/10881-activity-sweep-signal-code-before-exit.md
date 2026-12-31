# Activity sweep test read the exit signal before the exit

- **ID:** 10881
- **Status:** resolved
- **Date observed:** 2026-11-20
- **Test:** `activity sweep bridge ownership > readiness timeout reaps the child and
  removes copied credentials (ignores TERM: %s)`
- **File:** `tests/unit/activity-sweep-bridge.test.ts`
- **Failure:** process-group cleanup `kill() failed: EPERM` after 132 to 217 ms, on
  macOS only.
- **First recorded in:**
  [6063](../aggregate-validation-runs/6063-prompt-navigator-aggregate-host-load.md)

## Resolution (2026-12-31)

- **Root cause:** the test read the child's `signalCode` as soon as the bridge had
  given up. The bridge waits at most 50 ms for the child to go, so the child could
  still be ending and the signal still be unset. The test then failed and its
  cleanup signalled the process group of a child that had just died. That macOS
  answers this with `EPERM` is an inference; it was not observed here.
- **Fix:** the test waits for the child's `exit` before it reads the signal.
- **Reproduced:** no — the recorded message needs macOS, and Linux did not show the
  race. If it returns on macOS, reopen this case.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8 on Linux.
