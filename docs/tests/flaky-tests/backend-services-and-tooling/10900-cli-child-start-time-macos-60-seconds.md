# Reading a real child's start time took 60 seconds on macOS

- **ID:** 10900
- **Status:** open
- **Date observed:** 2026-11-16
- **Test:** `process start reader > reads a real child's start time on this host`
- **File:** `packages/cli/tests/client-descriptor-process.test.ts`
- **Failure:** timed out at 60,002 ms (2026-11-16) and 60,001 ms (2026-12-19), both on
  macOS; the runner then reported one dangling process.
- **First recorded in:**
  [6063](../aggregate-validation-runs/6063-prompt-navigator-aggregate-host-load.md)

Taken over from the settled run
[6063](../aggregate-validation-runs/6063-prompt-navigator-aggregate-host-load.md),
which holds the commands. The owner passed alone within 213 ms after the second
failure.

## What is known (2026-12-31)

- The test starts a child and reads its start time through `ps`. On Linux the
  complete owner passed every run under load on the present code, with its
  macOS-only case skipped.
- A wait of exactly the test's whole budget, with a child left over, is a hang and
  not slowness. Whether the test's child or `ps` hung is not recorded.

**Still missing:** a macOS run that shows which of the two processes was left. No
limit was changed: a longer one would only hide the hang.
