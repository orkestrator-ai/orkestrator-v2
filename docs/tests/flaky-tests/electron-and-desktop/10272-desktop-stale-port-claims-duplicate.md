# Concurrent launchers receive a duplicate agent-tools port

- **ID:** 10272
- **Status:** resolved
- **Test:** `--agent-tools-port auto > launchers replacing the same stale claims at the same time each get a different port`
- **File:** `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts:133`

## Observation (2026-12-12)

- **Branch base:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`. The run included `origin/main` at `3f28358e7`.
- **Aggregate:** `mise run test` on Linux. The contention-tolerant workspace group had six worker slots and reported 47,475 passes, one failure and 187 skips. The test took 4.82 ms and returned five distinct ports for six concurrent launchers.
- **Isolated rerun:** The aggregate runner reran `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts` alone with one worker slot. The file passed in 308 ms. The aggregate retained its failing exit status.

The duplicate was observed while launchers replaced stale claims. The available logs do not establish which claim operation allowed the duplicate.

## Recurrence (2026-12-13)

- **Branch base:** `7b778826866dfece4c650a7f6c090b4ac4b19cc0` (branch `backend-credential-reconciliation-f43a2590a0db-r1`, whose changes do not touch `apps/desktop`). `mise run flaky:recurrence -- 10272 --base 7b778826866dfece4c650a7f6c090b4ac4b19cc0` reported the case open with both cited commits ancestors of the base.
- **Aggregate:** `mise run test` on Linux. The contention-tolerant workspace group had six worker slots and reported 48,237 passes, one failure and 187 skips. The test took 13.19 ms; line 133 expected 6 distinct ports and received 5.
- **Isolated rerun:** The aggregate runner reran `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts` alone with one worker slot. The file passed in 291 ms. The aggregate retained its failing exit status.

## Resolution (2026-12-16)

- **Root cause.** A launcher could read a stale claim, then rename its live
  replacement out of the way before checking the contents. Another launcher
  could claim the missing file after the first winner had returned its port.
- **Fix.** `agent-tools-port-claims.ts` now takes a per-port process lock
  before comparing and removing a claim. The exclusive link still selects
  the one publisher that can fill a vacant port.
- **Reproduced.** No duplicate in 1,000 pre-fix macOS iterations. The held-lock
  regression did show that the old code replaced a claim during an exclusive
  check. The new test verifies the claim survives and is reusable after unlock.
- **Stress.** All 100 runs passed on macOS with six competing profiles per run.
- **Review follow-up.** A contended retire lock no longer fails the whole
  `auto` choice: that port is skipped and named in the exhausted-range
  message, while an exact `--agent-tools-port` and a launcher that cannot
  release its own claim still fail explicitly. A claim that a launcher from
  an older commit (no lock) moves aside between the locked read and the
  unlink is re-read once it settles instead of escaping as `ENOENT`.

```sh
mise run test:logged -- --name ports-stress --show-output -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./scripts/dev/agent-tools-port-claims.test.ts --parallel=1 --rerun-each=100 --test-name-pattern='replacing the same stale' --only-failures
```

## CI evidence before the fix (2026-12-16)

Run 49760334234, job 153293382350 on #2848, base `44e7ae5c1`. The recurrence check against origin/main reported open. `ORKESTRATOR_TEST_GROUPS=workspace mise run test:full`, three workers, 27,345 passed, 37 skipped and one failed. Five ports for six launchers after 5.90 ms. The one-worker CI rerun passed alone in 310 ms. This is the same observation in 10270 and 10272. The stress command above passed 100/100 again on the repaired branch based on `7da8e2f13`.
