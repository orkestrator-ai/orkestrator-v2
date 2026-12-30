# Fake Codex subprocess probe times out under aggregate load

- **ID:** 0210
- **Status:** resolved

Observed: 2026-10-14

- Test: `fake Codex app-server process > reports its version and rejects unsupported invocations`
- Owner: `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`
- Original command: `mise run test:logged -- --name full-tests -- mise run test`
- Worker configuration: four aggregate groups; Codex bridge used one Bun worker while other host validations ran.
- Failure: default 5000ms timeout, observed duration 5071.20ms.
- Codex package result: 2009 pass, 22 skip, 2 fail in 40.45 seconds. The other failure was an absent pinned Codex binary, an environment prerequisite subsequently installed.
- Evidence: `/tmp/orkestrator-test-run.H9WZ9L/bridges.log.gz`.
- Isolated rerun: `mise run test:logged -- --name fake-codex-isolated -- bun test ./bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged in 0.2 seconds.

Hypothesis: subprocess scheduling or startup delay under concurrent host load exceeded the fixed deadline. The test source was neither changed nor skipped.

## Recurrence — 2026-10-16 (coordinator status-wake review fixes)

`mise run test:logged -- --name review-all-tests -- mise run test` repeated
this timeout at 5012.47 ms with one Codex bridge worker on the shared host.
The bridge group failed only this case; the other four bridge packages passed.
Evidence: `/tmp/orkestrator-test-run.stt8gO/bridges.log.gz` (compressed when
the aggregate completes).

`mise run test:logged -- --name review-codex-fixture-recheck -- bun test ./bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures`
passed unchanged alone in 0.4 seconds. No assertion or timeout was changed.
Concurrent host contention remains an unconfirmed hypothesis.

Recurred on 2026-10-16 at 5066.71 ms in `mise run test` for the coordinator
launch-defaults change (no bridge code touched). The unchanged owning file
passed alone (2 pass, 0 fail). Evidence: `/tmp/orkestrator-test-run.k2ySO0/bridges.log.gz`.

## Recurrence — 2026-10-17 (pane reset review fixes)

`mise run test:logged -- --name full-suite -- mise run test` hit the same
5000 ms timeout with four workspace, one root, two bridge and one protocol
worker slots while browser validation and other worktrees used the host.
The other four bridge packages passed. Evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.XKPva3/bridges.log.gz`
(compressed when the aggregate completes).

`mise run test:logged -- --name fake-codex-isolated -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures`
passed the unchanged owner in 0.2 seconds. No assertion, timeout or skip changed.

## Recurrence — 2026-10-17 (service preview re-baseline)

Recurred on 2026-10-17 at 5000.00 ms in `mise run test` for the service
preview re-baseline (GNU-tool PATH prefix, macOS arm64, Bun 1.4.3; no bridge
code touched). Codex bridge: 2,144 passed, 31 skipped, 1 failed across 78
files; the other four bridge packages passed. `bun test ./src/testing/fake-codex-app-server.test.ts`
in `bridges/codex-bridge` passed the unchanged owning file alone (2 pass,
0 fail, 82 ms). Evidence: `orkestrator-test-run.mVA1hD/bridges.log.gz` in the
macOS temporary directory.

## Electron preview main merge — 2026-10-18

`mise run test:logged -- --name merge-tests -- mise run test` repeated the version/invocation timeout at 5074.82 ms. The unchanged owning file passed with `mise run test:logged -- --name merge-codexfake-owner -- bun test ./bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` (exit 0, 1.1 seconds). Aggregate evidence: `orkestrator-test-run.ItrRrn/bridges.log.gz` below the host temporary directory. No implementation, assertion, timeout or skip changed.

## Main merge validation — 2026-10-18

- **Command:** `mise run test:logged -- --name merge-full-suite -- mise run test`, aggregate reservations 4/1/2/1; one worker for the owning package/group.
- **Observation:** 5,000 ms timeout; owning file passed unchanged in 0.1 s.
- **Owning-file rerun:** `mise run test:logged -- --name merge-rerun-fake-codex-app-server -- bun test --cwd bridges/codex-bridge ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` (exit 0).
- **Evidence:** `orkestrator-test-run.LitzDV/bridges.log.gz`; root group had 3051 passed, 1 skipped and 4 failed, including the separate README installer-link regression; Codex group had 2227 passed and 4 failed.
- **Assessment:** Confirmed recurrence; no implementation, assertion, skip or timeout changed.

## CLI matrices main merge recurrence — 2026-10-18

- **Original command:** `mise run test:logged -- --name merge-tests -- mise run test`, macOS arm64 and Bun 1.4.3; workspace/root/bridges/protocol used 4/1/2/1 worker slots alongside the component browser suite.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` exceeded its 5000 ms deadline (5001.20 ms). The other four bridge packages passed.
- **Owning-file rerun:** `mise run test:logged -- --name merge-codex-owner-node -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged (2 passed, 0 failed, 0.2 seconds logged).
- **Diagnostic caveat:** an earlier root-directory invocation without the bridge's Node preload repeated the timeout (1 passed, 1 failed; 5.8 seconds), so it was not an equivalent isolated bridge check.
- **Evidence:** `orkestrator-test-run.qE7Fuy/bridges.log.gz` and `orkestrator-test-run.SqUuYH/merge-fake-codex-owner.log.gz` below the host temporary directory.
- **Assessment:** the equivalent isolated pass confirms intermittence. Shared-host contention remains a hypothesis; no implementation, assertion, timeout or skip changed.

Aggregate result: exit 1 after 664.7 seconds logged. Codex bridge reported 2230 passed, 34 skipped and this one failure across 2265 tests; all other bridge packages passed.

## Async question prefix review recurrence — 2026-10-18

- **Original command:** `mise run test:logged -- --name complete-suite -- mise run test`, with workspace/root/bridges/protocol reservations of 4/1/2/1 worker slots; browser validation also ran on the shared host.
- **Failure:** the version/invocation case exceeded its 5000 ms deadline (5017.17 ms). The other four bridge packages passed.
- **Owning-file rerun:** `mise run test:logged -- --name codex-fake-process-node-recheck -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged (0.2 seconds logged).
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.LC3ZRI/bridges.log.gz` (compressed when the aggregate completes).
- **Assessment:** confirmed recurrence; no implementation, assertion, timeout or skip changed.


## OpenCode sign-in main merge — 2026-10-19

- **Scope:** `origin/main` at `cd443028` merged into pre-merge HEAD `d897a4eb`; no Codex bridge source or test changed.
- **Original command:** the testing guide's macOS GNU-tool PATH prefix with `/opt/homebrew/bin:/usr/bin` ahead of ambient shims, `mise run test:logged -- --name merge-tests -- mise run test`. Workspace/root/bridges/protocol reserved 4/1/2/1 slots alongside component and isolated-stack browser validation.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` exceeded 5000 ms (5000.00 ms) in `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`.
- **Owning-file rerun:** the same PATH with `mise run test:logged -- --name merge-codex-fake-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged (exit 0, 0.2 seconds logged).
- **Suite counts:** Codex reported 2230 passed, 34 skipped and one failed across 2265 tests in 82 files (49.00 seconds). The other four bridge packages passed; the bridge group finished in 164.5 seconds.
- **Evidence:** `orkestrator-test-run.tW4jss/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed intermittent recurrence. Concurrent subprocess load is a hypothesis; no implementation, assertion, timeout or skip changed.

## Remote sidebar reorder review recurrence — 2026-10-21

- **Original command:** `mise run test:logged -- --name reorder-suite -- mise run test`, default workspace/root/bridges/protocol reservations of 4/1/2/1, on the shared macOS host.
- **Failure:** the version/invocation case exceeded its 5000 ms deadline (5063.14 ms). The other four bridge packages passed.
- **Owning-file rerun:** `mise run test:logged -- --name reorder-codex-fake-node-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged (exit 0, 0.2 seconds logged).
- **Evidence:** `orkestrator-test-run.U6kMZC/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed intermittent recurrence; host contention remains a hypothesis. No implementation, assertion, deadline or skip in the owner changed.

## Claude revision-token third main merge — 2026-10-22

- **Original command:** `mise run test:logged -- --name revtok-main3-tests -- mise run test`; workspace/root/bridges/protocol reservations 4/1/2/1 alongside browser and Electron checks.
- **Failure:** the version/invocation case timed out at 5027.15 ms. Codex reported 2242 passed, 34 skipped and one failed across 84 files (49.14 s); the other four bridge packages passed.
- **Unchanged whole owner:** `mise run test:logged -- --name revtok-main3-codex-owner-node -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed in 0.2 s. A root-preload diagnostic invocation also passed (0.8 s).
- **Evidence:** `orkestrator-test-run.YKWNcv/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed recurrence; concurrent subprocess scheduling remains a hypothesis. No implementation, assertion, timeout or skip changed.

## Released Claude wakeup validation — 2026-10-23

- **Original command:** `mise run test:logged -- --name repository-tests -- mise run test`; workspace/root/bridge/protocol reservations 4/1/2/1, one Codex worker, alongside isolated browser validation and other worktrees.
- **Failure:** the version/invocation test timed out at 5002.54 ms. Codex reported 2254 passed, 38 skipped, 2 failed across 84 files (59.49 s); the other failure was the event-byte estimator's 50 ms timing assertion.
- **Unchanged owner:** `mise run test:logged -- --name codex-process-node -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed (exit 0, 0.2 s logged).
- **Evidence:** `orkestrator-test-run.XHMi6K/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed recurrence; subprocess scheduling under shared-host load remains a hypothesis. No assertion, timeout or skip changed.


## Multi Review divider review validation — 2026-10-24

- **Original command:** `mise run test:logged -- --name resize-aggregate -- mise run test`; default workspace/root/bridges/protocol reservations 4/1/2/1, one Codex worker, alongside the component browser suite.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` in `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts` timed out at 5000.00 ms. The other four bridge packages passed.
- **Suite counts:** Codex reported 2303 passed, 40 skipped and one failed across 2344 tests in 86 files (31.19 s); the bridge group finished in 181.1 s.
- **Unchanged owner:** `mise run test:logged -- --name codex-fake-server-node-rerun -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed (exit 0, 2 passed, 0 failed, 0.2 s logged).
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.bqXLeN/bridges.log.gz` after aggregate completion.
- **Assessment:** confirmed recurrence; subprocess scheduling under concurrent host load remains a hypothesis. No bridge implementation, assertion, timeout or skip changed.


## Transcript-history main refresh — 2026-10-24

- **Merge parents:** `109a3a90509f3b5f258881f9004c4fde4747f0a9` and `d6ed0717d00a9a04ba658ba6c50e0978bc2011a6`.
- **Original command:** `env -u PORT mise run test:logged -- --name merge-complete-suite -- mise run test`, with the testing guide's GNU-tool PATH and `ORKESTRATOR_TEST_AREA_BASE=0014505caeed69395b3cc996dd541fcc6df12c23`. The default workspace/root/bridge/protocol reservations were 4/1/2/1; Codex used one worker after the bridge group waited 922.7 seconds for host capacity.
- **Suite counts:** Codex reported 2,346 passed, forty skipped and two failed across 2,388 tests in 88 files (109.27 seconds).
- **Failure:** 5027.62 ms; shared-host load exceeded 140 during this validation.
- **Complete unchanged owner:** `env -u PORT mise run test:logged -- --name merge-codex-fake-process-owner -- bun test --cwd bridges/codex-bridge ./src/testing/fake-codex-app-server.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed (exit 0, 0.3 seconds logged).
- **Evidence:** `orkestrator-test-run.YFMbrr/bridges.log.gz` below the host temporary directory after aggregate finalization; outer run `orkestrator-test-run.I7HssJ`.
- **Assessment:** confirmed intermittent recurrence. Host contention remains a hypothesis; no implementation, assertion, deadline or skip changed.

## Design-agent links main merge — 2026-10-24

- **Original command:** the testing guide's GNU-tool PATH with `ORKESTRATOR_TEST_AREA_BASE=$(git merge-base HEAD MERGE_HEAD) mise run test:logged -- --name merge-tests -- mise run test`, merging `0014505caeed69395b3cc996dd541fcc6df12c23` into `ce4e1b007c4797868255438bd67d5d5168098773`.
- **Workers:** workspace/root/bridges/protocol reservations 4/1/2/1; bridge packages each used one Bun worker on the shared macOS host.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` exceeded five seconds (5000.00 ms). Four of the five bridge package tasks passed; this was the only bridge test failure.
- **Unchanged owner:** `mise run test:logged -- --name merge-codex-fixture-owner -- bun --cwd=bridges/codex-bridge test ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed (exit 0, 0.1 seconds logged).
- **Evidence:** `orkestrator-test-run.O0jvRO/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed intermittent fixture-process deadline; contention remains a hypothesis. No implementation, assertion, timeout or skip changed.


## Bun gate and preview coverage review — 2026-10-24

- **Original command:** `mise run test:logged -- --name review-default-suite -- mise run test`, Bun 1.4.4 on macOS arm64. Workspace/root/bridges/protocol reservations were 4/1/2/1; the Codex package used one worker while other worktrees and the two Docker architecture builds ran.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` timed out after 5000 ms (5049.19 ms observed). No bridge source changed.
- **Suite counts:** Codex reported 2356 passed, 40 skipped and one failed across 2397 tests in 88 files (60.49 seconds). The other four bridge package tasks passed.
- **Unchanged owner:** `mise run test:logged -- --name review-fake-codex-isolated -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1` passed both tests with zero failures (0.1 seconds logged).
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.2BemPO/bridges.log.gz` after aggregate finalization; outer run `orkestrator-test-run.LLUEZq`.
- **Assessment:** confirmed intermittent recurrence; host scheduling contention remains a hypothesis. No implementation, assertion, deadline or skip changed.


## Activity sort review fixes — 2026-10-25

- **Original command:** `mise run test:logged -- --name activity-repository -- mise run test`, on `activity-sort-order-6c8937d415e6-r1` with the activity sorting fixes staged. Workspace/root/bridges/protocol reservations were 4/1/2/1; Codex used one worker. The bridge group waited 125.8 seconds for shared host capacity.
- **Failure and counts:** `fake Codex app-server process > reports its version and rejects unsupported invocations` timed out at 5000.00 ms. Codex reported 2356 passed, forty skipped and one failed across 2397 tests in 88 files (39.04 seconds); the other four bridge packages passed.
- **Complete unchanged owner:** `mise run test:logged -- --name activity-codex-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed both tests in 0.1 seconds (exit 0).
- **Evidence:** `orkestrator-test-run.iufUhv/bridges.log.gz` after aggregate finalization; outer artifact `orkestrator-test-run.Kpp8NC/activity-repository.log.gz`, under the host temporary directory.
- **Assessment:** confirmed intermittent recurrence. Shared-host scheduling remains a hypothesis; no bridge implementation, assertion, timeout or skip changed.


## Criterion verification review — 2026-10-28

- **Aggregate:** `mise run test:logged -- --name review-repair-default -- mise run test`, on the structured-ticket branch. The run waited 559 seconds for the shared host lease; workspace/root/bridges/protocol reservations were 6/1/2/1.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` timed out at 5000 ms in the bridge group.
- **Complete owning-file rerun:** `mise run test:logged -- --name codex-fixture-rerun -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed (1.4 s).
- **Evidence:** `orkestrator-test-run.bgBVht` under the host temporary directory.
- **Assessment:** confirmed intermittent recurrence; no implementation, assertion, timeout or skip in this owner changed.


## Scheduling switch review — 2026-10-29

The exact `mise run test` retry (through `test:logged`, name
`scheduling-review-full-tests`) repeated this unchanged owner's five-second
deadline at 5010.52 ms. The complete owner passed alone (exit 0, 0.3 s):

```sh
mise run test:logged -- --name scheduling-fake-codex-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures
```

Aggregate evidence: `orkestrator-test-run.w2FXh0/bridges.log.gz` under the host
temporary directory after aggregate finalization. No implementation,
assertion, deadline or skip changed in this owner.

## Settings layout review — 2026-10-31

- **Original command:** `mise run test`, at implementation commit `d639571b2`; workspace reservation six slots with two isolated Bun workers for web/desktop and four for backend, bridges reservation two slots with one worker per provider. The component browser suite also ran on the shared host. The aggregate waited about 658 seconds for capacity and exited 1 after 1461 seconds.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations`, `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`, exceeded 5000 ms (5000.96 ms). The owning package reported 2313 passed, 53 skipped, one failed across 103 files.
- **Complete unchanged owner rerun:** the following one-worker command passed (exit 0, 0.4 seconds logged). Multi-file commands ran the two complete owners sequentially with Bun isolation. Passing raw output was removed by the bounded logger.

```sh
mise run test:logged -- --name codex-timeout-isolated -- bun test --cwd bridges/codex-bridge ./src/testing/fake-codex-app-server.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures
```

- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.4NhQjk/bridges.log.gz`.
- **Assessment:** recurrence confirmed by the unchanged owner pass. Shared-host scheduling pressure is a hypothesis, not an established cause. No implementation, assertion, deadline or skip in the owning file changed; the aggregate remains non-green.

## Recurrence — 2026-11-01 (throttled logger review)

Preparation's `mise run test` failed this unchanged owner (5000.07 ms; isolated owner passed in 0.1 s).
The aggregate runs bounded concurrent workspace, root, bridge and protocol groups;
its exact granted worker counts were not included in the review package.
The captured cross-suite totals are lower bounds: 31,617 passes, seven failures
(including four browser failures), and 310 not run. No timeout was changed.

`mise run test:logged -- --name recorded-codex-owner -- bun test --cwd bridges/codex-bridge ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed unchanged. The same owner also passed
alone on detached `origin/main` at `9eca79311b06e624e8799feb069052a7009eeeef`.
This isolated pass confirms intermittency, not a load-related root cause.
Original failure evidence: `.orkestrator/review-artifacts/review-validation-2b4eea63-cf5c-4639-ad6f-82564be561bf/validation-04.stdout.txt`.

## Observation, 2026-11-04

- **Command:** `mise run test` (default aggregate), tab focus branch; the same run as case 0093's observation of this date.
- **Failure:** timed out after 5002.36 ms in `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`.
- **Owning-file rerun:** `mise run test:logged -- --name codex-alone -- bun test --cwd bridges/codex-bridge src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed (0.1 s).
- **Hypothesis:** not established. The change under test touches no bridge code. No assertion, timeout or skip was changed.

## Environment-deletion main merge — 2026-11-06

- **Original command:** `mise run test:logged -- --name merge-default -- mise run test`, merging `aeb6617edd1cc0a525c74eedf2b432584ac83b41` with `9f94b114204f3f98c643bc3489d2ac7d2c5220c6`. The aggregate granted the bridge group two worker slots; the Codex package used one isolated worker. The component browser suite and isolated gateway smoke also ran on this host.
- **Failure:** `fake Codex app-server process > reports its version and rejects unsupported invocations` exceeded 5000.00 ms. Codex reported 2,400 pass, 63 skip and one fail across 113 files (80.07 s); the bridge group exited 1 after 151.6 s.
- **Original evidence:** `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.HtWRHT/bridges.log.gz` (compressed by aggregate finalization).
- **Complete unchanged owner rerun:** `mise run test:logged -- --name merge-codex-fake-alone -- bun test --cwd bridges/codex-bridge ./src/testing/fake-codex-app-server.test.ts --parallel=1 --only-failures` passed with exit 0 in 0.3 s. Passing raw output was removed by the logged runner.
- **Assessment:** recurrence of the known intermittent deadline. The cause is not established; no assertion, timeout, skip or implementation in this owner changed. The original aggregate remains non-green.

## Investigation — 2026-11-06 (not reproduced; still open)

- 200 in-process repetitions of the owner passed (`mise run test:logged -- --name br-fakecodex-stress -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/testing/fake-codex-app-server.test.ts --rerun-each=200`, 15.9 s).
- 40 fresh-process runs of this owner together with `runtime-env.test.ts`
  (`--parallel=2`), idle and then with three CPU-bound loops and host load
  average 37, passed (`br-0093-loop`, `br-0093-loop-load`).
- A standalone harness spawned the fake's `--version` / `exec` paths 1,500
  times (six at a time, with the parent's event loop blocked 30 ms in every
  40 ms) on both Bun 1.4.0 and 1.4.4. Every child emitted `close`.
- Observation: the case and 0093 have the same shape. In each, the timed-out test
  is the *first* in its file to spawn a child process. The later spawning tests
  (here the app-server handshake, with its own 2 s inner wait) have not been
  reported. The deadline is always reached at about 5,000 ms, never a few
  hundred ms past it, which fits a child whose exit is never observed better
  than a slow start, because the next test's 2 s wait would also catch a slow start.
  Unconfirmed. The next recurrence should record whether the child process
  was still alive and whether `exit` fired without `close`.

## Deadline change, still open (2026-11-15)

`bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`: the file's local `waitFor` default deadline (2 s, used by the app-server handshake case) is now a 30 s hang watchdog on a message the fake will send. The recorded failure (the first test, `runOnce` waiting for `close`, hitting the default 5 s budget) now gets the 60 s default from `tests/default-test-timeout.ts`. As with 0093 this does not help if the child's exit is genuinely never observed, and I did not reproduce it (the file passed, 2.4 s with its neighbours). Left open for the same recurrence evidence 0093 asks for.

## Investigation (2026-11-19) — not reproduced on macOS; still open

0093, 0210 and 0219 share one shape: a test (or, for 0219, the old per-test
bridge stop) waits for a spawned child's `exit` or `close` and hits its full
budget. On macOS with Bun 1.4.4 at host load about 35, two probes tried to make
that exit go unobserved:

- 300 fresh Bun processes, eight at a time, each spawning
  `fake-codex-app-server.mjs --version` and waiting for `close` with an 8 s
  watchdog: no hang, every output intact.
- One Bun process running 2,000 children 24 at a time, alternating
  `spawn(fake --version)` (waiting for `close`) and `execFile("/bin/sh", ["-c",
  "echo hi"])` (the shape of 0093's helper), with a 15 s watchdog per child:
  2,000 done, no hang (4.9 s).

Neither reproduced a lost exit, so no code changed. The next recurrence should
still record whether the child was alive and whether `exit` fired without
`close`.

## Sweep (2026-12-08): not reproduced; still open, now self-reporting

- **No recurrence on CI since 2026-11-19:** the logs of all 31 failed
  `Tests (root-bridges)` jobs of the "CI" workflow since 2026-11-25 (179 more
  passed) list no failure of this owner (`gh run view <run> --log-failed
  --job <job>`, every `(fail)` line). The recorded observations were mostly
  local `mise run test` aggregates, which this sweep cannot see.
- **Not reproduced on Linux:** `mise run test:logged -- --name
  stress-0093-0210-0219 -- bun scripts/test-under-contention.ts --
  <loop>` (six CPU burners pinned with the command to one core, base
  `922113751`). The loop made 30 fresh-process runs of `bun test
  ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts
  --preload ../../tests/setup-node.ts --parallel=2` (from
  `bridges/codex-bridge`) and 30 of `bun test ./src/acp-generalization.test.ts
  --preload ../../tests/setup-node.ts --parallel=1` (from
  `bridges/acp-bridge`). PASS, 60 of 60, 113.0 s.
- **Change: the test now reports the hang itself.** Every note since
  2026-11-06 asks the next recurrence to say whether the child was still
  alive and whether `exit` fired without `close`; a bare timeout says
  neither. `bridges/codex-bridge/src/testing/child-hang-watchdog.ts` records
  the child's spawn, `exit`, `close`, output and stream ends as they happen.
  At 45 s, below the 60 s test floor, it fails the test with that record
  (for example `alive=yes exit=never close=never stdout=0B open`).
  It wraps `runOnce`, the spawn-and-wait-for-`close` helper of
  `reports its version and rejects unsupported invocations`.
  The watchdog only replaces the bare timeout with that report. It is not a
  shorter deadline: these children take milliseconds. No assertion changed.
- **Needed to close:** one recurrence with that report. A `close` that never
  arrives after `exit` points at stream handling in Bun's child process; a
  child that is alive with no output points at its start; neither seen
  points at the parent's event loop.

## Investigation (2026-12-16)

On `fc552f5ce`, macOS arm64 with Bun 1.4.4 and host reachability off,
the three Codex owners passed 100 repetitions in one invocation and
100 fresh invocations under six unpinned CPU burners. Another 25 fresh
invocations at background priority ran beside two account-switch suites.
All 225 runs passed (2,925/2,925 tests across the three files).

```sh
mise run test:logged -- --name codex-before --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures --rerun-each=100
mise run test:logged -- --name codex-fresh --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -ec 'for i in {1..100}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
mise run test:logged -- --name cold-child --show-output -- taskpolicy -b bash -ec 'for i in {1..25}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
```

Both one-shot invocations completed in every run, including the first
spawn in each fresh process. Keep open for a watchdog report identifying
which invocation stalled and whether it was still alive, had exited or
was waiting for a pipe. The separate shell in 10305 is insufficient
evidence about this child.

## Resolution (2026-12-30)

- **Root cause:** Bun 1.4.4 lost child-process events. When an event-loop tick
  ran inside another (an awaited `expect(promise).resolves` or `.rejects` did
  this in `bun test`), the outer tick skipped the rest of its ready events. A
  child's output pipes, and on macOS its exit, are watched one-shot, so a
  skipped event never came again and `close` never fired
  ([upstream notes](../../../upstream-issues/bun-nested-tick-loses-child-process-events.md)).
  `runOnce` waits for that `close`.
- **Fix:** Bun 1.5.0, the project's pin since `42d2db26c` (2026-12-19), no
  longer runs that nested tick. The code of this test did not change now. Its
  hang report stays, so a new loss would name itself.
- **Reproduced:** yes, by injection. A scratch test spawned two children at a
  time exactly as this test does (`spawn(bun, [fake-codex-app-server.mjs, "--version"])` on pipes), then awaited
  `expect(Bun.sleep(1)).resolves` while they finished. Bun 1.4.4 hung 7 of 60 rounds, with `exit` seen and `close=never`; without the nested tick, 0 of 60. Bun 1.5.0 hung 0 of 1,060.
  The committed probe (`scripts/lost-child-event/nested-tick.ts`, 500
  iterations) agrees: 1.4.4 lost 82 of 1,000 closes in `sleep` mode and 75 of
  1,500 in `resolves`; 1.5.0 lost none. All of this ran on Linux arm64.
- **Not established:** which work ran the nested tick in the recorded aggregate
  runs, and nothing was run on macOS, where they happened.
- **No recurrence since the upgrade:** the last recorded failure predates it,
  and none of the 45 failed `root-bridges` CI jobs from 2026-12-19 to
  2026-12-30 lists this test.
- **Stress:** `mise run test:logged -- --name s-child -- bun
  scripts/test-under-contention.ts --core 14 --burners 6 -- <loop>` over
  `runtime-env.test.ts`, `fake-codex-app-server.test.ts` and
  `child-hang-watchdog.test.ts` in fresh processes: 30 of 30, 24.0 s, Bun
  1.5.0, base `575588b6d`.
