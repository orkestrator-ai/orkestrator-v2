# Missing Docker probe log in the replacement timeout test

- **ID:** 10342
- **Status:** open
- **Test:** `replacement copy failure classification > a copy stream failure probes Docker: exec sleep 30`
- **File:** `apps/backend/tests/container-replacement.test.ts:1029`

## Observation (2026-12-16)

On macOS with Bun 1.4.4 at `5c4ad93f2` (base
`7da8e2f13f55518e20f7e927d162fd6c0a043048`), `mise run test:all` ran two
backend workers in the contention-sensitive workspace group. At 606.09 ms
the fake Docker log was empty. The test expected
`version --format {{.Server.Version}}` followed by a newline. The group hit
its 30-minute watchdog with three reported failures before the backend printed
totals. The eight other non-iOS groups passed.

The isolated command below passed all 63 tests in 34.64 s. The aggregate's
own isolated retry then reproduced the failure at 606.44 ms, with 62 passes
and one failure in 34 s.

```sh
mise run test:logged -- --name container-replacement --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-replacement.test.ts --parallel=1 --only-failures
```

The hanging fake has 500 ms to log the probe before the timeout. The empty
log is consistent with a delayed shell start. Measure spawn and first write
under contention to distinguish that from a missing probe.
