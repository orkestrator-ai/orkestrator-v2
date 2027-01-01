# CLI `fix-command.test.ts`: the test worker is SIGKILLed

- **ID:** 1008
- **Status:** open
- **Date observed:** 2026-10-26
- **Test:** the whole file `packages/cli/tests/fix-command.test.ts` (reported as `✗ tests/fix-command.test.ts (worker crashed: SIGKILL)`; no single test named)
- **Owning file:** `packages/cli/tests/fix-command.test.ts`
- **Original command:** `mise run test` on branch `todo-0033-remote-host-upgrades-e94b3d6c2a08` rebased onto `a51045a4`, Bun 1.4.4 on Arch Linux x64 (Linux host C, x64, 12 cores), default reservations, host load average 21–25 with other worktrees running suites. The branch does not touch `fix` or its tests.
- **Failure:** the Bun worker running the file was killed with SIGKILL; the CLI package reported 295 passed, 2 skipped, 1 failed. No user-slice OOM line was logged after 09:50 UTC; the kernel log was not readable without root.
- **Isolated rerun:** `bun test --preload ../../tests/setup-node.ts --parallel=2 tests/fix-command.test.ts` from `packages/cli`: 32 passed.
- **Evidence:** `/tmp/orkestrator-test-run.XMCWCR/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` on Linux host C.
- **Hypothesis:** memory pressure or the runner's own kill under heavy host load. Related timeouts in the same file: 0746, 0765.

## Triage (2026-11-15)

- **Not changed:** the worker was SIGKILLed with no OOM evidence; no timed check is involved. The file's own deadlines were made hang watchdogs under 0746. Still open, pending kernel or OOM evidence.

## Note (2026-12-08, flake sweep): still open

- **CI:** The failed-job logs of 509 failed CI runs from 2026-11-16 to 2026-12-07 (`gh run view --log-failed`) were searched for this case's test names and owning file; it did not fail and no log reports a crashed worker. The
  only occurrence is 2026-10-26 on Linux host C.
- **Tried:** nothing new. The SIGKILL is unattributed. On the same host and
  day the production backend was repeatedly SIGKILLed by a sender that was
  never identified (see [1007](1007-cli-local-lifecycle-backend-stop-null.md)),
  which fits but proves nothing.
- **Needed:** the kernel log and an audit record of the next SIGKILL. With
  them this is either an OOM or runner kill (then environmental, naming the
  host condition) or a test bug.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed before the diagnostic changes (42 passed each) and three with the harness tests included afterwards (54 passed each).

No fix-command worker died. A SIGKILL needs the affected worker PID and a matching OOM or signal-sender record on the failing host. CPU contention alone did not establish either cause.

```sh
mise run test:logged -- --name cli-load --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts --parallel=2 --only-failures; done'
mise run test:logged -- --name cli-after --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts ./tests/scenario-harness.test.ts --parallel=2 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 12 of 12 runs under contention. The job logs of 426 failed CI
runs from 2026-12-08 to 2026-12-30 were searched, and this case does not
appear.

**Still open because** the SIGKILL came from outside the test and was not
attributed. To-do 8316 follows the sender of such signals.
