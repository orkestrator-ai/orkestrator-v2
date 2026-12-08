# CLI `fix-command.test.ts`: the test worker is SIGKILLed

- **ID:** 1008
- **Status:** open
- **Date observed:** 2026-10-26
- **Test:** the whole file `packages/cli/tests/fix-command.test.ts` (reported as `✗ tests/fix-command.test.ts (worker crashed: SIGKILL)`; no single test named)
- **Owning file:** `packages/cli/tests/fix-command.test.ts`
- **Original command:** `mise run test` on branch `todo-0033-remote-host-upgrades-e94b3d6c2a08` rebased onto `a51045a4`, Bun 1.4.4 on Arch Linux x64 (omarchy-hp), default reservations, host load average 21–25 with other worktrees running suites. The branch does not touch `fix` or its tests.
- **Failure:** the Bun worker running the file was killed with SIGKILL; the CLI package reported 295 passed, 2 skipped, 1 failed. No user-slice OOM line was logged after 09:50 UTC; the kernel log was not readable without root.
- **Isolated rerun:** `bun test --preload ../../tests/setup-node.ts --parallel=2 tests/fix-command.test.ts` from `packages/cli`: 32 passed.
- **Evidence:** `/tmp/orkestrator-test-run.XMCWCR/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` on omarchy-hp.
- **Hypothesis:** memory pressure or the runner's own kill under heavy host load. Related timeouts in the same file: 0746, 0765.

## Triage (2026-11-15)

- **Not changed:** the worker was SIGKILLed with no OOM evidence; no timed check is involved. The file's own deadlines were made hang watchdogs under 0746. Still open, pending kernel or OOM evidence.

## Note (2026-12-08, flake sweep): still open

- **CI:** The failed-job logs of 509 failed CI runs from 2026-11-16 to 2026-12-07 (`gh run view --log-failed`) were searched for this case's test names and owning file; it did not fail and no log reports a crashed worker. The
  only occurrence is 2026-10-26 on omarchy-hp.
- **Tried:** nothing new. The SIGKILL is unattributed. On the same host and
  day the production backend was repeatedly SIGKILLed by a sender that was
  never identified (see [1007](1007-cli-local-lifecycle-backend-stop-null.md)),
  which fits but proves nothing.
- **Needed:** the kernel log and an audit record of the next SIGKILL. With
  them this is either an OOM or runner kill (then environmental, naming the
  host condition) or a test bug.
