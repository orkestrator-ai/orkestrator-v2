# The quit log reports a backend wait of 3001 ms

- **ID:** 10764
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `real SIGTERM and a repeat finish Electron shutdown despite an unload veto and a slow backend`
- **File:** `e2e/agent-testing/quit-signals-electron.spec.ts:109`

## Observation

- **Command:** `mise run test:agent:electron`'s script with `--shard=1/3`, one
  worker, base `8bc654a5b`, a shared Linux host (x86_64, 16 cores), load average 40 to
  280. 54 passed, 3 skipped, 1 failed.
- **Failure:** the `quit.signal-received` record held `backendWaitMs: 3001` where
  the test expects 3000. The quit itself was right.

## Resolution (2026-12-30)

- **Root cause:** `quit-signals.ts` logged `Math.ceil((t + 3000) - t)`. With a
  fractional clock that difference can be 3000.0000000000005, which rounds up to
  3001. It does so for 3.7% of random clock values, so load has no part in it.
- **Fix:** the log rounds to the nearest millisecond. The timers did not change.
- **Reproduced:** yes. A new case in `apps/desktop/tests/quit-signals.test.ts` sets
  the clock to 2.2, which logged 31 for a wait of 30 before the fix.
- **Stress:** not needed: the arithmetic is exact and the case fixes its input.
