# Remote shell test interrupts the shell before its `sleep` exists

- **ID:** 10487
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Base commit:** `3779490eac7c89a1dd2dc3286ebe7d4c6e56aa29`
- **Test:** `agent MCP through authenticated node invokes to a real PTY, interrupt, close, metadata-only audit`
- **File:** `apps/backend/src/core/nodes/remote-access.test.ts`
- **Original command:** `mise run test` in a Build pipeline's package validation on macOS.
- **Failure:** After 4,541 ms, `waitForOutput("done-456")` answered `false`
  (line 217): the command written after the interrupt printed nothing in time.
- **Suite counts:** 50,608 tests, 50,369 pass, 2 fail, 237 skip. The other
  failure is [10497](../native-agents-and-transcripts/10497-opencode-job-stop-settle-window-under-load.md).
- **Isolated rerun:** `mise run test:files -- apps/backend/src/core/nodes/remote-access.test.ts` passed (6 tests).

## Resolution (2026-12-22)

- **Root cause:** a test race, not lost input. The test wrote
  `printf 'sample-%s\n' 123; sleep 10` and sent Ctrl-C as soon as it read
  `sample-123`. The shell prints that marker itself, before it starts `sleep`,
  so under load the interrupt could arrive while no job was in the foreground.
  `sleep` then ran for its whole 10 s with the next command queued behind it,
  and the test waits a little over 1 s.
- **Reproduced:** yes. Twelve parallel loops of the unchanged test, polling for
  longer, saw the marker within 50 ms in 114 of 135 runs and at 10.0 to 10.2 s
  in the other 21. With the original wait, 3 of 16 parallel runs failed on
  line 217.
- **Fix:** the job that gets interrupted prints the marker
  (`sh -c "printf …; exec sleep 10"`), so reading it proves the job is running.
  No wait was lengthened.
- **Stress:** the same twelve parallel loops on the fixed test: 132 runs, all
  passed, at a load average of about 47.
