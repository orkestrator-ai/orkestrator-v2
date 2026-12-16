# ACP generalization hook timeout

- **ID:** 0219
- **Status:** resolved
- **Date observed:** 2026-10-15
- **Test:** `ACP protocol generalization > serves filesystem and bounded terminal
  requests from the fake agent`
  (`bridges/acp-bridge/src/acp-generalization.test.ts:60`).
- **Original command:** `PATH="/opt/homebrew/opt/bash/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/opt/findutils/libexec/gnubin:/opt/homebrew/opt/gnu-tar/libexec/gnubin:/opt/homebrew/opt/grep/libexec/gnubin:/opt/homebrew/opt/gnu-sed/libexec/gnubin:/opt/homebrew/bin:$PATH" mise run test:logged -- --name merge-main-full-suite -- mise run test`.
- **Worker configuration:** bridge package `--parallel=1`; Turbo runs up to two
  bridge packages concurrently under the shared host-capacity scheduler.
  Other worktree validations were active on the host.
- **Failure:** Bun reported `a beforeEach/afterEach hook timed out for this test`
  after 60,007.87 ms.
- **Failure evidence:** `/tmp/orkestrator-test-run.jDL6Dp/bridges.log`.
- **Suite counts:** ACP 499 passed, 3 skipped, 1 failed across 503 tests in
  32 files (140.13 seconds). Four of five bridge package tasks passed.
- **Isolated rerun:** `mise run test:logged -- --name acp-generalization-isolated
  -- bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts
  ./src/acp-generalization.test.ts --parallel=1 --only-failures` passed unchanged
  in 0.5 seconds (3 tests).
- **Hypothesis:** the failure is in a shared fixture lifecycle hook under
  aggregate load. The isolated pass does not identify which hook operation
  consumed the budget; no product defect has been established.
- **Disposition:** recorded without skipping, loosening, or changing the test.

- **Package rerun:** `mise run test:logged -- --name acp-bridge-recheck --
  bun run --cwd bridges/acp-bridge test:bridge` passed unchanged in
  107.4 seconds.

## Recurrence on 2026-10-16 during the storage writer guards merge

- **Original command:** `mise run test:logged -- --name merge-tests -- mise run test`.
- **Worker configuration:** ACP `--parallel=1`, up to two bridge packages in
  Turbo, with other worktree validations active on the shared host.
- **Failure:** the same test at `acp-generalization.test.ts:60` reported
  `a beforeEach/afterEach hook timed out for this test` after 60,003.57 ms.
- **Suite counts:** ACP 567 passed, 3 skipped, 1 failed across 571 tests in
  36 files (148.66 seconds); the other four bridge package tasks passed.
- **Evidence:** `/tmp/orkestrator-test-run.Q27xqQ/bridges.log.gz`.
- **Isolated rerun:** `mise run test:logged -- --name merge-acp-isolated --
  bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts
  ./src/acp-generalization.test.ts --parallel=1 --only-failures` passed unchanged
  (3 tests; logged command 0.9 seconds).
- **Hypothesis:** consistent with the existing shared-fixture cleanup timeout
  under aggregate load. No test or product code was changed for this recurrence.

## Recurrence — 2026-10-16 (temporary host port main merge)

- **Original command:** `mise run test:logged -- --name merge-tests -- mise run test`,
  using the testing guide's GNU-tool PATH. Workspace/root/bridges/protocol
  reserved 4/1/2/1 slots; component browser validation ran alongside it.
- **Failure:** the fixture hook timed out at 60008.13 ms in
  `ACP protocol generalization > serves filesystem and bounded terminal requests from the fake agent`.
- **Suite counts:** ACP 574 passed, three skipped and one failed across
  578 tests in 37 files (167.06 s); the other four bridge packages passed.
- **Isolated rerun:** `mise run test:logged -- --name merge-acp-generalization-isolated -- bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts ./src/acp-generalization.test.ts --parallel=1 --only-failures`
  passed the unchanged owning file (exit 0, 0.4 s).
- **Evidence:** `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.MTrBXO/bridges.log.gz`.
- **Disposition:** confirms an intermittent recurrence; the existing fixture
  contention hypothesis remains unconfirmed. No assertion, timeout or skip changed.


## Main merge recurrence — 2026-10-18

- **Command:** `mise run test:logged -- --name merge-15f6cd-acp-rerun -- bun run --cwd bridges/acp-bridge test:bridge`, one isolated Bun worker.
- **Failure:** the same hook exceeded 60004.23 ms; ACP reported 622 passed, 3 skipped and 2 failed across 627 tests.
- **Owning-file rerun:** `mise run test:logged -- --name merge-15f6cd-acp-owners -- bun test --cwd bridges/acp-bridge ./src/acp-http.test.ts ./src/acp-generalization.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed unchanged, exit 0, in 6.6 seconds.
- **Evidence:** `orkestrator-test-run.KPQz1y/merge-15f6cd-acp-rerun.log.gz` below the host temporary directory.
- **Assessment:** confirmed intermittent recurrence; no timeout, assertion or skip changed.

## Structured review layout validation recurrence — 2026-10-21

- **Command:** `mise run test:logged -- --name complete-tests -- mise run test`.
- **Workers:** ACP `--parallel=1`, two bridge packages under Turbo; aggregate
  groups reserved 4/1/2/1 workspace/root/bridge/protocol slots. Browser checks
  and another worktree's validation were active on the host.
- **Failure:** the filesystem/terminal fixture hook timed out at 60009.03 ms.
  ACP reported 646 passed, 3 skipped, 1 failed across 650 tests in 43 files
  (263.61 s); the other four bridge package tasks passed.
- **Evidence:** `orkestrator-test-run.RzbPLB/bridges.log.gz` under the host
  temporary directory.
- **Owning-file rerun:** `mise run test:logged -- --name acp-generalization-rerun -- bun --cwd=bridges/acp-bridge test ./src/acp-generalization.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`
  passed unchanged (3 tests, exit 0, 1.2 s logged).
- **Assessment:** confirms the existing intermittent fixture lifecycle timeout.
  Shared-host contention remains a hypothesis; no assertion, timeout or skip changed.

## Two-column report main merge — 2026-10-21

ACP filesystem/terminal generalization hit its 60-second hook deadline (60,013.01 ms); its complete unchanged owner passed with the Node preload in 1.6 seconds (`merge-acp-owner`). See [0629](../aggregate-validation-runs/0629-two-column-main-merge-validation.md) for commands, worker configuration, counts and evidence. No source, assertion, timeout or skip changed.

## Released Claude wakeup validation — 2026-10-23

- **Original command:** `mise run test:logged -- --name repository-tests -- mise run test`; workspace/root/bridge/protocol reservations 4/1/2/1, one ACP worker, alongside isolated browser validation and other worktrees.
- **Failure:** the same filesystem/terminal test's fixture hook timed out at 60007.83 ms. ACP reported 654 passed, 3 skipped, 1 failed across 44 files (293.14 s).
- **Unchanged owner:** `mise run test:logged -- --name acp-generalization-node -- bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts ./src/acp-generalization.test.ts --parallel=1 --only-failures` passed (exit 0, 1.9 s logged).
- **Evidence:** `orkestrator-test-run.XHMi6K/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirmed intermittent fixture lifecycle timeout; shared-host contention remains a hypothesis. No assertion, timeout or skip changed.


## Per-machine agent accounts main merge — 2026-10-24

- **Parents:** feature `9f67a5963` and main `5282e441a`.
- **Original command:** `mise run test:logged -- --name merge-tests -- mise run test`; workspace/root/bridge/protocol reservations 4/1/2/1, one ACP worker, alongside component and isolated-browser validation and other worktrees.
- **Failure:** the filesystem/terminal fixture hook timed out after 60004 ms. ACP reported 668 passed, three skipped and one failed across 672 tests in 45 files (266.36 s); the other four bridge packages passed.
- **Unchanged owner:** `mise run test:logged -- --name merge-acp-owner -- bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts ./src/acp-generalization.test.ts --parallel=1 --only-failures` passed (3 tests; 1.0 s logged).
- **Evidence:** `orkestrator-test-run.jFRynx/bridges.log.gz` under the host temporary directory after aggregate completion.
- **Assessment:** confirmed recurrence of the existing intermittent lifecycle timeout. No ACP source, assertion, timeout or skip changed.

## Design-agent links refresh through d6ed0717d — 2026-10-24

The combined merge repeated a failure in this owner during `mise run test:logged -- --name merge-tests -- mise run test` (workspace/root/bridge/protocol reservations 4/1/2/1, other worktrees active). The complete unchanged owner passed with one worker in 2.5 s: `mise run test:logged -- --name design-links-owner-acp-generalization -- bun test --cwd bridges/acp-bridge --preload ../../tests/setup-node.ts ./src/acp-generalization.test.ts --parallel=1 --only-failures`. See [0772](../aggregate-validation-runs/0772-design-agent-links-main-refresh-validation.md) for the exact failing cases, durations, counts, parents and artifacts. No assertion, deadline or skip changed; shared-host contention remains a hypothesis.

## Investigation (2026-11-15) — left open

- **What changed since:** `dc90609bf` (in `HEAD`) moved this file to one
  `sharedBridge` started in `beforeAll` and stopped in `afterAll`; its
  `afterEach` now closes the test's sessions over HTTP instead of stopping a
  per-test bridge. The hook that timed out in every observation, the
  per-test bridge stop (`stopChild`: SIGTERM, then wait for exit, with no
  escalation), no longer runs for this file's tests. On 2026-11-15 the harness
  budget became 180 s per test and hook, with 60 s state waits
  (`bridges/acp-bridge/src/acp-test-harness.ts`, see 0015).
- **Not reproduced:** with the old budgets under 6 burners
  (`repro-acp-before-p1`, see 0015) every test in this file passed, and it
  passed again with the new budgets (`repro-acp-after-p1b`).
- **Why still open:** every recorded failure is a hook that did not finish in
  60 s, while the whole file runs in about a second alone. CPU starvation
  alone is a weak explanation for a minute-long bridge stop after the
  terminal-request test, so a real shutdown stall (the bridge waiting on the
  fake agent's terminal process tree after SIGTERM) is not ruled out, and the
  current `afterAll` stop has the same shape. If this recurs, record how long
  the bridge took to exit after SIGTERM and which of its children were still
  alive, before changing the budget.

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

## Sweep (2026-12-08): not reproduced; still open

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
- **No change made.** The hook that timed out in every observation, the
  per-test bridge stop, has not run for this file since `dc90609bf`
  (2026-11-14). The file now starts one shared bridge in `beforeAll` and
  stops it in `afterAll`. Every recorded failure (the last on 2026-10-24)
  predates that change. A fix written now would target a hook that no longer
  exists.
- **Needed to close:** a recurrence on a base containing `dc90609bf`, with
  how long the shared bridge took to exit after SIGTERM and which of its
  children were still alive. Or, if none arrives, a later sweep can close the
  case on the age of its last observation together with that change.


## Resolution (2026-12-16)

- **Root cause:** The old file left a bridge per test in the harness's
  tracked children. Each `afterEach` waited for that process to exit after
  SIGTERM. The historical hook timeout does not identify what delayed exit.
- **Fix:** Already in base `fc552f5ce`. Verified the diff of `dc90609bf`
  and the current `sharedBridge` lifecycle. It removes the shared child from
  per-test cleanup, closes sessions between cases and stops the bridge once
  in `afterAll`. This closes the removed per-test stop path only. A future
  stall in session close or file teardown needs its own phase evidence.
- **Reproduced:** no on this base. The last recorded failures (2026-10-24)
  all precede that change. The recorded 60,004 ms failure passed 3/3 alone.
- **Stress:** macOS arm64, Bun 1.4.4, host reachability off. The current
  six-test owner passed 30/30 fresh processes (180/180 tests), then 20/20
  under six unpinned burners (120/120). Each process exercised file teardown.

```sh
mise run test:logged -- --name acp-stress --show-output -- bash -ec 'for i in {1..30}; do bun test --cwd bridges/acp-bridge ./src/acp-generalization.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures; done'
mise run test:logged -- --name acp-loaded --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -ec 'for i in {1..20}; do bun test --cwd bridges/acp-bridge ./src/acp-generalization.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures; done'
```
