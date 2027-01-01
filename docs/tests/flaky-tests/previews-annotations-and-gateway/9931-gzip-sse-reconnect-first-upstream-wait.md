# Gateway gzip SSE reconnect: first request did not reach upstream in 2 s

- **ID:** 9931
- **Status:** resolved
- **Date observed:** 2026-11-10

Test: `gzip proxied event stream directly > a reconnect sends its cursor upstream and starts a fresh gzip stream`
in `apps/backend/tests/gateway-sse-gzip-routes.test.ts`.

No existing index entry matched this test or file; this records a new case,
not a counted recurrence.

## Observation

- **Branch:** `fix-failing-ci-7f55df7c3a91-r1`, base `2aad83a37` (`main`).
  The run's working tree only added two files to the root test group's path
  list and changed nothing under `apps/backend`.
- **Original command:**
  `mise run test:logged -- --name full-suite -- mise run test` (default tier,
  all groups concurrently on the local Linux host).
- **Failure:** `Proxy never reached the upstream`, thrown by `waitUntil`
  (`apps/backend/tests/gateway-test-harness.ts:324`, default 2,000 ms) at the
  test's first wait (line 711), 2,115.22 ms. The stream was opened through a
  freshly started gateway; the upstream had recorded no response yet.
- **Counts:** backend 18,238 passed, 147 skipped, 1 failed; 18,386 tests
  across 1,254 files in 410.48 s. The workspace group ran 517.8 s beside the
  web package's 993-file run (490.18 s). Evidence:
  `orkestrator-test-run.KeMHDa/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  under the host temporary directory.

## Isolated rerun

The unchanged owner passed alone, exit 0, 6.2 s (passing output removed;
counts not retained):

```sh
mise run test:logged -- --name gzip-sse -- bun --cwd=apps/backend test ./tests/gateway-sse-gzip-routes.test.ts --preload ../../tests/setup-node.ts --parallel=1
```

## Assessment

The first proxied request through a new gateway took longer than the
harness's 2 s default under aggregate load. Whether the delay was in the
gateway's route open, the proxy's upstream connect or the test host is
unconfirmed. The same file did not fail in the CI runs reviewed for this
branch. No budget, assertion or retry was changed for this record.

## Next evidence

If it recurs, record which phase the proxy reached (route open, upstream
connect, first byte) before changing the 2 s default; a slow-machine user
reconnecting would see the same delay.

## Recurrence 2026-11-13

Counted with `mise run flaky:recurrence -- 9931 --base 17d28238c` (verdict:
open, record as a recurrence). Same failure in a sibling test of the same
file, so it is recorded here rather than as a new case.

- **Branch:** `claude-session-error-2c23b6960226-r1`, base `17d28238c`
  (`main`), tested commit `1f8261920`. The branch changes the Claude session
  read budget (`apps/backend/src/core/http-bridge/`) and the Claude bridge's
  background-task snapshot; the test reaches `http-bridge/provider.ts` only
  through six imports and exercises no Claude session read.
- **Test:** `gzip proxied event stream through an HTTP/1.1 proxy > a client
  with no header streams identity and takes no compressor`.
- **Original command:** `mise run test:logged -- --name review-default-tests
  -- mise run test` (default tier, all groups concurrently, local Linux host).
- **Failure:** `Proxy never reached the upstream`, thrown by `waitUntil`
  (`apps/backend/tests/gateway-test-harness.ts:328`) at the test's first wait
  (`gateway-sse-gzip-routes.test.ts:768`), 2,047.86 ms.
- **Counts:** backend 18,153 passed, 143 skipped, 1 failed; 18,297 tests
  across 1,280 files in 279.95 s, beside the web group's 14,732 tests
  (356.62 s).
- **Isolated rerun:** passed alone, exit 0, 5.9 s:
  `mise run test:logged -- --name gateway-sse-gzip-rerun -- bun --cwd=apps/backend test tests/gateway-sse-gzip-routes.test.ts --parallel=2`.

Two tests in this file now fail at the same first upstream wait under
aggregate load, which points at the gateway-plus-proxy start-up rather than
either test's own assertions. Cause still unconfirmed.

## Resolution (2026-11-15)

- **Class:** the test's own deadline (B).
- **Root cause:** every wait in the file goes through `waitUntil` (`apps/backend/tests/gateway-test-harness.ts`), whose 2 s default deadline is a wall-clock bound on a gateway proxying its first request; under aggregate load that took more than 2 s. Every caller waits for a state the gateway will reach; none asserts a condition stays false.
- **Fix:** the default is now `WAIT_UNTIL_HANG_WATCHDOG_MS` (30 s), named and commented as a hang watchdog below the 60 s test budget (`tests/default-test-timeout.ts` (a 60 s per-test and hook hang watchdog in both shared preloads, replacing Bun's 5 s default)). The signal each wait observes is unchanged.
- **Reproduced:** no — the unchanged code passed under the same contention; the evidence is the removed deadline, not a reproduced failure, which is weaker.
- **Stress:** `mise run test:logged -- --name gw-cont3 -- bun scripts/test-under-contention.ts --core 4 --burners 6 -- bash -c 'cd apps/backend && bun test tests/gateway-events.test.ts tests/gateway-proxy.test.ts tests/gateway-sse-gzip-routes.test.ts --preload ../../tests/setup-node.ts --parallel=1'` passed (65.9 s); each file also passed alone with `--rerun-each=2` (208, 66 and 190 tests).

## File-level observation 2026-12-06

`mise run flaky:recurrence -- 9931 --base 5124c9a58 --registry-ref origin/main`
confirmed that the tested base includes fix `6302f96c69`. The test name and
failure signature are unknown. This observation leaves the case resolved
until a matching failure is identified.

- **Branch:** `concurrency-overlap-test-4ee8277950fb-r1` (efficiency item
  3004), base `5124c9a58` (`main`), tested commit `04809f4ec`. The branch
  changes only the root test group's preloads and the aggregate runner; it
  does not touch `apps/backend`.
- **Original command:** the item's V-1 experiment, repeat 3 of 3, on
  Linux host B (16 cores, 62 GiB): two complete default-tier aggregates started
  5 s apart from two worktrees of the same commit, each
  `ORKESTRATOR_TEST_SKIP_GUARDS=1 ORKESTRATOR_TEST_ALLOW_CONCURRENT=1 bun scripts/run-logged.ts --show-output -- bun scripts/test-all.ts`,
  with the host aggregate lock lifted for the experiment only. The failure was
  in the first worktree's workspace group (backend `test:workspace`, four
  workers), which ran 360.8 s.
- **Host:** load average peaked at 24.9 (mean 22.1), CPU pressure
  `some avg10` peaked at 33.9 %; no memory pressure, no core dumps.
- **Test and message:** not retained. They were in the part of the group log
  the runner keeps only in its failure artifact directory, which this work was
  not permitted to read. Whether it was the same first-upstream wait is
  therefore unknown.
- **Isolated rerun:** the aggregate's own rerun of the file alone passed
  (3.5 s). A contention run afterwards also passed, 475 pass, 0 fail, 36.2 s:
  `mise run test:logged -- --name sse-gzip-contention --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -c 'cd apps/backend && bun test tests/gateway-sse-gzip-routes.test.ts --preload ../../tests/setup-node.ts --parallel=1 --rerun-each=5'`.

The 2026-11-15 fix raised the harness's wait to a 30 s watchdog, so if this
was the same wait the gateway took longer than 30 s, or the failure is a
different one. It did not fail in the three serial baseline runs on the same
host and commit.
