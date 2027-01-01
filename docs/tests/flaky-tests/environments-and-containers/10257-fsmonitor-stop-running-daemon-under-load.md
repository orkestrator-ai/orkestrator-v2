# fsmonitor stop test sees the daemon still running after a timed-out stop

- **ID:** 10257
- **Status:** resolved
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

## Recurrence (2026-12-13)

- **Run:** branch `verify-codex-persistence-e57421abb049`, base `b509c4a92`
  (merge base with `origin/main`), macOS host. Multi Review preparation ran
  `mise run test:logged -- --name review-default-tests -- mise run test`
  against `fd42784b3` (912 tests reported).
- **Test:** `git fsmonitor > migration stops the daemon and concurrent/later
  scans migrate only once` (`fsmonitor.test.ts:235`), a different test in the
  same file with the same assertion: after the migration's single
  `fsmonitor--daemon stop`, `fsmonitor--daemon status` still resolved.
  Failed after 6155.89 ms, again just past the 5 s stop timeout.
- The backend's failure triage reran the file on the merge base and saw a
  named pass. The owning file passed alone on the branch
  (`mise run test:files -- ./apps/backend/src/core/git/fsmonitor.test.ts`,
  14.4 s).
- The observing branch does not change `apps/backend/src/core/git/`; it
  changes Codex reasoning-effort checks.
- `mise run flaky:recurrence -- 10257 --base b509c4a92` reported the case
  open and asked for the recurrence to be recorded.

## Recurrence (2026-12-13, failing alone)

- **Run:** branch `terminal-input-bug-be083ce49e18-r1`, base `132e3f1f8`
  (merge base with `origin/main`), macOS host, worktree on an external volume
  (`/Volumes/verbatim`), load average about 7–9. An Address Findings round
  reran `mise run test:logged -- --name review-default-tests -- mise run test`
  against `7b885144a`.
- **Aggregate:** the contention-sensitive workspace group failed
  `git fsmonitor > stops a running daemon` after 5814.10 ms with the same
  `status` assertion (line 482 at that commit); every other group passed.
- **Alone:** unlike earlier observations, the owning file also failed when
  rerun alone, twice: the aggregate runner's rerun failed
  `migration stops the daemon and concurrent/later scans migrate only once`
  after 5909.95 ms (25 pass, 1 fail), and
  `mise run test:files -- ./apps/backend/src/core/git/fsmonitor.test.ts`
  failed the same migration test after 9559.70 ms (25 pass, 1 fail). Both
  durations are past the 5 s stop timeout, which supports the hypothesis
  below; failing alone means this is no longer only aggregate contention.
- The observing branch does not change `apps/backend/src/core/git/`; it
  changes the renderer's terminal output recovery and the terminal transports.
- `mise run flaky:recurrence -- 10257 --base 132e3f1f8` reported the case
  open and asked for the recurrence to be recorded.

## Recurrence (2026-12-16)

- **Run:** branch `pr-file-detection-f147cd4ebf27-r1`, base `40cc2609c`
  (merge base with `origin/main`), macOS host, worktree on an external volume.
  An Address Findings round ran
  `mise run test:logged -- --name changed-tests -- mise run test:changed`
  against `c8b6bc1cd` (57,429 tests executed).
- **Aggregate:** the contention-sensitive workspace group failed
  `git fsmonitor > migration stops the daemon and concurrent/later scans migrate only once`
  after 7078.60 ms with the same assertion (`fsmonitor.test.ts:235`):
  `fsmonitor--daemon status` resolved after the migration's stop. Every other
  group passed.
- **Alone:** the aggregate runner's single-file rerun passed
  (`PASSED ALONE`, 10.2 s).
- The observing branch does not change `apps/backend/src/core/git/`; it
  changes the PR prompt's staging rules and the Multi Review auto-PR launch.
- `mise run flaky:recurrence -- 10257 --base 40cc2609cdb139d82f22ff67e1886b02716354cd`
  reported the case open and asked for the recurrence to be recorded.

## Sweep note (2026-12-30)

Superseded the same day: pull request 3093 was merged; see the resolution in this file.

Not settled by the whole-app flake sweep (base `575588b6d`), which left this case to
[pull request 3093](https://github.com/orkestrator-ai/orkestrator-v2/pull/3093).
That one finds the hypothesis below to be a fault in the backend and changes what
happens after a stop that timed out. Until it is merged the case stays open,
because nothing on `main` has changed for it. Why the affected Mac needs more
than 5 s for a stop is not known.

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

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

The two stop scenarios passed 40/40 with three burners and `--rerun-each=20`. The timing
preload disposed its observer after the first iteration, so measurements used fresh
workers instead.
`mise run test:logged -- --name stop-fresh --show-output -- bun scripts/test-under-contention.ts --burners 4 -- bash -ec 'for i in {1..12}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./src/core/git/fsmonitor.test.ts --preload ../../output/flake-ec-bin/observe.ts -t "stops a running daemon|migration stops the daemon"; done'`
passed 24/24. The temporary preload used `observeCommandInvocations` to time only Git
daemon stops, including cleanup. All 48 took 5.0–64.5 ms on the internal disk, far below
5 s. The complete owner passed 260/260 with three burners (see 1253). Needs stop
duration, exit or timeout and daemon state on the affected external-volume host running
Git 2.56.0. A hung stop is deliberately bounded in production. There is no evidence here
for changing that bound.

## Resolution (2026-12-30)

- **Root cause:** a fault in the backend. `git fsmonitor--daemon stop` sends `quit`
  and then waits for up to 30 s until the daemon accepts no more connections.
  The backend ended that wait after 5 s and said nothing. "Is watching" means only
  that a connection is accepted, so a daemon that takes longer to end is still
  watching for Git, and the worktree it was stopped for kept it.
- **Fix:** after a stop that timed out, `stopGitFsmonitorDaemon` removes the daemon's
  socket. Git finds no daemon from then on, and the daemon ends by itself: once a
  minute it checks that the socket is still its own. The socket is looked at before
  the stop, and one that another daemon has bound since stays. The 5 s are unchanged.
- **Reproduced:** yes, with a real daemon of Git 2.56.0 on Linux that was held with
  `SIGSTOP`: the stop ran into its 5 s and `status` still said "is watching" with
  exit 0, as recorded. After the socket was removed `status` exited 1, and the
  daemon was gone 60 s after it was let go. Why a daemon needs
  more than 5 s on the Mac with the external volume was not examined.
- **Tests:** `a stop that times out takes the daemon's socket away`, one that shows
  that a stop that failed for another reason leaves it, and one that shows that the
  socket of a daemon that came after it stays.
- **Not covered:** a checkout on a network disk keeps the socket elsewhere
  (`fsmonitor.socketDir`), and there it stays.
- **Stress** (before the socket was also compared with the one seen before the stop):
  the whole file, real-daemon tests included, passed 15 of 15 times with Git 2.56.0. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores. macOS was not tested.
