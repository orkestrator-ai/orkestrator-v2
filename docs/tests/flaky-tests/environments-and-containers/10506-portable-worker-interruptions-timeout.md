# Portable worker interruptions check exceeds its 60 s budget under load

- **ID:** 10506
- **Status:** resolved
- **Test:** `ork-worker works against a fake engine: interruptions`
- **File:** `tests/unit/portable-worker.integration.test.ts`, since 2026-12-28 also
  its neighbours `tests/unit/portable-worker-*.integration.test.ts`

## Observation (2026-12-22)

macOS arm64, merge base `222101322`. The branch does not touch the test, its
scripts or `worker.sh`.

`mise run test:full` (nine groups; the contention-sensitive root group ran with
one worker beside the workspace and bridge groups) reported the case failed
after 60,140 ms: "this test timed out after 60000ms", with one dangling process
killed. The group's counts were 139 pass, 1 fail, 1 skip across 6 files.

The complete owner,
`bun test tests/unit/portable-worker.integration.test.ts --only-failures`,
then passed beside a few focused suites: 4 pass, 1 skip, 109.5 s. The part run
directly (`sh tests/unit/portable-worker/check.sh interruptions`) passed twice,
in 32.8 s and 32.0 s.

A second `mise run test:full` on the same host and base, later that day, timed
out the same case at 60,153 ms with the same group counts.

## Recurrence (2026-12-22, Linux)

Linux x64, merge base `8ae5a2a96`, branch commit `dd54e3c6d`, which does not
touch the test, its scripts or `worker.sh`. `mise run test:full` on a host other
worktrees were also using (load average 22 at the start) timed out three cases
of this file at the 60 s limit in the contention-sensitive root group:

- `ork-worker works against a fake engine: updates` (60,089 ms)
- `ork-worker works against a fake engine under bash: interruptions-before` (60,144 ms)
- `ork-worker works against a fake engine under bash: helper` (60,136 ms); its
  last lines were passing checks, then `FAILED: stopped by a signal, such as at
  the time limit`.

The group's counts were 146 pass, 3 fail, 11 skip across 6 files. The runner then
ran the owning file alone and it passed in 259.2 s. So the timeout is not
limited to the interruption parts.

A second `mise run test:full` 35 minutes later (branch commit `f525ec35e`)
timed out the same three cases (60,074, 60,146 and 60,159 ms) with the same group
counts, and the owning file then passed alone in 137.3 s. The same cases failing
twice suggests the group reproduces it on this host.

## Recurrence (2026-12-24, macOS)

macOS 27.2.1 arm64, 10 cores, base `ab6d099b4`, branch commit `6348d5ccc`, which
changes how `check.sh` stops a check at its limit. The file ran as two halves
side by side (load average 16 to 19):
`ork-worker works against a fake engine under bash: helper` was stopped at the
limit (60,181 ms) after 13 passing checks. The other 22 cases that ran passed.

Alone, that case took 59.0 s and 57.9 s on the branch and 58.0 s with the base's
`check.sh` and test file, so on this host it has about 2 s to spare without other
suites of ours beside it. The complete owner then passed alone: 23 pass, 1 skip
(no ShellCheck), 516.9 s.

The complete owner run alone later that day, on commit `9265ed46b`, stopped the
same case at the limit again (60,251 ms, after 11 passing checks), so on this
host it no longer needed other suites. The part is now two: its last five checks
run as `helper-recovery`. Side by side they took 46.5 s and 18.2 s under bash.
The other parts and their limit are unchanged, so this entry stays open.

## Recurrence (2026-12-26, macOS)

macOS arm64, 18 cores, base `d3980183a`. The branch does not touch the test, its
scripts or `worker.sh`. A build pipeline ran `mise run test:slow` three times on
a host other workspaces were building on (load average 85 to 110 shortly after
the third run). Each run had cases of this file stopped at the 60 s limit: 9, 13
and 4. They cover the `setup`, `updates`, `failures`, `interruptions-*` and
`helper*` parts, and the set differed each time. In the third run two
`hang-stubborn` cases under dash also failed on their own time assertions
(37.0 s and 43.3 s).

The runner's rerun of the file alone never settled it: it stops a rerun after
300 s (`RERUN_FILE_TIMEOUT_MS` in `scripts/test-all.ts`), and the complete owner
took 516.9 s on the macOS host above. It printed "the rerun did not finish; no
verdict" and the whole suite was reported incomplete, not failed. The owner has
therefore not been seen to pass on this base.

## Hypothesis

Load, not a hang. The part runs ten scenarios at once, each killing and
rerunning the launcher around every Docker call, and used about 117 CPU-seconds
of shell processes in 32 s. Half the budget is gone on a free host, so a busy
one can exceed it. Not reproduced under controlled load yet.

## Recurrence (December 2026, nightly full run)

Reported in the ticket for the fix below, without a base commit: the nightly full
run failed on two of three nights because of this file. In the latest one
`setup`, `updates`, `failures` and `interruptions-before` under dash and bash
were stopped at 60 s, at a load average of 9 to 47. Alone, the file passed 38 of
38 in 477 s, and those five cases took 17 to 36 s. The runner's own rerun of the
file was stopped at five minutes, without a verdict.

## Resolution (2026-12-28)

- **Root cause:** starved, not hung. Nearly all of the time is CPU spent
  starting short processes: 5,000 to 6,300 for each of `setup`, `updates` and
  `failures`, about 23,000 for `interruptions-before`. A fixed 60 s limit from
  the start therefore measured the host. The rerun could not finish in five
  minutes because one file held all of the parts, one after the other.
  Two waits added to that: util-linux `script` waited two seconds for input that
  nothing read, three times in one run of `setup`, and one check of `helper` waited
  out all of the 100 tries of `stop-group`.
- **Fix:** in `tests/unit/portable-worker/` and the test files only.
  - `setup`, `updates`, `failures`, `helper` and both halves of `interruptions`
    are split into parts that start from a fixture of their own, in five test
    files that can run side by side and are rerun one by one.
  - The fixture's `docker` and the polling for the helper read their files
    without a process for each, and both waits are gone.
  - A check is stopped once it has been silent for 60 s, not 60 s after its
    start (`runCheck` in `checks.ts`). Every step and round prints a line. The
    cap for one check, whatever it prints, is now 150 s. That is a raised limit,
    and the measurements below are why. Once a check was stopped, the others of
    its file get only what is left of 265 s, so that a rerun ends with a verdict
    before its 300 s, unless healthy checks took over two minutes before it.
  - `await` in `update-helpers.sh` waits for the helper for 45 s by the clock. It
    counted 200 tries, which take less time now that a try starts no process.
  - `check.sh` gives what it stops five seconds by the clock. It counted 50
    tries, which took over 30 s on the busy macOS host above.
  - `helper-releases` had a race of its own under load, seen while testing this
    fix and in 1 of 6 runs of the old script with two busy loops on its core: the
    helper's successor could remove the helper's container before the check
    stopped it. The check no longer lets a successor start.
- **Reproduced:** yes, on Linux x64 (16 cores), each case pinned to one core
  with six busy loops (`scripts/test-under-contention.ts --burners 6`). Before,
  `helper-interruptions-before-restart` under bash was stopped at 62.4 s, and
  `interruptions-before` under bash took 49 s. After, they took 36 s, and 24 s
  and 19 s for its two parts. With 14 busy loops (load average 57) `helper` under
  dash took 62 s and `helper-releases` under bash 66 s, and neither was silent
  for more than 22 s: a fixed limit of 60 s would have stopped both.
- **Stress:** each of the five files alone on one core with six busy loops, all
  five at once: 52 of 52 cases passed, and the files took 56 to 125 s. The
  command was `bun scripts/test-under-contention.ts --core <n> --burners 6 --
  bun test ./tests/unit/portable-worker<...>.integration.test.ts --parallel=1`.
  `helper-releases` passed 20 of 20 with two busy loops. Not run on the macOS or
  nightly hosts. These runs had a cap of 240 s and 200 tries in `await`.
- **Load after review:** commit `770a539f2`, with the 150 s cap and the 45 s of
  `await`, on the same kind of host (Linux x64, 16 cores). All five files ran
  together (`bun test <the five files> --parallel=5`) three times beside unpinned
  busy loops, 24 to 34 at a time, that kept about 52 tasks runnable. No case was
  stopped by a time limit. Each run had 29 passes and 23 skips: the 22 cases
  under dash and the ShellCheck one, neither of which is installed there.

  | Run | Load average (1 min) | Duration | Longest check | Longest silence |
  | --- | --- | --- | --- | --- |
  | 1 | 45 to 51 | 60 s | 20.3 s | 4.2 s |
  | 2 | 49 to 53 | 61 s | 20.9 s | 4.5 s |
  | 3 | 51 to 54 | 59 s | 20.2 s | 4.2 s |

  The longest check was `interruptions-before-updates` under bash each time. The
  silences are those of the checks that run to their end; the limits are 150 s
  for a check and 60 s for a silence.

## Not a recurrence (2026-12-28)

`helper-recovery` under dash failed in CI on `536a1a2e9`, which contains this fix.
It was not stopped by a limit: a race in the fake engine made an update fail. That
is [10601](10601-portable-worker-exec-outlives-worker.md). It also changed `await`,
which now waits for 45 s without progress instead of 45 s in all, and records
the cases under dash and bash under load, at the commit with all of these fixes.
The 60 s of silence and the 150 s for a check still hold there.

## Recurrence, reopened (2026-12-31, macOS)

macOS arm64, 18 cores, base `d2a95f4b3`, branch commit `c3dd4911d`, which does not
touch the test or its scripts. A pipeline's Test step ran `mise run test:slow`
three times; the load average was 66 just after the third. `mise run
flaky:recurrence` reported a real recurrence, because the base contains the fix.
In each run a check was stopped at the 150 s limit while it still printed rounds,
and the later checks of its file then got too little time or did not run:

| Run | Stopped first | File rerun alone |
| --- | --- | --- |
| 1 | `under bash: helper-interruptions-after-host` (153,295 ms) | no verdict after 300 s |
| 2 | `under dash: interruptions-before-updates` (151,371 ms) | failed (270.1 s) |
| 2 | `under dash: helper-requests` (97,055 ms) | no verdict after 300 s |
| 3 | `under dash: helper-interruptions-before-restart` (151,247 ms) | passed (224.8 s) |
| 3 | `under dash: interruptions-before-updates` (151,260 ms) | no verdict after 300 s |

- **Assessment:** load again. The fix was never measured on macOS, where it notes
  the limits were "not run". How long the checks need there is not known, as the
  limit cut them off.
- **Needed:** the time of these parts on a busy Mac without the limit, then smaller
  parts or a limit above it. Nothing in the tests changed here.

## Recurrence (2027-01-02, macOS, nightly full run)

Reported in the ticket for the fix below, at `229fc3ad6`, macOS arm64 with 18
cores. `under bash: helper-interruptions-before-host` was stopped at 150 s while
it still printed rounds, and `-after-restart` and `-after-host` had no time left.
The runner's rerun of the file was cut off at five minutes without a verdict. Alone
with a longer limit, 8 of 8 passed in 170 s, and the stopped check took 34 s. The
load average (1 min) during the night was 20 to 97.

## Resolution (2027-01-02, macOS)

Measured on Mac A (Apple M5 Pro, 18 cores, 64 GiB), base `229fc3ad6`, with bash
5.3 from Homebrew and the system's dash. Other work ran on the machine all the
time and is part of every load average below.

- **Root cause:** starved, as in 2026-12-28. What is different on a Mac is what a
  process costs, and that the rounds of a part waited for each other.
  - Starting Homebrew's bash took 8.9 ms, dash 2.2 ms and a small tool such as
    `cat` about 2 ms (medians of 15, one at a time). The fake `docker` and the other
    commands of the fixture ran under the shell under test, so under bash each of
    thousands of calls paid that.
  - The machine as a whole started at most about 900 processes a second under dash
    and 650 under bash, however many loops asked for them. So a part competes with
    everything else that starts processes, such as the other test suites.
  - `interruptions-before-updates` was two runs of about 35 rounds, one round after
    the other. Under load each process of such a run waits for its turn.
  - One file held the parts under both shells, so it could not be run again in five
    minutes.
- **Fix:** in `tests/unit/portable-worker/` and the test files only. No limit
  changed: 60 s of silence, 150 s for a check, and 265 s for a file once a check was
  stopped.
  - The fixture's own commands run under dash where it is installed. `check.sh`,
    `ork-worker` and what that runs in a container keep the shell under test.
  - The fake `docker` and the checks after each round read files of one line in the
    shell instead of starting a process for each.
  - The rounds of `interruptions` go in three runs side by side for each scenario,
    and those of `helper-interruptions` in six instead of three.
  - The parts under dash have files of their own, `portable-worker-*-dash`, and
    `updates`, `update-channels`, `rollbacks` and `failures` moved to
    `portable-worker-updates`.
- **The same checks:** a list of every round, from copies of the old and the new
  scripts under dash, has the same 354 interruption points, none missing and none
  new. The tests now check this themselves: each run records its rounds, and the part
  fails when a call was left out or taken twice, or when no round went past the last
  one. Each scenario of `ork-worker` must both finish and roll back over its runs
  together. For the helper, each third of the calls must do both, as in the three
  runs that it had before. The part `assertions` shows that these checks fail when
  they should.
- **Reproduced:** yes, with 36 busy loops and 108 loops that only start
  `/usr/bin/true`:

  ```sh
  bun scripts/test-under-contention.ts --burners 36 -- sh storm.sh 108 <command>
  ```

  `storm.sh` is not in the repository. It is this, and its loops end with it:

  ```sh
  k=$1; shift; me=$$; pids=
  while [ "$k" -gt 0 ]; do
    k=$((k - 1))
    ( while kill -0 "$me" 2>/dev/null; do i=0; while [ $i -lt 50 ]; do i=$((i+1)); /usr/bin/true; done; done ) &
    pids="$pids $!"
  done
  "$@" & cmd=$!
  trap 'kill $cmd $pids 2>/dev/null' INT TERM
  wait $cmd; c=$?
  kill $pids 2>/dev/null; wait 2>/dev/null
  exit $c
  ```

  It brought the load average to 170 to 270, about twice that of the night. With
  `interruptions-before-updates` and `helper-interruptions-before-host` under bash
  side by side, the old files stopped both at the limit (150,474 and 150,766 ms,
  `FAILED: stopped by a signal, such as at the time limit`). The new ones passed both,
  in 72.8 s for the whole run.
- **Each part, before and after:** `229fc3ad6` and this fix (`7f2b1ca4e` on its
  branch), with `check.sh` run directly and without a limit, all under one
  uninterrupted load of that kind. More other work ran on the machine this time: the
  load average was 216 to 534, and the times are longer than those above. Two parts
  ran side by side: `interruptions-before-updates` with
  `helper-interruptions-before-host`, `-before-rest` with `-before-restart`,
  `-after-updates` with `-after-host`, and `-after-rest` with `-after-restart`. The new
  version of a pair ran right after the old one. All of these runs passed. The
  silence is the longest time without output, from the start of a part to its end.

  The forks are from separate runs of the same commits under the same load (load
  average 207 to 245), four parts side by side. A library that was loaded into every
  shell counted them (`DYLD_INSERT_LIBRARIES`). macOS does not load one into its own
  dash, so these runs used a copy of it that was signed again. Forks vary a little
  with the load, because what waits for the helper polls.

  | Part | Shell | Old time | New time | Old silence | New silence | Old forks | New forks |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | `interruptions-before-updates` | bash | 243.4 s | 82.9 s | 8.7 s | 6.7 s | 12,312 | 10,894 |
  | `interruptions-before-rest` | bash | 145.9 s | 40.5 s | 5.2 s | 2.8 s | 10,790 | 9,556 |
  | `interruptions-after-updates` | bash | 149.0 s | 41.3 s | 9.0 s | 4.4 s | 8,681 | 7,867 |
  | `interruptions-after-rest` | bash | 81.7 s | 28.4 s | 5.4 s | 2.5 s | 6,828 | 6,268 |
  | `helper-interruptions-before-restart` | bash | 178.6 s | 67.5 s | 11.3 s | 5.7 s | 30,731 | 25,535 |
  | `helper-interruptions-before-host` | bash | 195.8 s | 99.1 s | 12.3 s | 6.8 s | 26,274 | 22,099 |
  | `helper-interruptions-after-restart` | bash | 98.6 s | 44.0 s | 6.9 s | 5.3 s | 20,384 | 17,903 |
  | `helper-interruptions-after-host` | bash | 121.4 s | 44.0 s | 7.0 s | 4.8 s | 17,461 | 15,627 |
  | `interruptions-before-updates` | dash | 101.3 s | 41.9 s | 3.1 s | 3.2 s | 10,383 | 9,005 |
  | `interruptions-before-rest` | dash | 68.8 s | 28.7 s | 3.1 s | 2.3 s | 9,079 | 7,835 |
  | `interruptions-after-updates` | dash | 82.8 s | 35.0 s | 4.3 s | 3.2 s | 7,348 | 6,536 |
  | `interruptions-after-rest` | dash | 54.2 s | 24.6 s | 4.2 s | 2.6 s | 5,782 | 5,182 |
  | `helper-interruptions-before-restart` | dash | 98.6 s | 54.2 s | 5.2 s | 4.8 s | 28,216 | 24,492 |
  | `helper-interruptions-before-host` | dash | 88.8 s | 53.6 s | 5.2 s | 5.2 s | 23,987 | 20,766 |
  | `helper-interruptions-after-restart` | dash | 76.1 s | 45.1 s | 7.4 s | 5.8 s | 18,716 | 17,080 |
  | `helper-interruptions-after-host` | dash | 70.2 s | 42.6 s | 4.6 s | 5.8 s | 15,904 | 14,741 |

  The part that failed in the night, `helper-interruptions-before-host` under bash,
  is now the longest one. It took 99.1 of its 150 s, and its silence of 6.8 of 60 s is
  the longest of the new ones too.

  Most forks are those of `ork-worker` and the helper themselves, which did not
  change, and each run ends with a round that is not interrupted. So there are only
  7% to 17% fewer. Most of the gain is from the cheaper shell of the fixture and from
  the runs side by side.
- **Stress:** the four interruption files under that load, two at a time
  (`bun test <the four files> --parallel=2`): 16 of 16 passed, the longest check in
  80.9 s. The load average was 181 to 268. This and the next run were before the tests
  recorded their rounds.

  | File | Time |
  | --- | --- |
  | `portable-worker-helper-interruptions` | 269 s, and 228 s alone |
  | `portable-worker-helper-interruptions-dash` | 225 s |
  | `portable-worker-interruptions` | 187 s |
  | `portable-worker-interruptions-dash` | 140 s |

  The others with 36 loops instead of 108 (load average 105 to 117), two at a time:
  45 of 45 passed. `portable-worker-helper` took 189 s, its dash file 152 s,
  `portable-worker-stopping` 210 s, and `portable-worker` 253 s, before its update
  parts moved.
- **A check that hangs** is still stopped and reported as failed: the cases of
  `portable-worker-stopping` passed under that load, under both shells.
- **Not tested:** a nightly run with this change, Linux, a Mac without dash, and the
  old versions of the files other than the interruption ones under the same load. A
  load that is heavier still can bring the slowest file past five minutes.
