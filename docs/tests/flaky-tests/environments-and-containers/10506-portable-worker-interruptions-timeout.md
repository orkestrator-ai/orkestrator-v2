# Portable worker interruptions check exceeds its 60 s budget under load

- **ID:** 10506
- **Status:** open
- **Test:** `ork-worker works against a fake engine: interruptions`
- **File:** `tests/unit/portable-worker.integration.test.ts`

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
