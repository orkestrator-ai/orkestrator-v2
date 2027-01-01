# CLI scenario retry-and-retention: empty JSON output

- **ID:** 1001
- **Status:** open
- **Date observed:** 2026-10-26
- **Test:** `packaged client against a real backend > scenario: retry-and-retention`
- **File:** `packages/cli/tests/cli-client.test.ts`
- **Original command:** `mise run test` on branch `todo-0109-rootless-linux-runtime-d03790b22a6c` (Linux host C, x64, 12 cores, shared host), CLI package `test:workspace` with two workers.
- **Failure:** `[project add] JSON mode printed 0 lines on stdout` after 2,642 ms.
- **Suite counts:** CLI package 325 pass, 1 fail.
- **Isolated rerun:** `mise run test:logged -- --name a-cli -- bun test --cwd packages/cli --preload ../../tests/setup-node.ts tests/cli-client.test.ts --parallel=1` passed (19.7 s).
- **Hypothesis:** the packaged client's first command against a backend that was still starting under host load; the branch did not change the CLI.

## Triage (2026-11-15)

- **Not changed:** `project add` exited with no stdout after 2.6 s. This is not a deadline: the CLI driver's own limit is 10 min. The cause (a client crash, or a startup refusal printed elsewhere) cannot be established from the record. Still open.

## Recurrence (2026-11-16): scenarios hang until the 120 s timeout

- **Recurrence check:** `mise run flaky:recurrence -- 1001 --base c1fcc573bc079b4d856d53e31c45d5ebf2485d11 --registry-ref origin/main`: open.
- **Observed on CI:** `Tests (workspace)` shard, Linux x64. Run 43771447654 (`steer-opencode-testing-7383f20002c3-r1`): `scenario: read-only`, `scenario: local-lifecycle` and `scenario: retry-and-retention` each timed out after 120,000 ms. Run 43785802510 (`main` at c1fcc573b): `scenario: read-only` timed out after 120,000 ms. In both runs the runner's lone rerun of `packages/cli/tests/cli-client.test.ts` passed (12.9 s and 11.3 s).
- **Reproduced locally (macOS arm64, Bun 1.4.4, host load about 8):** `bun test --cwd packages/cli --preload ../../tests/setup-node.ts tests/cli-client.test.ts --parallel=1`, the owning file *alone*, hung in 4 of 9 runs, each time with one or two tests at 120,000 ms (`retry-and-retention`, `setup-failure`, `local-lifecycle` and `packaged scenario backend receives the sanitized isolated environment`).
- **What hung:** temporary stage tracing in `CliDriver.run` showed every scenario stage before the hang finishing in well under a second. The hung call was a `project add` CLI child, the first `Bun.spawn` after `createFixtureRepository`. `ps` showed that child as a zombie (`Z`): it had exited, but none of its `stdout` text, `stderr` text or `exited` promises ever settled, so `Promise.all` waited until the test timeout. The only other children were the scenarios' own backends.
- **Correlation:** `createFixtureRepository` ran seven `git` commands through `node:child_process` `spawnSync`, and `cases.ts` used `spawnSync` for its own `git` and `pgrep` checks, while concurrent tests (`test.concurrent`) awaited `Bun.spawn` children in the same process. A standalone script mixing `spawnSync` with concurrent `Bun.spawn` children did not reproduce the lost exit outside the test runner, so the mechanism inside Bun is not established.

## Hang variant fix (2026-11-16)

- **Fix:** `packages/cli/scenarios/harness.ts` adds `runCommand` and `runGit`, which use `Bun.spawn` with a 60 s kill deadline. `createFixtureRepository`, the provider toolchain install in `startIsolatedBackend`, and `cases.ts`'s `git` and `pgrep` checks use them, so no scenario helper reachable from `cli-client.test.ts` blocks the event loop in `spawnSync` any more. `docker-decoys.ts` still uses `spawnSync`, but only for opt-in container scenarios.
- **Reproduced:** yes. Before the change, 4 of 9 plain runs of the owning file hung. With only the fixture's `git` converted, 1 of 22 hung (while `cases.ts` still used `spawnSync`). With every helper converted, 15 of 15 plain runs passed.
- **Stress:** `mise run test:logged -- --name cli-client-contention -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd packages/cli --preload ../../tests/setup-node.ts tests/cli-client.test.ts --rerun-each=8 --parallel=1 --only-failures` passed (macOS, unpinned burners).
- **Status stays open:** the original symptom above (`project add` printing no stdout after 2.6 s) is a different failure from a hang, and this change does not show that it shared the cause.

## Recurrence (2026-11-23): a hang, and diagnostics for the next one

- **Recurrence check:** `mise run flaky:recurrence -- 1001 --base a2609f28b --registry-ref origin/main`: open.
- **Observed on CI:** run 45194838352 (pull request #2548, base `a2609f28b`), job 137762423199 `Tests (workspace)`: `scenario: retry-and-retention` timed out after 120,000.38 ms. The runner's lone rerun of `packages/cli/tests/cli-client.test.ts` passed (10.9 s). The output does not say which command hung.
- **Change (2026-11-24):** `CliDriver.run` (`packages/cli/scenarios/harness.ts`) now fails a command that is still unsettled five seconds after its limit, naming the stage, the pid, which of stdout, stderr and exit never settled, and the exit code Bun holds. `cli-client.test.ts` gives its drivers a 60 s limit, below the file's 120 s test timeout. Covered by `packages/cli/tests/scenario-harness.test.ts`. This adds evidence only; a hang still fails the test.
- **Verification:** `cli-client.test.ts` and `scenario-harness.test.ts` passed (12 tests, 7.0 s).

## Recurrence (2026-12-07): a 120 s timeout that named no stage

- **Recurrence check:** `mise run flaky:recurrence -- 1001 --base 8c206a56f --registry-ref origin/main`: open.
- **Observed on CI:** run 47935012828 (pull request branch
  `ui-performance-5acb54a79df7-r1` at `06f785d88`, merge base `8c206a56f`),
  job 147033223766 `Tests (workspace)`, Bun 1.4.4, `3x PARALLEL`:
  `scenario: retry-and-retention` timed out after 120,000.49 ms. The CLI
  package reported 642 pass, 1 skip, 1 fail across 53 files (123.90 s). The
  runner's lone rerun of `packages/cli/tests/cli-client.test.ts` passed
  (11.5 s).
- **Nothing named the stage**, although the 2026-11-24 change gives every
  command a 60 s limit and a `did not settle` error, and 10092 bounds the
  backend's start and stop.

## Change (2026-12-08): a stage's failure now fits inside the test timeout

- **Why the earlier diagnostics were lost:** the bounds did not add up. A
  stage killed at its 60 s limit (plus the driver's 5 s settle grace) throws,
  but the scenario's `finally` then runs every cleanup command with the same
  60 s limit (`project remove` here; `environment delete --wait deleted` in
  others) and then `backend.stop()` (up to 25 s). One stalled stage and one
  stalled cleanup command already reach 155 s, so Bun reported its own 120 s
  timeout and the stage's error was never printed. A stall in this scenario's
  `environment delete --wait deleted` would also stall its `project remove`
  cleanup, which is the likely shape of this recurrence (unconfirmed).
- **Change:** `CliDriver.stopCommandsAt` (`packages/cli/scenarios/harness.ts`)
  bounds every later command by an absolute deadline as well as its own
  limit, and refuses to start one once the deadline has passed.
  `cli-client.test.ts` measures from the test's start: stages must end by
  65 s, cleanup commands by 80 s, which leaves the 25 s stop and 15 s of
  margin inside the 120 s timeout. A command the driver kills at its limit now
  fails as `[stage] killed at its N ms limit (exit …, signal …)` instead of
  `JSON mode printed 0 lines`. A failing scenario appends when its backend
  became ready and each stage's exit code and duration (stage labels only; no
  argv, output or identifiers). Covered by two new cases in
  `packages/cli/tests/scenario-harness.test.ts`.
- **Checked:** with the stage budget temporarily cut to 3 s, the scenario
  failed in 3.5 s as `[connection add] …` with `backend ready after 2980 ms;
  stages: none` instead of hanging; the budget was restored. This change adds
  evidence only; it does not claim the stall's cause.
- **Stress:** `mise run test:logged -- --name cli-client-1001-stress -- bash -c 'cd packages/cli && for i in 1 2 3 4 5; do bun ../../scripts/test-under-contention.ts --core 10 --burners 6 -- bun test --preload ../../tests/setup-node.ts tests/cli-client.test.ts tests/scenario-harness.test.ts --parallel=1 --only-failures || exit 1; done'`
  passed 5 of 5 (exit 0, 273.4 s) on Linux host C, base `922113751`.
- **Status stays open:** the next recurrence names its stage and timeline.
  The original 2026-10-26 symptom (`project add` printing no stdout after
  2.6 s, long before any limit) is still unexplained.

## EOF hang fix (2026-12-08): the harness now reads capture files

- **Every CI failure since 2026-11-16, by scenario.** The failed CI runs
  from 2026-11-16 to 2026-12-07 (509 logs, `gh run view --log-failed`) hold
  18 CLI scenario failures in `packages/cli/tests/cli-client.test.ts`, all on
  `Tests (workspace)`:
  - `retry-and-retention`: 43796361239, 44716233290, 45076830160,
    45194838352, 47935012828.
  - `read-only`: 43797237439, 44719310966, 44825739706, 47639200205.
  - `setup-failure`: 43800124868, 44122341801, 44294184071.
  - `local-lifecycle`: 45036778863, 45088582491, 45736587516, 45985212576
    (see [1007](1007-cli-local-lifecycle-backend-stop-null.md)).
  - `packaged scenario backend receives the sanitized isolated environment`:
    44294184071, 44760117262, 45907058449 (see
    [10092](10092-cli-isolated-backend-unbounded-start-stop.md)).
  Sixteen are 120 s test timeouts that name nothing. The two that ran after
  the 2026-11-24 diagnostics and stayed inside the timeout name the fault:
  - run 45736587516 (2026-11-26, `local-lifecycle`, 75.3 s): `[connection add]
    pid 10447 did not settle (stdout, stderr open; exitCode 0, signal null)`;
  - run 47639200205 (2026-12-06, `read-only`, 74.9 s): `[connection check]
    pid 10025 did not settle (stdout open; exitCode 0, signal null)`.
  None prints `JSON mode printed 0 lines`, the original 2026-10-26 symptom.
- **Root cause:** Bun 1.4.4 drops a child's pipe end-of-file under load. The
  CLI command had exited 0 and Bun held its exit code, but the `stdout` (and
  sometimes `stderr`) `Response(...).text()` promise never settled, so
  `CliDriver.run` waited on a pipe that would never close. This is the fault
  recorded for the backend's own `runCommand` in
  [1537](../environments-and-containers/1537-diff-base-override-scan-timeout.md) and [to-do 6900](../../../todo/cross-cutting/6900-reproduce-lost-child-event-on-pipe-capture.md): a
  nested event-loop tick drops one-shot poll events. On this host
  `LOST_CHILD_PROBE_OUT=… mise exec -- bun test ./scripts/lost-child-event/nested-tick.ts`
  lost 17 of 900 children's close events (Bun 1.4.4, Linux, no lost exits).
  The 2026-11-16 `spawnSync` change made it rarer; it did not remove it.
- **Fix:** `packages/cli/scenarios/harness.ts`. `CliDriver.run` and the helper
  `runCommand` send each command's stdout and stderr to an unlinked capture
  file (`openCaptureFile` from `@orkestrator/protocol/node/command-capture`,
  the backend's fix for the same fault) and read it once `child.exited`
  settles, so a command settles at its own exit. Reads keep the last 4 MiB.
  `captureUntilObserving` (`environment start --wait` interrupted on its
  first progress line) still reads stderr from a pipe, because it has to see
  the line while the command runs. The 2026-12-08 deadlines above remain the
  backstop. Covered in `packages/cli/tests/scenario-harness.test.ts`.

## EOF hang verification (2026-12-08)

- **Reproduced:** in shape, not in mechanism. A new harness case runs a
  command that exits 3 while a background descendant keeps its stdout and
  stderr open. The `HEAD` (`922113751`) harness hung on it until the 60 s
  test timeout, the same wait as the two named CI failures
  (`stdout open; exitCode` known); with file capture it settles at the
  child's exit with `{ code: 3, stdout: "out", stderr: "err" }`. The lost EOF
  itself could not be forced inside the harness on demand, so this proves
  the new harness no longer depends on the pipe closing, not that a given CI
  failure was the lost event.
- **Stress:** `mise run test:logged -- --name cli-client-filecapture-stress -- bash -c 'cd packages/cli && for i in 1 2 3 4 5 6; do bun ../../scripts/test-under-contention.ts --core 10 --burners 6 -- bun test --preload ../../tests/setup-node.ts tests/cli-client.test.ts tests/scenario-harness.test.ts tests/scenario-runner.test.ts --parallel=1 --only-failures || exit 1; done'`
  passed 6 of 6 (exit 0, 237.9 s) on Linux host C, base `922113751`, load
  average about 30.
- **Not explained:** the original 2026-10-26 failure (`project add` printing
  no stdout 2.6 s in) has not recurred in any CI failure log since
  2026-11-16 and was not reproduced. This case stays open for that symptom.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed before the diagnostic changes (42 passed each) and three with the harness tests included afterwards (54 passed each).

No empty project-add response. The line-count assertion now includes the client exit code and signal before manifest recording, with a synthetic empty-output regression test. The next real failure needs those values to distinguish a terminated client from a normal exit without JSON.

```sh
mise run test:logged -- --name cli-load --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts --parallel=2 --only-failures; done'
mise run test:logged -- --name cli-after --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts ./tests/scenario-harness.test.ts --parallel=2 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The timeout form is fixed. The scenario's stage limit ran from the start of
the test, so a backend that took 40 to 51 s to start left a command between
0.4 and 6 s. The stage budget (65 s) and the cleanup budget (80 s) now start
when the backend is ready, and the test's own limit is their sum (180 s).

- **Reproduced:** yes — with the backend's start held to 62 s, the old budgets
  failed 4 of 4 and the new ones passed 4 of 4.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 3 --
  bun test <file> --parallel=2 --only-failures` on `cli-client.test.ts` and
  `fix-command.test.ts` passed 12 of 12. One of four runs in each of two
  earlier sets failed; those ran across an 80-minute pause of the virtual
  machine.
- **CI:** The job logs of 426 failed CI runs from 2026-12-08 to 2026-12-30
  were searched, and this case does not appear.

**Still open because** the first failure (`printed 0 lines on stdout` after
2.6 s, 2026-10-26) is neither of the two timeouts and was not reproduced. A
recurrence needs the command's capture files and exit code.
