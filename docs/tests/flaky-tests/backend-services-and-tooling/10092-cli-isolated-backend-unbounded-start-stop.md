# CLI packaged-client tests: an isolated backend hang shows only as the 120 s test timeout

- **ID:** 10092
- **Status:** resolved
- **Date observed:** 2026-11-26 and 2026-11-27
- **Test:** `packaged scenario backend receives the sanitized isolated
  environment`; `packaged client against a real backend > scenario:
  local-lifecycle`
- **File:** `packages/cli/tests/cli-client.test.ts` (harness
  `packages/cli/scenarios/harness.ts`, `startIsolatedBackend`)

## Failures

Both in the `Tests (workspace)` job of CI on pushes to `main`, CLI package
`test:workspace` with one worker (`1x PARALLEL`). Each time 624 passed,
1 skipped and 1 failed:

- **Run 45907058449** (`0c0b50427`, job 140206205792): `packaged scenario
  backend receives the sanitized isolated environment` timed out after
  120,000.55 ms. The runner's rerun of the file alone passed (11.8 s).
- **Run 45985212576** (`56862994f`, job 140458960993): `scenario:
  local-lifecycle` timed out after 120,000.39 ms. The runner's rerun of the
  file alone passed (11.0 s).

Neither failure printed anything but the test timeout. The scenario's CLI
stages have their own 60 s watchdog and a `did not settle` error, so a hung
CLI command would have been named. That leaves the harness's own waits,
which had no bound below the test's 120 s:

- `startIsolatedBackend` reads the backend's stdout until the ready line.
  At 60 s it sends SIGTERM, but nothing bounds the read itself.
- `stop()` sends SIGTERM, then SIGKILL at 20 s, and awaits `exited` without a
  bound.

Case [1001](1001-cli-retry-and-retention-empty-json.md) recorded Bun 1.4.4
missing a child's exit while another test spawned synchronously: the child
stayed a zombie and its `exited` and pipes never settled. That is the
suspected shape here too, but it is unconfirmed.

## Change (2026-12-03, flake sweep; unverified on CI)

Branch `fix-flaky-tests-bff3e5a6cf93-r1`, base `7bf5f8aee`. No product code
changed.

- The ready read is bounded at the ready timeout plus the harness's 5 s
  settle grace. On expiry it kills the backend and throws `Isolated backend
  pid N neither became ready nor closed stdout (exitCode …, signal …)`.
- `stop()` waits at most 25 s (SIGKILL at 20 s plus the grace). Then it
  throws `Isolated backend pid N did not report an exit after SIGTERM and
  SIGKILL (exitCode …, signal …)`. The scenario runner records this as a
  cleanup failure, undoes fixture preparation, applies the requested root
  retention policy and continues to the remaining scenarios.
- **Reproduced:** no. Neither failure has recurred in CI since 2026-11-27.
  The change only names the stalled step.
- **Verified:** `bun test --preload ../../tests/setup-node.ts --parallel=2
  tests/cli-client.test.ts tests/scenario-runner.test.ts` from `packages/cli`:
  12 pass.

Stays open until a recurrence names its step, or enough clean runs pass.

## Note (2026-12-08, flake sweep): bounds now fit the test timeout

No recurrence of either test in CI failure logs since 2026-11-27. The same
file's `retry-and-retention` recurred on 2026-12-07 without naming a stage,
which showed that the bounds added here did not fit together: a 65 s ready
wait or stage, cleanup commands of up to 65 s each and this 25 s stop could
exceed the 120 s test timeout, so the named error was lost. Case
[1001](1001-cli-retry-and-retention-empty-json.md) records the change: the
scenario tests now give stages and cleanup commands deadlines measured from
the test's start (65 s and 80 s), leaving room for this stop. The descriptor
and sanitized-environment tests run no CLI stages, so their ready wait (65 s)
and stop (25 s) already fit. Still open until a recurrence names its step or
enough clean runs pass.

## Note (2026-12-08, flake sweep): earlier CI hangs and what file capture does not cover

- **Two earlier occurrences, found in the 2026-12-08 scan of failed CI
  logs:** `packaged scenario backend receives the sanitized isolated
  environment` also timed out at 120 s in run 44294184071 (2026-11-18, with
  `scenario: setup-failure` in the same run) and run 44760117262
  (2026-11-20). All three of its CI failures predate the 2026-12-03 bounds,
  and none has occurred since. The full list of CLI scenario failures is in
  [1001](1001-cli-retry-and-retention-empty-json.md#eof-hang-fix-2026-12-08-the-harness-now-reads-capture-files).
- **What changed for the scenario stages:** 1001 traces the named CI hangs to
  Bun losing a child's pipe end-of-file, and the CLI commands now write to
  capture files, so a stage settles at its exit.
- **What it does not change here:** this test runs no CLI command. Its waits
  are `startIsolatedBackend`'s read of the ready line from the backend's
  stdout pipe and `stop()`'s wait for `exited`. The ready read is still a pipe,
  because it must see the line while the backend keeps running; a lost
  readable event there would still stall it. Since 2026-12-03 that stall is
  bounded (65 s) and named, and `stop()` is bounded (25 s), so a recurrence
  now fails inside the 120 s timeout with its step. Moving the ready read to a
  polled capture file would remove the pipe, at the cost of rewriting the
  fake-clock watchdog tests in `packages/cli/tests/scenario-backend-watchdogs.test.ts`.
  It was not done in this sweep, because there is no failure since the bounds
  to show which step stalls.
- **Status stays open:** close it when a recurrence names its step, or when
  enough CI runs pass. If a recurrence names the ready read, move it to a
  capture file.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed before the diagnostic changes (42 passed each) and three with the harness tests included afterwards (54 passed each).

Neither readiness nor shutdown hung. The isolated environment case reads readiness while the backend is still running. A CI recurrence must name the bounded ready read, command stage or stop watchdog before changing the transport.

```sh
mise run test:logged -- --name cli-load --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts --parallel=2 --only-failures; done'
mise run test:logged -- --name cli-after --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts ./tests/scenario-harness.test.ts --parallel=2 --only-failures; done'
```

## Resolution (2026-12-30)

- **Root cause:** Bun 1.4.4 could lose a child's close and pipe end-of-file
  events when the event loop was entered again from inside a callback
  ([upstream
  record](../../../upstream-issues/bun-nested-tick-loses-child-process-events.md)).
  CI run 50188576870 (2026-12-18) names the step for the first time: `Isolated
  backend pid … neither became ready nor closed stdout (exitCode 0, signal
  null)` after 65 s. A process that has exited with code 0 has closed its
  stdout, so the reader missed the event.
- **Fix:** Bun 1.5.0, pinned in `42d2db26c` (2026-12-19).
- **Reproduced:** no — not in this test. The Bun fault itself was reproduced
  with `scripts/lost-child-event/nested-tick.ts`: Bun 1.4.4 lost 82 of 1,000
  closes and Bun 1.5.0 none.
- **Evidence it is gone:** The job logs of 426 failed CI runs from 2026-12-08
  to 2026-12-30 were searched. The stall appears before the pin only. 303 CI
  runs completed between 2026-12-20 and 2026-12-30, and none of the failed
  ones shows it.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 3 --
  bun test <file> --parallel=2 --only-failures` on `cli-client.test.ts` and
  `fix-command.test.ts` passed 12 of 12.
