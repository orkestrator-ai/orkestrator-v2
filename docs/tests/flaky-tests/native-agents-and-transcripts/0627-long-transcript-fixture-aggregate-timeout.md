# Long transcript fixture exceeds its aggregate deadline

- **ID:** 0627
- **Status:** open
- **Test:** `long transcript fixture > bounded concurrency and queues; caches converge within bounds over 20 scroll/expand cycles`.
- **Owner:** `apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx:309`.
- **Observation date:** 2026-10-21.
- **Original command:** `mise run test:logged -- --name complete-tests -- mise run test`.
- **Workers:** workspace/root/bridge/protocol groups reserved 4/1/2/1 slots;
  web used two isolated Bun workers. Other worktree validations and browser
  checks were active on the host.
- **Web aggregate counts:** 8,550 passed, 10 skipped, two failed and one error
  across 8,562 tests in 517 files (506.60 s).
- **Evidence:** `orkestrator-test-run.RzbPLB/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  under the host temporary directory.
- **Failure:** Bun reported `this test timed out after 120000ms` at 120,689.26 ms.
- **Owning-file rerun:** `mise run test:logged -- --name long-transcript-rerun -- bun --cwd=apps/web test ./src/components/chat/rich-transcript.long-fixture.test.tsx --parallel=1 --only-failures`
  passed unchanged (three tests, exit 0, 89.7 s logged).
- **Assessment:** confirmed intermittent deadline failure. Host scheduling or
  fixture cost under load may contribute; the rerun does not establish a cause.
  No assertion, timeout or skip changed.

## Two-column report main merge — 2026-10-21

The long fixture exceeded 120 seconds (120,789.83 ms) in the aggregate; the complete unchanged owner passed in 23.5 seconds (`merge-long-transcript-owner`). See [0629](../aggregate-validation-runs/0629-two-column-main-merge-validation.md) for commands, worker configuration, counts and evidence. No source, assertion, timeout or skip changed.


## Machines settings main merge — 2026-10-22

- **Original command:** the testing guide's GNU-tool PATH with `mise run test:logged -- --name merge-tests -- mise run test`, initially merging `c17f1c8d5` into `814afe472`. Workspace/root/bridges/protocol reserved 4/1/2/1 slots; web used two isolated workers alongside browser and Docker validation.
- **Failure:** the 20-cycle case exceeded 120000 ms (120236.07 ms). The overall run was interrupted to include newly published main commits, so its workspace coverage is incomplete and no final workspace counts are claimed.
- **Complete unchanged owner on the refreshed merge (`7e051d955`):** `mise run test:logged -- --name merge-long-owner -- bun test --cwd apps/web ./src/components/chat/rich-transcript.long-fixture.test.tsx --parallel=1 --only-failures` passed all three cases, exit 0 in 19.9 s.
- **Evidence:** `orkestrator-test-run.x69ru0/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` and outer `orkestrator-test-run.zXH9t0/merge-tests.log.gz` below the host temporary directory.
- **Assessment:** confirmed intermittent deadline recurrence; contention remains a hypothesis. No implementation, assertion, timeout or skip changed.

## MCP overlay review validation — 2026-10-23

`mise run test:logged -- --name repository-tests -- mise run test` exceeded this owner's existing 120-second deadline at 120475.64 ms, followed by a missing `Details 58` assertion from the timed-out work. Web reported 8836 passed, ten skipped, one failed and one error. The complete unchanged three-case owner passed with `mise run test:logged -- --name transcript-owner -- bun test --cwd apps/web ./src/components/chat/rich-transcript.long-fixture.test.tsx --parallel=1 --only-failures` (exit 0, 9.0 s). No assertion, timeout or skip changed. Evidence: host temporary directory `orkestrator-test-run.ZHucAO/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`; outer `orkestrator-test-run.MYw34M/repository-tests.log.gz`. Contention remains a hypothesis; the aggregate remains failed.

### Investigation — 2026-11-06

- Profiled at load average 21-25: one run took 44 s. The 400 `scroll()` acts accounted for 29.2 s (about 73 ms each, React rendering two windowed transcripts), the 201 `settle()` waits for 7.5 s and the clicks for the rest. The work is CPU-bound with no race, so the 120 s budget is breached once the host is 3-4x more contended than in this run. Options for a fix: move the case to the slow tier, or reduce the cycle count. The second weakens the "stays at its bound for every later cycle" check, so neither was applied here. Status stays open.

## Partial hardening, still open — 2026-11-15

`settle()` waited at most 3 s for the render scheduler to drain; that bound is
now `ASYNC_UTIL_HANG_WATCHDOG_MS` (30 s, `apps/web/src/test/async-util-hang-watchdog.ts`),
a hang watchdog on a drain that always completes. The recorded failure is the
case's own 120 s budget over CPU-bound work (400 `scroll()` acts, about 73 ms
each at load 21–25), which has no completion signal to wait on instead. The
two options from 2026-11-06 still stand: move the case to the slow tier, or
cut the cycle count (which weakens the "stays at its bound for every later
cycle" check). Neither was applied; the owner passed alone after this change.

## Resolution (2026-12-08)

- **Root cause:** the case is CPU-bound with no completion signal to wait on
  (400 `scroll()` acts of about 73 ms each at load 21–25, measured
  2026-11-06), and every recorded failure was in the default aggregate
  (`mise run test`), which ran it beside the other workspace, root, bridge
  and protocol groups. Under that contention it took over 120 s; alone it
  took 9–90 s.
- **Fix:** `beb1ec4c8` (#1365, 2026-10-28) moved this file to the slow tier
  (`SLOW_TESTS["apps/web"]` in `scripts/test-tiers.ts`, comment: "UI files
  whose whole purpose is a long or real-time fixture"), so the default
  aggregate no longer runs it; `mise run test:slow` and CI's
  `mise run test:full` do. That is the first option the 2026-11-06
  investigation listed; the investigation did not notice it was already in
  place. The last recorded failure is 2026-10-27, the day before; none since.
  `6302f96c6` (#2306) also replaced the 3 s `settle()` bound with the shared
  hang watchdog. No assertion, cycle count, budget or skip changed in this
  resolution.
- **Reproduced:** no — the breach needs about five times the slowest duration
  measured here (below), and the condition that produced it (the default
  aggregate's parallel groups) no longer includes this file.
- **Stress:** five fresh processes of the complete owner under
  `bun scripts/test-under-contention.ts --burners 16` (macOS arm64, 18 cores,
  burners unpinned, host load average 37–43), on `922113751`:
  `mise run test:logged -- --name n0627-fresh2 -- bun scripts/test-under-contention.ts --burners 16 -- bash <loop running bun test --cwd apps/web ./src/components/chat/rich-transcript.long-fixture.test.tsx five times with a JUnit report each>`
  passed 5 of 5 (3 tests each, 0 failures); the 20-cycle case took 20.9 to
  22.1 s against its 120 s budget.
- **Note:** `--rerun-each` cannot stress this file in one process: its
  `afterAll` restores the real `react-virtuoso` after the first pass, so every
  later pass runs without the windowed stand-in and fails at once on the
  missing `Details 8` toggle. Use fresh processes.

## Recurrence, reopened (2026-12-31)

- **Base:** `fb076263b`; `mise run flaky:recurrence -- 0627 --base fb076263b`
  reported a real recurrence, because the base contains `beb1ec4c8`.
- **Command:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx`
  on Linux, ten such runs side by side.
- **Failure:** both runs failed. The case was stopped by its limit of 120 s; the one
  recorded time is 121,114 ms. The other two tests of the file passed.
- **Assessment:** the same limit as before. The slow tier keeps the case away from
  the default run, but does not make it finish on a core shared with four busy
  loops. How long it needs there is not known, as the limit cut it off.
- **Status:** `open`. Nothing in the test changed.
- **Needed:** the time of a run without the limit under the same load, then a limit
  above it. Fewer cycles would weaken the check, as noted on 2026-11-06.

## Recurrence (2026-12-31, macOS)

macOS arm64, 18 cores, base `d2a95f4b3`, branch commit `c3dd4911d`, which does not
touch the test or its scripts. A pipeline's Test step ran `mise run test:slow`
three times. In the third the case was stopped by its limit (120,331 ms), with a load
average of 66 just after the run; the file then passed alone in 13.8 s. The other
two runs passed it. This is the same limit as above, and nothing in the test changed.
