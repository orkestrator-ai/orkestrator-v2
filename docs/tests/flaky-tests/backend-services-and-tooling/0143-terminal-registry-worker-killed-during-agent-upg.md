# Terminal registry worker killed during agent upgrade validation (`apps/backend/tests/commands-registry-terminal.test.ts`)

- **ID:** 0143
- **Status:** open
- **Date observed:** 2026-09-08, Bun 1.4.0, Linux x64, agent-upgrade worker
  based on `0c2a07e962ea1f609e9692dd7d54e5cc9b92da54`.
- **Original command:** `bun run test:logged -- --name full-upgrade-suite -- bun run test`.
  The four standard groups ran concurrently (root: four workers; bridges: two;
  workspace: one worker per package, two package tasks). `bun run check` also
  ran concurrently in this observation.
- **Failure:** `apps/backend/tests/commands-registry-terminal.test.ts (worker crashed: SIGKILL)`.
  No assertion or per-case duration was reported. The root group finished in
  123.36 s with 4,002 passed, two skipped and three failures across 189 files.
  The other two failures were independently reproduced deterministic issues:
  Pi's removed experimental import and two unbounded DOM absence assertions;
  both were corrected in this upgrade.
- **Evidence:** `/tmp/orkestrator-test-run.SU58b5/root-and-agent-support-tests.log.gz`.
- **Isolated rerun:** `bun run test:logged -- --name terminal-registry-isolated -- bun test apps/backend/tests/commands-registry-terminal.test.ts`
  passed in 17.2 s without source changes to this owner.
- **Hypothesis:** external process termination under concurrent validation
  load. SIGKILL alone does not identify the sender or establish an OOM; no
  specific cause or fix is claimed. This is distinct from the older resolved
  malformed-framing assertion timeout in the same file. The final aggregate
  retry ran without a concurrent repository typecheck and passed all four
  groups in 341.2 s. The root group passed 4,073 tests, skipped three and
  failed zero in 102.1 s; no terminal worker crash recurred. This passing
  observation does not establish the cause or close the worker-kill incident.

## Recurrence — 2026-09-19

- **Original command:** `mise run test:changed` with the standard four affected
  groups and four root workers.
- **Failure:** `Electron backend command registry > reports a target ref the
  container cannot resolve` exceeded its 5,000 ms test budget. Its expected
  target-ref diagnostic was replaced by the generic fake-Docker command
  failure after the fixture process was killed. The root group reported 2,371
  passed, two skipped, 13 failed and 10 unhandled errors across 82 files in
  188.2 s; several sibling fake-Docker tests failed in the same run.
- **Isolated rerun:** `mise run test:logged -- --name isolate-terminal-registry
  -- bun test ./apps/backend/tests/commands-registry-terminal.test.ts
  --parallel=1 --only-failures` passed all tests in 26.6 s without source
  changes to this owner.
- **Hypothesis:** this recurrence strengthens the existing concurrent-load
  hypothesis: the owner passes alone, while the aggregate run killed its
  fixture and then timed out at the outer test deadline. It does not identify
  which process terminated the fixture.

## Move-fix validation recurrence — 2026-10-12

- **Original command:** `mise run test:logged -- --name move-full-suite -- mise run test` with the testing guide GNU-tool PATH; standard 2/3/2/1 group slots. The isolated browser suite ran concurrently.
- **Failure:** `includes untracked container files only when working-tree changes are requested` timed out after 5002.43 ms; the worker did not crash in this recurrence.
- **Suite counts:** Root/support group: 4,997 passed, 24 skipped, 18 failed and 6 errors across 253 files; backend: 5,860 passed, 15 skipped, 2 failed. The compatibility writer regression and move fixture index contention were corrected separately.
- **Isolated rerun:** `mise run test:logged -- --name move-terminal-isolated -- bun test ./apps/backend/tests/commands-registry-terminal.test.ts --parallel=1 --only-failures` passed, exit 0, in 39.5 seconds.
- **Evidence:** `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.DTErJR/` (compressed group logs).
- **Hypothesis:** subprocess deadlines under concurrent host load remain plausible; the isolated pass does not establish a root cause. No timeout, assertion or skip was changed.


## Folder-delete review validation recurrence — 2026-11-05

- **Original command:** `mise run test:logged -- --name folder-delete-registry -- bun test --cwd apps/backend ./tests/commands-registry-terminal.test.ts --parallel=1 --only-failures`, concurrent with package typechecks and later the default aggregate/browser validation.
- **Failures:** `maps rename stats to the new path in local git status` (5,005.45 ms), `uses HEAD and omits worktree scanning for committed-only container status` (5,001.56 ms), and `rejects unsafe container target refs before invoking Docker` (5,172.84 ms) exceeded the five-second deadline. There were 78 passes, two skips, three failures and three unhandled errors in 151.04 s. Errors included a terminated fixture Git push and failure to write the fake-Docker manifest archive.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.doUKr3/folder-delete-registry.log.gz`.
- **Further isolated attempts under the same concurrent load:** the same command reported 55 passes, two skips, 28 failures and five errors in 187.83 s (`orkestrator-test-run.MRWGab`), then 56 passes, two skips, 27 failures and two errors in 107.92 s (`orkestrator-test-run.N4vaJr`). The first fixture timeout left Git configuration locks and cascaded into later template setup failures. These are failed observations, not isolated passes.
- **Final isolated rerun:** the exact original command passed, exit 0, in 8.583 s after the aggregate run stopped. Its retained passing summary is `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.4PVxhY/summary.json`. No timeout, assertion or skip was loosened. The new local invalidation test now uses a directory-only fixture because its nested-repository preflight rejects before Git is invoked; all pre-existing failing cases were unchanged.
- **Hypothesis:** shared-host filesystem stalls remain plausible. A contemporaneous sample of the web typecheck showed a worker blocked in `fstatat` while its other workers waited on semaphores (`output/agent-testing/folder-delete-fixes/web-typecheck-sample.txt`). That observation does not identify a filesystem fault or prove the registry failures had the same cause. The case remains open.

## Triage 2026-11-15

- **Disposition:** open.
- **Covered:** every recorded assertion-free failure since 2026-09-19 is a 5,00x ms timeout on the default budget, which `tests/default-test-timeout.ts` (preloaded by `tests/setup-node.ts`) now makes a 60 s hang watchdog; the owner sets no smaller file-level budget (one test has its own `30_000`).
- **Not covered:** the original worker SIGKILL and the killed fake-Docker / Git fixture processes. Nothing here identifies the sender, so the budget change cannot be claimed to fix them. Not reproduced on this host.
- **Next step:** on recurrence, record whether the failure is a timeout (then reopen against the budget) or a killed process (record the signal and the process that received it).

## Note (2026-12-08, flake sweep): still open

- **CI:** The failed-job logs of 509 failed CI runs from 2026-11-16 to 2026-12-07 (`gh run view --log-failed`) were searched for this case's test names and owning file; none failed it (the file appears in the logs only as a
  group header and in its own expected error log lines). The last recorded
  failure is 2026-11-05.
- **Tried:** nothing new. The timeout variants are covered by the 60 s hang
  watchdog default (`6302f96c6`, #2306). The worker SIGKILL is unattributed;
  every recorded occurrence was on a shared developer host.
- **Needed:** on the next SIGKILL, the kernel log for that minute
  (`journalctl -k`, readable without root on Linux host C when
  checked on 2026-12-08) and,
  for the sender, an audit record (auditd `kill` syscall rule). Without them
  the case cannot be resolved or marked environmental.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Three runs passed under contention (159 passed and two skipped per run).

Neither the terminal worker nor its fake Docker or Git processes died. The next failure needs the receiving PID, signal and corresponding kernel or audit event to distinguish resource pressure from an explicit kill.

```sh
mise run test:logged -- --name registry-load --show-output -- bun scripts/test-under-contention.ts --core 7 --burners 2 -- bash -ec 'for i in 1 2 3; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/commands-registry-terminal.test.ts ./tests/commands-registry-servers.test.ts ./src/core/build-pipeline/scheduling.test.ts ./src/core/storage/resource-events.test.ts --parallel=4 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 6 of 6 runs under contention together with
`commands-registry-servers.test.ts`. The job logs of 426 failed CI runs from
2026-12-08 to 2026-12-30 were searched, and this case does not appear.

**Still open because** the worker was ended by a signal from outside the test,
and no record says who sent it. To-do 8316 follows the sender of such signals.
