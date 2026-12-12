# Concurrent launchers receive a duplicate agent-tools port

- **ID:** 10272
- **Status:** open
- **Test:** `--agent-tools-port auto > launchers replacing the same stale claims at the same time each get a different port`
- **File:** `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts:133`

## Observation (2026-12-12)

- **Branch base:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`. The run included `origin/main` at `3f28358e7`.
- **Aggregate:** `mise run test` on Linux. The contention-tolerant workspace group had six worker slots and reported 47,475 passes, one failure and 187 skips. The test took 4.82 ms and returned five distinct ports for six concurrent launchers.
- **Isolated rerun:** The aggregate runner reran `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts` alone with one worker slot. The file passed in 308 ms. The aggregate retained its failing exit status.

The duplicate was observed while launchers replaced stale claims. The available logs do not establish which claim operation allowed the duplicate.
