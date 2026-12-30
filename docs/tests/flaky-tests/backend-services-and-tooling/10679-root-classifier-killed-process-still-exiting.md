# A process the root classifier killed still shows as running

- **ID:** 10679
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `8bc654a5b`, on branch `test-wait-optimization-80530541e1d5-r1`
- **Test:** `SIGTERM reaps a live classifier group without starting another test or writing the list`
- **File:** `tests/unit/root-classifier.integration.test.ts`
- **Original command:** `mise run test:files` with 16 named files in a
  pipeline's Test step (`--parallel=4`), on a 16-core Linux host with other work.
- **Failure:** `ps` gave the state `RN` for the killed descendant, where the
  test expects no process or a zombie.
- **Isolated rerun:** the case passed 15 of 15 alone under
  `bun scripts/test-under-contention.ts --burners 4`, before the fix.

## Resolution (2026-12-30)

- **Root cause:** the classifier sends SIGKILL to its group and returns once the
  group's output pipes close. A killed process closes its files before the OS
  has finished ending it, so for a moment `ps` can still show it as running. The
  test looked once. This follows from the code and the recorded state; the
  moment itself was not caught again.
- **Fix:** the test looks again for up to 2 s. Nothing else ends that process,
  so one the classifier did not kill still fails the test.
- **Reproduced:** no. It needs a look inside the few moments in which the
  process is ending, and 15 contended runs did not hit it.
- **Stress:** none after the fix beyond one pass of the whole file (2 of 2),
  which is weaker evidence than a reproduction.
