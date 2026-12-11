# fsmonitor stop test sees the daemon still running after a timed-out stop

- **ID:** 10257
- **Status:** open
- **Date observed:** 2026-12-11
- **Test:** `git fsmonitor > stops a running daemon`
- **File:** `apps/backend/src/core/git/fsmonitor.test.ts:431`

## Observation (2026-12-11)

- **Run:** branch `20261211-012312-ac07bd3d7c9e`, base `69d101351`
  (merge base with `origin/main`), macOS host (Darwin 27.2, Git 2.56.0),
  load average about 18–20 after the run.
  - `mise run test:logged -- --name full-suite -- mise run test`: the
    contention-sensitive workspace group (backend `test:workspace`) failed
    this test after 5719.45 ms. Group counts: 911 tests across 36 files,
    907 pass, 1 fail, 3 skip. The same suite run earlier on the branch, before
    its last test-fixture edits, passed this file.
  - The aggregate runner's rerun of the owning file alone passed
    (26 pass, 0 fail, 14.21 s).
- **Failure:** `expect(git(worktree, ["fsmonitor--daemon", "status"])).rejects.toThrow()`
  at line 441 received a promise that resolved: the daemon still reported
  that it was watching after `stopGitFsmonitorDaemon`.
- The observing branch does not change `apps/backend/src/core/git/`; it
  changes coordinator build pipeline launches.

## Hypothesis

The 5.7 s duration is just above `DAEMON_STOP_TIMEOUT_MS` (5 s).
`stopGitFsmonitorDaemon` swallows a failed or timed-out
`git fsmonitor--daemon stop`, so on a loaded host the stop can time out, the
helper return normally, and the next `status` find the daemon still running.
A user on a slow machine would see the same thing: a stop that gave up leaves
the daemon running with no error. Not reproduced; the next step is to time
`fsmonitor--daemon stop` under load and decide whether the helper should
confirm the daemon exited (or report that it did not) rather than only
raising the test's budget.
