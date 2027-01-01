# `the same write is reported when the whole worktree is watched` misses its delivery deadline on a saturated `fseventsd`

- **ID:** 6613
- **Status:** resolved
- **Date observed:** 2026-11-05
- **Test:** `worktree watcher on this platform's real watch > the same write is reported when the whole worktree is watched`
- **File:** `apps/backend/tests/worktree-watcher-real.test.ts`
- **Host:** macOS arm64, Bun 1.4.4, `fseventsd` at 100 to 103% of a core with 17 days of uptime.
- **Original command:** `mise run test:logged -- --name worktree-watcher-real -- bun --cwd=apps/backend test ./tests/worktree-watcher-real.test.ts --preload ../../tests/setup-node.ts --parallel=1 --timeout=900000`, one worker, on the environment deletion branch at `a8ded1c7a`, whose helper process carries this file's watches on macOS.
- **Failure:** the test timed out at 180,046.80 ms, its budget of two 90 s delivery deadlines. An unhandled error followed between tests: `no change noticed in node_modules/pkg-1/lib`, from `expectNoticed`, which was still running.
- **Suite counts:** 14 passed, 1 skipped, 1 failed, 1 error, 16 tests in 1,053.53 s. Evidence: `orkestrator-test-run.NgcKtU/worktree-watcher-real.log.gz` under the host temporary directory.
- **Isolated rerun:** the same command with `--test-name-pattern "the same write is reported"` passed in 85.8 s.
- **Assessment:** the whole file ran alone, and the case failed and then passed alone, so the load came from outside the file. Other tests in the failing run needed up to 581 repeated writes before their first notice, which at 150 ms per write is close to the 90 s deadline. `removing the ignore rule makes node_modules visible again` needs the same `node_modules` event path and passed in that run, so the path itself works. Separate probes on this host saw independent Bun and Node processes get a first event 72 s in and about 44 events for the first 107 files, which fits [5061](5061-real-git-owner-saturated-fseventsd.md). A delivery slower than the deadline is the likeliest cause, but this run did not measure that write's own latency. The assertion and deadlines were left unchanged.

## Flaky sweep — 2026-12-08 (stays open)

Base `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`. Since this observation the owner changed in `d636a5ac0`,
`a584a4377`, `072c13ce3`, `6e7ec6d9d` and `08e22d577`. None of them changes
how fast `fseventsd` delivers. [9821](9821-worktree-watcher-real-in-process-watch-saturated-fseventsd.md)
saw the same host fail this file again on 2026-11-15/16 with all but
`08e22d577` in place, so no fix is on `main`. Not attempted on Linux host A
(x64, 16 cores): the failure needs a macOS host with a saturated `fseventsd`,
and Linux uses inotify. Needed: the same run on Mac A (Apple M5 Pro, 18 cores)
after the reboot listed in the [manual-test
checklist](../../../todo/manual-test/7568-manual-test-checklist.md) (the 8171
task 1 item), with `fseventsd`'s CPU recorded.

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

`mise run test:logged -- --name watch --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./tests/worktree-watcher-real.test.ts --rerun-each=3`
passed 54 tests with 9 existing Linux-only skips and no failures in 19.92 s. The three
burners ran unpinned. The affected cases ran in all three iterations and notices took
one or two writes. The initial `fseventsd` sample was 1.2% CPU on this internal-disk
Mac, far below the reported saturation. No late whole-tree event here. Needs first-event
latency and daemon CPU on the affected Mac when delivery stalls. This run cannot
establish a safe delivery deadline.

## Resolution (2026-12-30)

Reproduced at `fb076263b`, stressed at `8997172a5`; macOS 27.3 arm64, external APFS volume, Bun 1.5.0.

- **Root cause:** the test hid the event it was waiting for. `expectNoticed`
  wrote a new file every 150 ms, and the watcher names no paths for a burst of
  more than 256 (`WATCH_HINT_MAX_PATHS`). Once `fseventsd` had stalled for about
  40 s, everything arrived in one burst over that limit. The watcher reported
  "something changed", as it should, but the test looks for a name and went on
  to its deadline.
- **Fix:** `expectNoticed` rewrites a set of 32 files, so a burst stays under the
  limit however late it is. The deadlines and what counts as noticed are
  unchanged.
- **Reproduced:** yes — a temporary edit made the watch helper hold all events and
  hand them over together every 45 s, half the 90 s deadline. The old file failed
  with `no change noticed in src` at 90.4 s. The new one passed, noticing after
  296 and 295 writes.
- **Stress:** four copies of the file side by side under
  `bun scripts/test-under-contention.ts --burners 18`, five runs each: 20 of 20,
  load average 31. Eight more runs beside six processes creating and deleting
  about 10,000 files a second, with `fseventsd` at 100 to 206% of a core: 8 of 8.
- **Limits:** the old file also passed 8 of 8 beside that file churn, where the new
  file's runs saw every event within two writes. So a busy `fseventsd` is not enough; late
  delivery is what fails the test, and only the injection produced it here. The
  recorded log cannot show whether its event came in such a burst or truly took
  more than 90 s. The second would still fail, and would be a new observation:
  record the helper's raw events and when they arrived.
