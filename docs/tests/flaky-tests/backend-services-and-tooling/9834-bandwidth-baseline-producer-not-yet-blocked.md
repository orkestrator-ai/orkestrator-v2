# Bandwidth baseline's blocked producer still writing 500 ms in, under load (`apps/backend/src/remote-bandwidth-baseline.test.ts`)

- **ID:** 9834
- **Status:** resolved
- **Date observed:** 2026-11-13
- **Base:** `263eea27df362cf541cb9bde9adf7ec4fec1f5fd`.
- **Observed head:** branch `test-core-count-2ea1f7178998-r1` at `ee178dafc`
  (test wall-time work: test splits, injected test intervals, scheduler CPU
  learning). It does not touch `apps/backend/src/remote-bandwidth-baseline.test.ts`
  or the throttle it exercises.
- **Test:** `raw socket and link > blocked downstream stays bounded and backpressures the producer`
  (`apps/backend/src/remote-bandwidth-baseline.test.ts:435`).
- **Failure:** `expect(produced).toBe(before)` expected 123207680, received
  132857856 (715.29 ms): the producer was still writing 200 ms after a fixed
  500 ms sleep that assumes backpressure has fully engaged by then.
- **Original command:** Multi Review preparation's `mise run test:full`
  (default worker plan, exit 1 after 1369.4 s) on a Linux host shared with
  other worktrees' validation. The same run also failed the WebKit engine
  parts (missing host libraries), `tmux-session.test.ts` (case
  [9933](9933-claude-mcp-parser-untrusted-mise-config.md)) and two cases that
  fail on the target branch's CI.
- **Isolated rerun:** `mise run test:logged -- --name remote-bandwidth-alone -- bun test --cwd apps/backend ./src/remote-bandwidth-baseline.test.ts --parallel=1`
  passed unchanged in 4.4 s.
- **Evidence:** `validation-10.stdout.txt` in that review's validation
  artifacts (`.orkestrator/review-artifacts/review-validation-44c03bff-…`).

## Hypothesis

Not established. The assertion is a fixed sleep followed by a negative check
(nothing more was produced), which only proves backpressure engaged within
500 ms. On a loaded host the throttle's queue and the paused client's socket
buffers may take longer to fill, so the producer is legitimately still
filling them when `before` is read. A fix would wait for the producer to stop
(for example `produced` unchanged across consecutive drain checks, or the
throttle reporting its queue full) before taking `before`, rather than
raising the sleep. No test, assertion, timeout or skip was changed.

## Resolution (2026-11-13)

- **Root cause:** the test read `before` after a fixed 500 ms sleep and then
  asserted nothing more was produced in the next 200 ms. Backpressure engages
  only once the throttle's 64 KiB queue and both sockets' kernel buffers are
  full; with the test's process starved of CPU, filling them takes longer
  than 500 ms, so the producer was legitimately still writing when `before`
  was read.
- **Fix:** `apps/backend/src/remote-bandwidth-baseline.test.ts` waits until
  `produced` has stayed unchanged for 100 ms (`waitForQuietCounter`, failing
  with `counter still changing after 4000 ms` inside the test's 5 s budget)
  before reading `before`; the 200 ms unchanged check, the buffer bounds and
  the resume check are unchanged. A producer that is never backpressured never
  goes quiet: with the throttle's 64 KiB read bound removed, the test fails
  with `counter still changing after 4000 ms`.
- **Reproduced:** yes — the unchanged test under
  `bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/backend ./src/remote-bandwidth-old-repro.test.ts -t "backpressures the producer" --rerun-each=10`
  (a copy of the file as of `74f4e1efc`) failed 5 of 10 with the recorded
  `expect(produced).toBe(before)` mismatch at about 700 ms; the fixed file
  passed under the same condition.
- **Stress:** `mise run test:logged -- --name bandwidth-new-contention2 -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/backend ./src/remote-bandwidth-baseline.test.ts -t "backpressures the producer" --rerun-each=20`
  passed 20 of 20; the whole file with `--rerun-each=5` passed alone.

## Recurrence (2026-12-19)

- **Base and observed head** were `f4f3297a4f5963dfa747157c4d7492dfdfa01462` on main.
  `mise run flaky:recurrence -- 9834 --base f4f3297a4 --registry-ref origin/main`
  confirmed that the base contains the earlier fix, `dc90609bf` (#2232).
- **Command** was CI run 50523819308, `ORKESTRATOR_TEST_GROUPS=backend ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:full`,
  Linux, Bun 1.5.0, two workers in the affected group. There were 4,614 passes,
  3 failures and 226 skips across 294 files.
- **Failure** in the same test at line 460 after 345.09 ms. The producer
  advanced from 5,373,952 to 7,405,568 bytes during the 200 ms check.
  CI's single-worker rerun of `apps/backend/src/remote-bandwidth-baseline.test.ts`
  also failed (4.7 s). The unchanged file passed 26 of 26 in the macOS
  focused run. Repeating the case on Linux reproduced both outcomes.

## Resolution (2026-12-19)

- **Root cause.** The 100 ms quiet period introduced in #2232 could start
  during a temporary pause in production while the throttle was still
  forwarding bytes. After resume, a fixed 150 ms sleep could also expire
  before the socket buffers drained.
- **Fix.** The benchmark throttle exposes whether a downstream write is
  waiting for drain. The test counts quiet time only while both writers
  are backpressured. It still requires 200 ms without production, positive
  buffering and the same 256 KiB peak bound. It now requires the producer
  to advance on the first drain after resume within the existing test timeout.
- **Reproduced.** Yes. With a 160 ms pause after the first write the old
  check failed in 321.32 ms. Waiting for both writers passed three of three
  under that delay. Without injection, the isolated case on Linux arm64
  failed once in three attempts on `oven/bun:1.5.0-alpine` (6,275,072
  versus 7,716,864 bytes in 413.93 ms). The old case passed eight of eight
  on `oven/bun:1.4.5-slim`. These images also differ in libc, so this
  comparison alone cannot attribute the race to Bun. The first fix passed
  12 runs, then failed twice in 40 at the resume check (718.79 and
  741.91 ms), prompting the drain assertion.
- **Stress.** On Linux arm64, `bun test ./remote-bandwidth-baseline.test.ts --parallel=1 --rerun-each=60`
  in `oven/bun:1.5.0-alpine` passed 60 of 60 (38.43 s). The isolated
  fixture used the case, cleanup, counter helper and throttle from the
  checkout with only their required imports. On macOS,
  `mise run test:logged -- --name bandwidth-drain-stress --show-output -- bun test --cwd apps/backend ./src/remote-bandwidth-baseline.test.ts --parallel=1 -t "backpressures the producer" --rerun-each=20`
  passed 20 of 20. `mise run test:files -- apps/backend/src/remote-bandwidth-baseline.test.ts`
  passed all 26 tests.
