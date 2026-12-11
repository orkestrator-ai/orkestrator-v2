# Backend shutdown annotation close cap: other 5 s timers were counted as the cap

- **ID:** 10247
- **Status:** resolved
- **Date observed:** 2026-12-10
- **Base:** `0f8939676` (PR #2748, branch
  `environment-name-selection-ad231b36bdda-r1`; CI run 48652249326, job
  `Tests (backend)`).
- **Test:** `shutdown clears the web annotation close cap once close settles`
  (`apps/backend/src/core/index-backend-diagnostics.test.ts:256`).
- **Failure:** `expect(capTimers.filter((timer) => !cleared.has(timer))).toEqual([])`
  received six uncleared timers (`Timeout (#13656)` to `Timeout (#13666)`,
  every second id), after 122.07 ms.
- **Original command:** the CI `Tests (backend)` shard (`test:workspace`,
  `bun-test-tier.ts` with `--parallel`), 20,672 tests across 1,466 files.
- **Isolated rerun:** the runner's lone rerun of the file passed.

## Resolution (2026-12-11)

- **Root cause:** a test capture broader than its purpose. The test counted
  every `setTimeout` of exactly 5,000 ms made during `backend.shutdown()` as
  the web annotation close cap. Other work uses the same delay. After
  `init()`, the capability inventory checks which agent CLIs are installed:
  `commandExists` runs `which` for each of six platforms (Cursor has no CLI)
  through `runCommand` with a 5 s timeout. On a loaded host those probes
  started inside the test's window and were still running at the assertion,
  so their six timers were not cleared yet. They are cleared when each
  `which` exits, so they are not a leak; the cap itself was cleared in every
  run.
- **Fix:** `OrkestratorBackend` takes a `webAnnotationsCloseTimeoutMs` test
  seam (default unchanged, `WEB_ANNOTATIONS_CLOSE_TIMEOUT_MS`, 5 s). The test
  passes 987,653 ms, a delay no other timer uses, as
  `shutdown-steps.test.ts` already does for the same check. The assertion is
  now stricter: exactly one cap timer is created (was "more than zero") and
  it is cleared.
- **Reproduced:** yes. A temporary copy of the unchanged file that recorded
  each 5 s timer's stack showed the six `commandExists` timers
  (`shell.ts:100` → `command-capture.ts:606`) in 8 of 24 runs pinned to two
  cores at load 77, all cleared because the local `which` exited quickly.
  With a `which` on `PATH` that sleeps 3 s first (standing in for slow
  process start-up on a loaded runner), the unchanged file failed 15 of 32
  runs (4 rounds of 8 concurrent `taskset -c 0,1 bun test --preload
  ../../tests/setup-node.ts <copy>` from `apps/backend`, beside 40 `yes`
  processes, load 148–179), each with exactly six uncleared timers on
  alternating ids, as in CI.
- **Stress:** the fixed file under the same conditions (slow `which`, two
  cores, load 136–169): 32 of 32 passed; an earlier 24-run batch also passed
  24 of 24.
