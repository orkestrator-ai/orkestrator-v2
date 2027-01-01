# The throttle's backpressure test reaches its 15 s deadline

- **ID:** 10911
- **Status:** open
- **Date observed:** 2026-12-31
- **Test:** `a paused destination bounds the throttle and backpressures a sustained producer until drain`
- **File:** `tests/unit/preview-latency-baseline.test.ts`

## Observation

- **Command:** `mise run test` in the Test step of `flaky-app-tests-10c342c8be06-r1` at
  `9bd176d81`, merge base `fdc1f5c3e`, on a 16-core x64 Linux machine with
  every worker slot taken, most of them by other projects.
- **Failure:** test timeout at 15.0 s, with no failed assertion.
- **Earlier:** passed in five `mise run test` runs on this branch on 2026-12-30
  and 2026-12-31 (0.85 to 0.99 s, 0.7 s of it fixed waits). The branch changes
  neither the test nor `scripts/preview-latency-baseline.ts`.
- **Reruns:** the owning file has not been rerun alone.

## Hypothesis (unproven)

Either a starved host moved 32 MiB through the throttle about a hundred times
slower than usual, or the pipe stopped: a missed `drain` or write callback in
`throttledPipe` would leave the source paused for good. The timeout does not say
which. On the next failure, record the throttle's `upBytes` and `queuedBytes` at
the deadline: a count that no longer moves means the second.
