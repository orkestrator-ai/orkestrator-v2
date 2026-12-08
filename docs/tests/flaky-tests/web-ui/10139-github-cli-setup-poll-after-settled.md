# GitHubCliSetup: one more sign-in poll after the sign-in settled

- **ID:** 10139
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Test:** `GitHubCliSetup > continues polling after a transient rejection without remounting`
  (`apps/web/src/components/github/GitHubCliSetup.test.tsx:146` at `c9a58b9`).
- **Original command:** GitHub Actions CI on `main`, run 47948924773, at
  `c9a58b95e` (2026-12-08); the web package's tests in parallel.
- **Base commit:** `c9a58b95e` (a `main` run; it is its own base).
- **Failure:** after the signed-in text appeared, the test counted the
  `get_github_cli_login` calls, slept 30 ms and expected the same count:
  expected 4, received 5.
- **Isolated rerun:** CI's rerun of the owning file passed alone.
- **Matching cases:** none. [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md)
  is the browser spec `e2e/GitHubCliSetup.spec.ts` and a different symptom
  (the poll alert not shown in time).

## Resolution (2026-12-08)

- **Root cause:** the sign-in poll (`startCoordinatedPoll` in
  `GitHubCliSetup.tsx`) was stopped only by the cleanup of the effect that
  started it, which runs when React flushes passive effects after the render
  that shows the settled sign-in. The read coordinator schedules the next
  read on a fixed cadence as soon as the settling read returns, so whenever
  that slot came due between the commit (the signed-in text the test waits
  for) and the passive-effect flush, one more read ran. Under load that gap
  easily exceeds the test's 5 ms interval; in the product it is one wasted
  request per completed sign-in, or more on a slow renderer.
- **Fix:** the poll's read stops the poll itself as soon as it sees a
  non-pending state, before refreshing the status, so no later interval can
  read again whatever React's timing. The test now drives the poll with the
  fake read-coordinator clock (`installFakeReadCoordinator`) instead of a
  5 ms real interval and a 30 ms sleep: it waits for the poll's timer to be
  armed, advances one interval for the failing read, then advances the
  settling read and 30 s more inside one `act` scope, which holds React's
  re-render (and so the effect cleanup) until the scope ends, and asserts no
  further `get_github_cli_login` call and no coordinator entry left.
- **Reproduced:** yes — with the fixed test and the original component the
  case fails deterministically (expected 3 calls, received 6003: the poll
  read every interval until the effect cleanup ran); with the fix it passes.
  The original CI symptom was not reproduced with the original test under
  `bun scripts/test-under-contention.ts` (40 of 40 passed), which is why the
  reproduction holds the render with `act` instead.
- **Stress:** `mise run test:logged -- --name ghcli-stress -- bun scripts/test-under-contention.ts -- bun test --cwd apps/web src/components/github/GitHubCliSetup.test.tsx --rerun-each=50`
  passed (exit 0; 11 tests × 50). Three earlier contention runs at
  `--rerun-each=20` passed 220 of 220 each, after an initial version of the
  new test (advancing before the poll had subscribed) failed 1 of 220 and was
  corrected to wait for the poll's timer.
