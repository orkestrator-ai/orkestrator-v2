# Public exec start is refused in aggregate validation

- **ID:** 0624
- **Status:** resolved
- **Date observed:** 2026-10-21
- **Test:** `environment.exec > reports the process's own exit status and keeps streams separate`
- **Owner:** `apps/backend/src/core/public-api/public-api-exec.test.ts:147`
- **Merge:** `origin/main` at `3cfc33fe` into `bf04abc7` on `qualify-preview-electron-remaining-cases-0a835a98d18e`.
- **Original command:** `mise run test`. Workspace/root/bridges/protocol groups reserved 4/1/2/1 workers; backend used two isolated Bun workers. Docker fixture and browser account checks also ran on the host.
- **Failure:** `started.ok` was false instead of true at line 147 (96.31 ms), before checking the command's output and exit code. The reason for the refusal is not established by this assertion.
- **Aggregate result:** exit 1 after 469.0 seconds. Backend reported 9,764 passed, 67 skipped, two failed and one between-test error across 9,833 tests in 551 files. The other failure was submodule recovery, recorded in [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md). Every other workspace package and the root, bridge and protocol groups passed.
- **Owning-file rerun:** `mise run test:logged -- --name preview-merge2-exec-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/public-api/public-api-exec.test.ts --parallel=1 --only-failures`.
- **Isolated result:** the entire unchanged owning file passed, exit 0 in 31.6 seconds. No assertion, timeout, skip or implementation changed.
- **Evidence:** `orkestrator-test-run.aIlmtw/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` below the host temporary directory. Passing rerun retains its logged-runner summary only.
- **Assessment:** an intermittent aggregate failure is established; its cause remains unknown. Do not treat the owning-file pass as a passing aggregate.

## Investigation (2026-11-15), still open

- **The owner has moved:** the case was recorded against `public-api-exec.test.ts:147`; that test now lives in `apps/backend/src/core/public-api/public-api-exec-processes.test.ts` (the 2026-11-14 split into a concurrent real-process file and a serial spy file).
- **Cause not established:** `environment.exec` refuses a start (`ok: false`) only for validation errors, a `busy` refusal at the per-environment concurrency limit (each test owns its own storage, so no other test counts against it), or a `neverStarted` control failure when the exec-control subprocess failed to claim the operation. The failure was at 96 ms, far from the control's 30 s deadline. A timing cause cannot be identified from the recorded `started.ok` assertion, which did not print the response.
- **What changed:** the assertion now reads `expect(started).toMatchObject({ ok: true })`, so a recurrence prints the refusal (code and message) instead of `false`. Nothing was loosened.
- **Not reproduced:** the file passes here; no contention run completed (host load average 100 to 180). Left open until a recurrence names the refusal.

## Recurrence (2026-11-18): the refusal is the finished command's own failure

- **Run:** CI run 44362605679, job `Tests (backend)` (`mise run test:full`,
  backend group with 2 worker slots) on branch
  `rounded-pill-tabs-81e215c601f8-r1` at `a1f7f7131` (PR #2433), base
  `69f6108c1`. `mise run flaky:recurrence -- 0624 --base 69f6108c1` answered
  "open. Record the failure as a recurrence".
- **Failure:** line 60, `expect(started).toMatchObject({ ok: true })`, after
  1010.88 ms. The backend group ended 22590 pass, 362 skip, 7 fail; the other
  six were the deterministic `main` breakages fixed on
  `fix-ci-failures-880982c166b6`. The runner's rerun of the owning file alone
  passed (3.3 s).
- **The printed response:** `ok: false`, `error.code: "exec-failed"`,
  `error.message: "The command exited with 3"`, and a receipt in `stage:
  "completed"`, `state: "failed"` whose `execution` says `exitCode: 3`,
  `evidence: "process-exit"`, started 17:50:08.150 and finished 17:50:08.158.
  The receipt was created at 08.056 and completed at 08.424.
- **What this establishes:** the command started and exited with status 3
  about 8 ms later. After spawning the worker, the start control reads and
  returns one state snapshot. The action uses that snapshot to choose its
  reply. A `starting` or `running` snapshot yields an accepted start
  (`ok: true`), even if the process exits before the reply arrives. In this
  run, the control already read `exited` with status 3, so the action returned
  the completed failure (`ok: false`, `exec-failed`). The 2026-10-21
  observation is consistent with this sequence.
- **Next step:** decide whether the start response should always acknowledge
  admission and leave the outcome to the receipt, or should report a terminal
  outcome when the start control observes one. Under the latter contract, the
  test can exercise the accepted response by holding the command on a file
  that the test creates after `exec` returns. See
  [the public CLI contract](../../../architecture/public-cli.md).

## Recurrence (2026-11-25): same `exec-failed` start response

- **Run:** CI run 45665386522, job `Tests (backend)` (`mise run test:full`,
  backend group with 2 worker slots), a push to `main` at `bbe74589c`
  (#2562), so the base is `bbe74589c`. `mise run flaky:recurrence -- 0624
  --base bbe74589c --registry-ref origin/main` answered "open. Record the
  failure as a recurrence".
- **Failure:** line 60, `expect(started).toMatchObject({ ok: true })`, after
  1124.77 ms. The response was again `ok: false`, `error.code:
  "exec-failed"`, "The command exited with 3", with a completed receipt whose
  `execution` says `exitCode: 3`, `evidence: "process-exit"` (started
  17:32:38.285, finished 17:32:38.293). The other two backend failures in the
  run were the deterministic `delete-tickets.test.ts` and
  `writer-guards.test.ts` breakages fixed on
  `repair-failing-tests-f6ca1b640dea-r1`.
- **Owning-file rerun:** the runner's rerun alone passed (3.5 s). Locally on
  2026-11-26 (Linux host B, x64, 16 cores, Linux) `bun test
  src/core/public-api/public-api-exec-processes.test.ts` from `apps/backend`
  passed: 18 pass, 0 fail.
- **Assessment:** consistent with the 2026-11-18 explanation: the start
  control read the already-exited state. The contract decision recorded above
  is still the next step.


## Recurrence (2026-12-04): same `exec-failed` start response

- **Run:** CI run 47247130583, job `Tests (backend)`, pull request branch
  `agent-todo-judgment-7e998c9ff433-r1` at `3e6bde12f`, merge base
  `d7ffd11cd`. `mise run flaky:recurrence -- 0624 --base d7ffd11cd --registry-ref origin/main`
  answered "open. Record the failure as a recurrence".
- **Failure:** `public-api-exec-processes.test.ts:60`,
  `expect(started).toMatchObject({ ok: true })`, with the same response as
  2026-11-18 and 2026-11-25: `exec-failed`, "The command exited with 3".
  Backend group: 24,339 pass, 4 fail, 387 skip across 1,704 files.

## Recurrence (2026-11-20, recorded 2026-12-08): same line on `main`

- **Run:** CI run 44643605046, job `Tests (backend)`, push to `main` at
  `0b778d995` (the run's base is its own commit). Found in the 2026-12-08
  scan of failed CI logs; it was not recorded at the time.
  `mise run flaky:recurrence -- 0624 --base 0b778d995 --registry-ref origin/main`
  answered "open. Record the failure as a recurrence".
- **Failure:** `environment.exec > reports the process's own exit status and
  keeps streams separate` failed at `public-api-exec-processes.test.ts:60`
  (`expect(started).toMatchObject(...)`) after 861.95 ms. Backend group:
  23,387 pass, 2 fail, 381 skip.

## Resolution (2026-12-08)

- **Root cause:** a test assumption, not a product race. After it spawns the
  worker, the start control (`exec-worker.ts`, `action: "start"`) returns the
  one state it reads, and `actions-exec.ts` deliberately answers a terminal
  state with the completed outcome (`exec-failed` for a non-zero exit) instead
  of an accepted start. The test's command (`echo out; echo err >&2; exit 3`)
  needs a few milliseconds, so on a loaded host it had already exited when the
  control read its state, and the start answered `ok: false` as designed. The
  contract question left open on 2026-11-18 is answered by that existing code:
  the start reports a terminal outcome when the control observes one.
- **Fix:** `apps/backend/src/core/public-api/public-api-exec-processes.test.ts`.
  The command now waits for a file (`$RELEASE`) that the test creates only
  after `exec` has answered, so the start always sees a running command and
  the test still asserts the accepted start, the failed receipt, exit code 3
  and both streams. No assertion was removed and no product code changed.

## Verification (2026-12-08)

- **Reproduced:** yes. A temporary 300 ms block before the start control's
  `readState()` (an `Atomics.wait` in `exec-worker.ts`, removed again) made
  the unchanged test fail at once with the recorded response (`exec-failed`,
  "The command exited with 3"). With the same injection the fixed test
  passed.
- **Stress:** `mise run test:logged -- --name exec-0624-stress -- bun scripts/test-under-contention.ts --core 11 --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/public-api/public-api-exec-processes.test.ts --rerun-each=10`
  passed (exit 0, 99.3 s) on Linux host C (x64, 12 cores), base
  `922113751`.
