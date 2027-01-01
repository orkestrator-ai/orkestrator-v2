# Worktree deletion descendant readiness

- **ID:** 9899
- **Status:** resolved
- **Date observed:** 2026-11-07
- **Test:** `delete_environment host cleanup > a hung worktree removal is stopped at its deadline, says why, and a retry finishes it`
- **Owner:** `apps/backend/src/core/commands/environment-cleanup.test.ts`
- **Base commit:** `148e9ad0aac93b0f363af93e33543b73be36ee40`
- **Original command:** `mise run test` (review preparation, reviewed head `3e2304f810a1494c75e50ef79f4c29bd1efd2cb3`).
- **Worker configuration:** aggregate backend workspace runner with parallel isolated workers; the captured package does not record an explicit worker override.
- **Failure:** line 662 expected `settled=false` after releasing the leader and waiting 30 ms; received true, 382.18 ms.
- **Suite counts:** captured backend 16,830 passed, 150 skipped, 1 failed. Inspected web/backend/root totals: 34,255 passed, 171 skipped, 5 failed; the other failures were repository guards and ownership, plus two between-test missing-plan-directory errors.
- **Original evidence:** `.orkestrator/review-artifacts/review-validation-dac2fcb8-1468-4984-be1b-a5aa978203a7/validation-04.stdout.txt`.
- **Isolated rerun:** `mise run test:logged -- --name cleanup-recorded-failure -- bun --cwd=apps/backend test ./src/core/commands/environment-cleanup.test.ts --parallel=1 --only-failures` passed the unchanged complete owner, exit 0, 14.0 s.

## Resolution (2026-11-07)

- **Root cause:** the real 300 ms stage deadline could kill the fixture shell before it forked its sleep descendant. Releasing the held leader then legitimately completed cleanup; the test assumed a descendant existed without awaiting readiness.
- **Fix:** capture the real stage deadline and fire it only after the fixture publishes its PID file (written after forking). Await an observed process-group liveness check after releasing the leader instead of sleeping before a negative assertion. Preserve the blocked retry, group release, stopped-child, durable ledger and successful retry assertions. The narrow spawn spy also accepts Bun's object-form spawn used by node:child_process.
- **Reproduced:** yes — temporarily prepend a shell-builtin loop of 200,000 iterations before the descendant fork. The original test failed at the exact recorded `settled=false` assertion; the repaired test passed with the same delay. The temporary loop was removed. Command: `mise run test:logged -- --name cleanup-startup-before-after -- bun --cwd=apps/backend test ./src/core/commands/environment-cleanup.test.ts --parallel=1 --only-failures --test-name-pattern 'a hung worktree removal is stopped at its deadline'`. Original failure evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.Ui31Wy/cleanup-startup-before-after.log.gz`; fixed run passed in 3.3 s.
- **Stress:** `mise run test:logged -- --name cleanup-startup-race-stress -- bun --cwd=apps/backend test ./src/core/commands/environment-cleanup.test.ts --parallel=1 --only-failures --test-name-pattern 'a hung worktree removal is stopped at its deadline' --rerun-each=10`. Passed 10 of 10 with the final event-based assertion (exit 0, 7.2 s logged).


## Observation 2026-11-26

- **Base:** `f80c75e10c5a95296b75ff035ab0120e4e9dbaed`. The recurrence check against `origin/main` confirmed the base includes the original fix (`8a8125d5d1`).
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test`, with six workspace worker slots during the contract support-floor review repair. The backend group reported 20,405 passed, 153 skipped and three failed.
- **Failure:** after the controlled deadline and exit gates were released, line 715 expected the leader PID from the fixture's PID file to be gone. The signal-zero probe returned true instead. The test took 145.81 ms. This differs from the early-settlement assertion fixed in the original case. The aggregate output does not establish which process the PID still identified.
- **Owning-file rerun:** `mise run test:logged -- --name findings-worktree-cleanup-owner -- bun --cwd=apps/backend test --preload ../../tests/setup-node.ts src/core/commands/environment-cleanup.test.ts --parallel=1 --only-failures` passed unchanged, exit 0, 6.6 s.

## Resolution (2026-12-08)

- **Base:** `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`; Linux host A, Linux x86_64, 16 cores, rootless Docker 29.9.2, git 2.56.0, Bun 1.4.5.
- **Root cause (test):** the fixture's `echo $$ > pid-file` creates the file
  before it writes the PID. The test waited only for the file to exist, then
  fired the deadline. When the deadline's SIGKILL reached the fixture shell
  between those two steps, the file stayed empty. `Number("")` is `0`, and
  `process.kill(0, 0)` signals the test's own process group, so it succeeds:
  the line 715 probe `expect(() => process.kill(pid, 0)).toThrow()` failed
  with "Received value: true". The leader itself had already been reaped; no
  process was left behind. The Docker-stage deadline tests in the same file
  read their PID file the same way.
- **Fix:** `publishedPid()` in `environment-cleanup.test.ts` returns a PID only
  once the file holds a complete positive integer. Both the worktree-removal
  test and the Docker-stage deadline tests wait for it before firing the
  deadline, and the worktree test also checks it is the spawned leader's PID.
  No assertion, deadline or skip was loosened.
- **Reproduced:** yes. With the fixture changed temporarily to
  `exec 3>pid-file; sleep 0.3; echo $$ >&3`, which widens the gap between creating the
  file and writing it, the unchanged test failed at line 715 with
  "Received function did not throw / Received value: true" in 92 ms, the
  recorded signature
  (`mise run test:logged -- --name ec-9899-repro-before -- bun --cwd=apps/backend test --preload ../../tests/setup-node.ts src/core/commands/environment-cleanup.test.ts -t 'a hung worktree removal'`).
  With the fix and the same temporary delay, the same command passed
  (`--name ec-9899-repro-after`, exit 0). The temporary delay was removed.
- **Stress:** `mise run test:logged -- --name ec-9899-stress -- bun scripts/test-under-contention.ts --burners 6 -- bun --cwd=apps/backend test --preload ../../tests/setup-node.ts src/core/commands/environment-cleanup.test.ts -t 'a hung worktree removal|container stage deadline' --isolate --rerun-each=20`
  passed (seven tests × 20, exit 0, 206.3 s). The whole owner then passed
  alone: 39 pass, 0 fail.
