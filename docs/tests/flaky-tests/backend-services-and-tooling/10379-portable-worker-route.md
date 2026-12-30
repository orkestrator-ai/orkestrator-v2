# Portable worker route change during validation

- **ID:** 10379
- **Status:** resolved
- **Test:** `pair, attach, re-pair the same installation and refuse command handover on both ends`
- **File:** `apps/backend/src/core/portable-worker.test.ts`

On 2026-12-17 at base `39ad777f0cc45f829419ea46df2869956fc59428`,
`mise run test` (Bun 1.4.4, four backend workers) reported
“Expected promise that rejects” for the change to a different origin without
a fresh code after 12.68 ms. The automatic one-worker isolated rerun passed.
The run began at 01:24:12 GMT and both the service and test were edited at
01:27:39 while it was running. An earlier version of the service loaded by
a worker before the new assertion was added could explain the discrepancy.
Check for recurrence on a stationary checkout. Keep the rejection assertion.

Later on 2026-12-17 at the same base the focused file passed all 40
repetitions (`--parallel=2 --rerun-each=40`, 160 tests) and the full
`mise run test` rerun passed with the service and test held fixed.

## Resolution (2026-12-30)

- **Root cause:** the run began before the service and its test were edited,
  so a worker loaded the old service and the new test. This is a run over a
  changing checkout, not a race in the product.
- **Fix:** none needed. The rejection assertion is unchanged.
- **Reproduced:** yes — running today's test against a copy of the service
  without the origin check gives the recorded message, “Expected promise that
  rejects”, after 11.44 ms (recorded: 12.68 ms). With the check in place the
  case passes.
- **Stress:** the 2026-12-17 run on a still checkout passed 40 of 40. The job
  logs of 426 failed CI runs from 2026-12-08 to 2026-12-30 were searched, and
  this case does not appear.
