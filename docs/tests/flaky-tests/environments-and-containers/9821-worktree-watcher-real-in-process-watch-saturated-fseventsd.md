# Real-watch tests that start their own `fs.watch` time out on a saturated `fseventsd`

- **ID:** 9821
- **Status:** resolved
- **Date observed:** 2026-11-15 to 2026-11-16
- **Test:** `worktree watcher on this platform's real watch > the per-directory plan leaves a large ignored tree unwatched and withdraws coverage`; `… > replacing an ignored directory with a symlink refreshes proof and reports it`; less often `… > an install into a new node_modules goes unreported`, `… > removing the ignore rule makes node_modules visible again`, `… > a file in a directory created after the watch began is noticed` and `… > a directory removed and created again is still noticed`
- **File:** `apps/backend/tests/worktree-watcher-real.test.ts`
- **Host:** Mac A (Apple M5 Pro, 18 cores), macOS arm64, external APFS volume, Bun 1.4.4. `fseventsd` at 99.6% of a core after 10 days 9 hours of uptime, load average about 2.3.
- **Observing head:** `796bcb9ad` (branch `macos-burst-rescans-34ffd546b9bc-r1`, to-do 8171 (retired)).
- **Observing branch base:** `b89ba0509`.

## Observation

Every run of the file on this host failed, at the branch head and with the
branch's only change in the file's import graph (`worktree-watcher.ts`) put
back to the base:

| Run | Watcher source | Result | Failed |
| --- | --- | --- | --- |
| `watcher-owners-slow` (4 files, one worker), 2026-11-15 22:44 | head `84f25b771` | 72 pass, 4 skip, 5 fail | large tree (hook timeout), symlink, ignore rule removed (hook timeout), directory recreated (87 ms), install (18 ms) |
| `watcher-owners-slow-rerun`, 23:16 | head `796bcb9ad` | 73 pass, 4 skip, 4 fail | large tree (hook timeout), symlink, new directory, install (hook timeout) |
| `watcher-real` (file alone), 23:21 | head `796bcb9ad` | 15 pass, 3 skip, 3 fail | large tree (hook timeout), symlink, install (hook timeout) |
| `watcher-real-mergebase` (file alone), 23:37 | base `b89ba0509` | passed | — |
| `ww-ab-head-1` (the three tests), 23:49 | head | 0 pass, 3 fail | large tree (hook timeout), symlink, install (hook timeout) |
| `ww-ab-base-1`, 23:55 | base | 1 pass, 2 fail | large tree (hook timeout), symlink |
| `ww-ab-head-2`, 00:02 | head | 1 pass, 2 fail | large tree (hook timeout), symlink |
| `ww-ab-base-2`, 00:08 | base | 1 pass, 2 fail | large tree (hook timeout), symlink |

The A/B runs alternated the watcher source in one worktree with
`--test-name-pattern 'per-directory plan leaves|replacing an ignored directory|an install into a new node_modules'`,
each through `mise run test:logged`. Evidence under the host temporary
directory: `orkestrator-test-run.Y7UgSH`, `.0arjw6`, `.QPiFZH`, `.roA747`,
`.fuEZyT`, `.qCFGlz` and `.fKuQeE`.

The failure is the same on both sources. The large-tree test passes its own
assertions, often after 100 to 560 repeated writes before a first notice, and
then its `afterEach` (closing the in-process watches and removing the 2,000
fixture directories) exceeds Bun's hook timeout. The next test, the symlink
case, then waits the full 90 s for `qualified` in `watchWorktree`
(`expect(opened.watcher.qualified).toBe(true)`, received `false`).

## Assessment

Environmental on this host, and not caused by the 8171 branch:

- The base watcher source fails the same two tests in the same way (2 of 2
  targeted runs); its one full-file pass was the exception.
- The branch's watcher changes act only after an owner calls
  `unannouncedChange`, which this file never does.
  `worktree-watcher-missed-change.test.ts` pins that: without a reported miss,
  late or absent events never withdraw coverage.
- Every failing test injects `startWatch` with an in-process `fs.watch`, so its
  watch starts and closes on the test's own thread. On a saturated `fseventsd`
  those calls block, which is why the backend runs its watches in a helper
  process ([git-scan-caches.md](../../../architecture/git-scan-caches.md#lost-events-on-macos)).
  The tests that use the helper passed in every run.

Related cases on the same host: [6613](6613-worktree-watcher-real-control-delivery-deadline.md)
(one test of this file past its delivery deadline) and
[5061](5061-real-git-owner-saturated-fseventsd.md). No assertion, deadline or
skip was changed.

## Next step

Rerun the file alone on a healthy `fseventsd` (after a reboot of Mac A,
step 4 of the "8171 (retired) task 1" item in the
[manual-test checklist](../../../todo/manual-test/7568-manual-test-checklist.md)). A pass
there confirms the host; a failure there means the large-tree cleanup should
close its watches and remove its fixture in a way that cannot outlast the hook,
so that it no longer starves the next test.

## Flaky sweep — 2026-12-08 (stays open)

Base `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`. The only change to the owner since this observation is the
`08e22d577` move, so no fix is on `main`. Not attempted on Linux host A (x64, 16
cores): every failing test injects an in-process `fs.watch` on macOS, and Linux
uses inotify. The next step above still stands. It needs Mac A after a
reboot, a person's action listed in the
[manual-test checklist](../../../todo/manual-test/7568-manual-test-checklist.md).

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

`mise run test:logged -- --name watch --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./tests/worktree-watcher-real.test.ts --rerun-each=3`
passed 54 tests with 9 existing Linux-only skips and no failures in 19.92 s. The three
burners ran unpinned. The affected cases ran in all three iterations and notices took
one or two writes. The initial `fseventsd` sample was 1.2% CPU on this internal-disk
Mac, far below the reported saturation. Neither the cleanup stall nor the following
qualification failure occurred. Needs watch close and fixture removal times on the
affected external volume alongside daemon CPU, and the healthy-host comparison described
above. No host restart was attempted.

## Resolution (2026-12-30)

Reproduced at `fb076263b`, stressed at `8997172a5`; macOS 27.3 arm64, external APFS volume, Bun 1.5.0.

- **Root cause:** two faults in the test file.
  1. The tests that wrap `startWatch` used an in-process `fs.watch`. When
     `fseventsd` is slow, each start and close blocks the test's thread. The
     large-tree test holds nine watches, so its `afterEach` passed the hook limit,
     which was Bun's 5 s when this was recorded (60 s since `6302f96c6`).
  2. `afterEach` drained one shared list with `while (cleanups.length)`. A hook that
     has timed out keeps running, so it went on to the next test's entries, closed
     that test's watcher and removed its worktree. A closed watcher never becomes
     `qualified`, or notices anything, which is why healthy tests then failed after
     90 s or within milliseconds.
- **Fix:** each hook takes only its own test's cleanups. The wrapped watches go
  through `watchDirectory`, the helper process the backend itself uses on macOS, so
  a blocked start or close no longer holds the test's thread. No deadline, limit or
  assertion changed.
- **Reproduced:** yes, with the 5 s hook limit of the recorded runs. Making each
  in-process close block for 700 ms gave the recorded pair: the large-tree hook timed
  out and the symlink test after it failed. With each start and close blocked for
  700 ms in the helper, the new file passed and its longest hook took 289 ms.
  Separately, slowing only the fixture's removal to 6.5 s timed out the large-tree
  hook and made the later install test fail; with only the first fix in place, that
  later test passed.
- **Stress:** as in [6613](6613-worktree-watcher-real-control-delivery-deadline.md):
  20 of 20 under CPU load and 8 of 8 with `fseventsd` at 100 to 206% of a core.
- **Limits:** `fseventsd` was busy here but still prompt, and the old file passed
  8 of 8 beside the same file churn. The state of the affected Mac, after days of
  uptime, was reproduced only by injection.

The file also gained `a write made as its ignore rule is removed is reported`: a file
is written under `node_modules` at the same moment as the rule that hides it goes. As
first written it failed 5 of 5 on macOS with the watcher's report of a tree it puts
back switched off. It repeated that write until the tree was visible, though, so on
Linux, or on a slow Mac, a later ordinary write could have passed it. It now holds
Git's answer until the last such write is done and accepts only the report of the tree
put back, on both platforms. The switched-off check was not repeated on this version.
