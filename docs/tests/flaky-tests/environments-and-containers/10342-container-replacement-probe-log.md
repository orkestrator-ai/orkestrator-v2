# Missing Docker probe log in the replacement timeout test

- **ID:** 10342
- **Status:** resolved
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

## Investigation (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0. The recurrence check against
`origin/main` reported open. CPU burners on this host run unpinned.

## Resolution (2026-12-16)

- **Root cause:** The 500 ms probe budget includes shell startup. A timeout can classify
  the outage correctly without the child ever reaching its first log write.
- **Fix:** In `container-replacement.test.ts`, spy on the real runner for the hanging
  probe only. Assert one exact Docker invocation, its 500 ms bound, the timed-out
  rejection and the resulting classification. Restore the spy in `finally`. Completing
  fakes still check child logs.
- **Reproduced:** yes — delayed the fake by 800 ms before its first write.
  `mise run test:logged -- --name probe-before --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./tests/container-replacement.test.ts -t 'a copy stream failure probes Docker: exec sleep 30' --rerun-each=3`
  failed 3/3 with the empty log. The same startup delay before the hanging command
  passed 3/3 after the change.
- **Stress:**
  `mise run test:logged -- --name probe-stress --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bash -ec 'for i in {1..4}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./tests/container-replacement.test.ts; done'`
  passed 4/4 complete owners, 252/252 tests.
