# CLI local-lifecycle scenario: the backend's stop returns null

- **ID:** 1007
- **Status:** open
- **Date observed:** 2026-10-26
- **Test:** `packaged client against a real backend > scenario: local-lifecycle`
- **Owning file:** `packages/cli/tests/cli-client.test.ts:213`
- **Original command:** `mise run test` on branch `todo-0033-remote-host-upgrades-e94b3d6c2a08` (base `93018933`), Bun 1.4.4 on Arch Linux x64 (Linux host C, x64, 12 cores), host load average 15–17 with other worktrees running suites. The branch changes one human line of `host status` in the CLI, which this scenario does not read.
- **Failure:** after 2,997.52 ms, in the scenario's `finally`: `expect(await backend.stop()).toBe(0)` received `null` (the backend process ended without an exit code, i.e. by signal or before the stop recorded one). Just before it the log shows "Recording failed; relay requests are refused. The recording is incomplete." from another scenario.
- **Suite counts:** CLI package 322 passed, 2 skipped, 1 failed across 325 tests in 30 files (31.57 s).
- **Isolated rerun:** `bun test --preload ../../tests/setup-node.ts --parallel=2 tests/cli-client.test.ts` from `packages/cli`: 9 passed.
- **Evidence:** `/tmp/orkestrator-test-run.s0jA9M/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` on Linux host C.
- **Hypothesis:** under load the test backend exits by signal (or the stop's deadline escalates to a kill) so no exit code is recorded. Not confirmed.

## Triage (2026-11-15)

- **Analysis:** `backend.stop()` in `packages/cli/scenarios/harness.ts` returns `child.exitCode` without signalling when the backend has already exited. A `null` therefore means the backend had already died by a signal before the scenario's `finally`, 3 s in, not that the 20 s stop escalation fired. Who signalled it is not established. Still open.

## Note (2026-12-08, flake sweep)

- **The local-lifecycle CI hangs are a different failure.** `scenario:
  local-lifecycle` failed in CI runs 45036778863 (2026-11-22), 45088582491
  (2026-11-23), 45736587516 (2026-11-26) and 45985212576 (2026-11-27). Three
  are 120 s timeouts that name nothing. Run 45736587516 names
  `[connection add] … did not settle (stdout, stderr open; exitCode 0)`, the
  lost pipe end-of-file resolved under
  [1001](1001-cli-retry-and-retention-empty-json.md). None shows this case's
  symptom, `backend.stop()` returning `null`.
- **The original symptom is unattributed.** `null` means the backend had
  already ended by a signal before the scenario's `finally` (triage of
  2026-11-15). It was observed on Linux host C on 2026-10-26. On the same host,
  around the same time, the production backend was repeatedly SIGKILLed during
  agent-run suites by a sender that was never identified (see
  [testing-guide.md](../../../development/testing-guide.md#production-orkestrator-shares-this-host)).
  That is a possible cause, but nothing ties this failure to it. No
  recurrence in CI failure logs from 2026-11-16 to 2026-12-07.
- **Status stays open:** what would settle it is the signal and its sender
  on the next occurrence. The 2026-12-08 stage timeline is appended only when
  a stage fails, and `stop()` still returns only the exit code, so this
  failure would again print just `null`. The signal name needs
  `backend.process.signalCode`, and its sender a kernel or audit record
  (`journalctl -k`, auditd) from the same minute.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed before the diagnostic changes (42 passed each) and three with the harness tests included afterwards (54 passed each).

No null stop result. The clean-stop assertion now includes the backend PID and signal, keeping the zero-exit requirement. Correlate a recurrence with a kernel or audit event to identify the sender.

```sh
mise run test:logged -- --name cli-load --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts --parallel=2 --only-failures; done'
mise run test:logged -- --name cli-after --show-output -- bun scripts/test-under-contention.ts --core 5 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/cli-client.test.ts ./tests/fix-command.test.ts ./tests/scenario-harness.test.ts --parallel=2 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 12 of 12 runs under contention. The job logs of 426 failed CI
runs from 2026-12-08 to 2026-12-30 were searched, and this case does not
appear.

**Still open because** `null` means that a signal ended the backend, and no
record says who sent it. To-do 8316 follows the sender of such signals.
