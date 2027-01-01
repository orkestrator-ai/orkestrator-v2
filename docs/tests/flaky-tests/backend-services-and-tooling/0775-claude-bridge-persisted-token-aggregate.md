# Claude bridge persisted-token cases rejected under aggregate load

- **ID:** 0775
- **Status:** open
- **Date observed:** 2026-10-24
- **Tests:**
  - `Electron backend command registry > authenticates the persisted Claude token when a bridge arrives between health checks`
  - `Electron backend command registry > replaces a healthy Claude bridge when its persisted token does not authenticate`
- **Owning file:** `apps/backend/tests/commands-registry-servers.test.ts`
- **Original command:** `mise run test:logged -- --name full-suite-2 -- mise run test` on Mac B (MacBook Pro, Apple M5 Max, 18 cores), branch `todo-0041-control-mcp-voice-4a2c0ccc548b` rebased onto `main` at `a5d78cfc`.
- **Worker configuration:** the default aggregate host-capacity plan (workspace, root, bridge and protocol groups concurrently).
- **Failure:** `start_claude_server` rejected instead of resolving (`expect(received).resolves.toEqual(expected)`, line 1875, after 3,415.90 ms); the log beside it shows `[agent-accounts] Failed to sync the Claude login into the container: failed to connect to the docker API at unix:///tmp/orkestrator-no-docker-<pid>.sock`.
- **Suite counts:** backend: 10,866 tests across 639 files, 10,734 passed, 115 skipped, 17 failed (these two, case 0244, and 14 OpenCode execution-policy conformance cases that fail on `main` because #1198 moved the pin to 1.19.4 while the test expects 1.19.0) in 626.64 s.
- **Failure evidence:** `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.NcXAI6/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
- **Isolated rerun:** `bun test ./tests/commands-registry-servers.test.ts` from `apps/backend` passed unchanged: 26 pass, 0 fail.
- **Hypothesis:** the container Claude-login sync that `main` added for agent accounts (#1210, #1213) runs against the fake Docker socket and, under aggregate load, its failure path or timing reaches `start_claude_server`'s promise. The change being validated (Control MCP credentials and gateway) does not touch bridge start, agent accounts or Docker. Unconfirmed.

## Triage 2026-10-25

- **Disposition:** open.
- **Evidence:** the rejection reason from `start_claude_server` was not recorded. The container login sync catches and logs its own failure and returns false (`agent-accounts-containers.ts:771`), so that log line alone should not reject the start; the hypothesis is weaker than it reads. No later commit changes the two cases.
- **Next step:** on recurrence, record the rejection message. Check whether these two cases inject container runners, so the sync never reaches the fake Docker socket. Related: [0750](../environments-and-containers/0750-container-server-startup-aggregate-timeout.md) (same file).


## Direct-history cursor review validation — 2026-10-27

- **Original command:** `mise run test:logged -- --name repository-tests -- mise run test`, workspace/root/bridges/protocol reservations 4/1/2/1, with other worktrees validating on the shared host.
- **Failures:** `Electron backend command registry > replaces a healthy Claude bridge when its persisted token does not authenticate` and `Electron backend command registry > authenticates the persisted Claude token when a bridge arrives between health checks` exceeded five seconds (5,004.99 and 5,003.48 ms). The latter also reported a between-test rejection: `Container is not running`, `retryable: true`, `retryAfterMs: 500`, from `startContainerServer` through `startContainerClaudeServer`, at the test's line 1912. The log also recorded container-login sync failing against the fake Docker socket.
- **Owning-file rerun:** `mise run test:logged -- --name servers-owner -- bun test --cwd apps/backend ./tests/commands-registry-servers.test.ts --parallel=1 --only-failures` passed the complete unchanged owner (exit 0, 32.6 s).
- **Evidence:** `orkestrator-test-run.wESThp/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` below the host temporary directory after aggregate completion. Aggregate results are recorded in [1140](../aggregate-validation-runs/1140-direct-history-cursors-0232-validation.md).
- **Assessment:** credible recurrence. The rejection is now recorded, but the startup timing and fake-Docker interaction remain unproven causes. No implementation, assertion, deadline or skip changed.

## Triage 2026-11-15

- **Disposition:** open.
- **Evidence:** `start_claude_server` raises "Container is not running" when `isContainerRunning` returns false, and that function maps *any* `docker inspect` failure to false (`commands-container-exec.ts`). The 2026-10-27 recurrence was two five-second budget timeouts whose late rejection arrived after `withFakeDocker` had restored `PATH`, so the late inspect no longer reached the fake: that part is the default budget, now a 60 s hang watchdog (`tests/default-test-timeout.ts`). The first observation (3,415.90 ms, inside the budget) is not explained: some `docker` call in the test reached the no-docker socket rather than the fake. Not reproduced.
- **Next step:** on recurrence inside the budget, record which `docker` binary and `PATH` the failing inspect used.

## Note (2026-12-08, flake sweep): still open

- **CI:** The failed-job logs of 509 failed CI runs from 2026-11-16 to 2026-12-07 (`gh run view --log-failed`) were searched for this case's test names and owning file; neither test failed. The last recorded failure is
  2026-10-27.
- **Tried:** nothing new. The 2026-10-27 timeout variant is covered by the
  60 s default (`6302f96c6`). Why `start_claude_server` was rejected on
  2026-10-24 was never recorded.
- **Needed:** on a recurrence inside the budget, the `docker` binary and
  `PATH` the failing `docker inspect` used (2026-11-15 triage).

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed under contention (159 passed and two skipped per run).

Both persisted-token tests completed even with a staged-login refresh error in the group log. On an in-budget rejection capture the failing inspect's executable path, exit status and timing relative to fixture teardown. The login warning alone does not identify the failed command.

```sh
mise run test:logged -- --name registry-load --show-output -- bun scripts/test-under-contention.ts --core 7 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/commands-registry-terminal.test.ts ./tests/commands-registry-servers.test.ts ./src/core/build-pipeline/scheduling.test.ts ./src/core/storage/resource-events.test.ts --parallel=4 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 6 of 6 runs under contention. The job logs of 426 failed CI
runs from 2026-12-08 to 2026-12-30 were searched, and this case does not
appear. `isContainerRunning` reports every failed `docker inspect` as “not
running”, so a slow or refused inspect can produce the recorded `Container is
not running`. That was read in the code, not observed.

**Still open because** nothing shows that this is what happened in the
recorded runs. A recurrence needs the inspect call's own error.
