# The live initialization read had not started after 200 file reads

- **ID:** 10910
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `probes after every live initialization read times out`; it took down
  `the model catalogue comes from the running CLI's initialize answer`, the next
  test in the file.
- **File:** `bridges/claude-bridge/src/services/live-claude-control.test.ts`

## Observation

- **Command:** `mise run test` in the Test step of `flaky-app-tests-10c342c8be06-r1` at
  `9bd176d81`, merge base `fdc1f5c3e`, on a 16-core x64 Linux machine with
  every worker slot taken, most of them by other projects.
- **Failure:** `toHaveBeenCalledTimes(1)` received 0 after 13 ms, then the next
  test timed out at 60 s. Every other bridge test passed.
- **Earlier:** both passed in five `mise run test` runs on this branch on
  2026-12-30 and 2026-12-31 (29 to 147 ms). The branch changes no bridge code.

## Resolution (2026-12-31)

- **Root cause:** the catalogue checks the CLI's files before it reads from a
  running CLI. The test gave those checks 200 `stat` calls of its own to finish,
  which took 13 ms here, less than the checks needed. It then failed with the
  catalogue read still under way, and that read reached into the next test.
- **Fix:** the test waits for each read to start, then advances the fake clock
  by one read deadline. The assertions on the number of reads and on the probe's
  answer are unchanged.
- **Reproduced:** no; the failed run is the evidence.
- **Stress:** none run.
