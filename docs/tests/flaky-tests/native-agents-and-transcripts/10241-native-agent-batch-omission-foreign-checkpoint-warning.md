# Batch-omission activity test: one extra warning in CI

- **ID:** 10241
- **Status:** resolved
- **Date observed:** 2026-12-10
- **Base:** `ed581d82c` (PR #2746, branch `fix-source-guard-f10af7624cb8-r1`;
  CI run 48586786169, job `Tests (backend)`).
- **Test:** `NativeAgentService > treats a batch that omits a requested
  session as a failed read, not a missing session`
  (`apps/backend/src/core/native-agent/service-base.test.ts:1371`).
- **Failure:** `expect(warnings).toHaveLength(1)` received length 2, after
  358.25 ms. The log did not show the warnings' text.
- **Original command:** the CI `Tests (backend)` shard (`test:workspace`,
  `bun-test-tier.ts` with `--parallel`). The backend workspace group reported
  20,507 pass, 164 skip, 1 fail across 1,466 files.
- **Isolated rerun:** the runner's lone rerun of the file passed (4.0 s).

## Investigation and fixture cleanup (2026-12-11)

- **Observed fixture leak:** `captureWarnings` replaces the global
  `console.warn` for the duration of one sweep, so it records any warning the
  process prints in that window. Earlier cleanups in the file deleted each
  test's data directory without closing its `StorageService`. The open
  storage kept its background WAL checkpoint
  worker running against the deleted files; on a loaded host that worker's
  next checkpoint failed (`SQLITE_IOERR_FSTAT`, or `SQLITE_CANTOPEN` when it
  had not opened yet) and the backend warned
  `[storage] checkpoint.background-failed database=main` during a later
  test. The diagnostic runs observed these warnings in other tests' capture
  windows.
- **Fix:** `removeStorage(storage, dataDir)` in the test file closes the
  storage before deleting its directory, and every cleanup in the file uses
  it. Closing stops the checkpoint worker first
  (`BackgroundCheckpointer.stop()` ignores the worker's later messages), so
  that worker cannot warn after the files are gone. `captureWarnings` still
  captures every `console.warn`. The test now also asserts that its one
  warning is `activity.reconcile-failed`. No product code changed for this
  case.
- **Reproduced:** no. The original warning-count assertion did not fail in the
  local stress runs. A temporary copy of the unchanged file that printed
  every captured warning ran 30 times on
  `b74c3b7e3`, ten at a time pinned to two cores
  (`taskset -c 0,1 bun test --preload ../../tests/setup-node.ts <copy>` from
  `apps/backend`) beside 40 `yes` processes, load 77–99. All 30 runs passed,
  but the runs printed `checkpoint.background-failed` 1,656 times and 16 of
  them fell inside a `captureWarnings` window, each time in a test that does
  not count warnings. The assertion did not fail in 60 more runs of the
  unchanged file under the same load or in 40 runs filtered to the
  batch-omission test and the one before it.
- **Environment and CI attribution:** the direct Bun stress runs did not
  record the effective `NODE_ENV`. At `ed581d82c`, `scripts/test-all.ts`
  removes inherited `NODE_ENV` so Bun can default to `test`, and
  `storage/checkpointer.ts` disables default checkpoint workers when
  `NODE_ENV=test`. No override was established for the failing backend shard.
  The CI log lacks the captured warning text, so the source of the extra
  warning in run 48586786169 remains unknown.
- **Stress:** the same printing copy of the fixed file, 30 runs under the
  same load: 30 passed, 0 `checkpoint.background-failed` lines anywhere, and
  only `[native-agent] activity.reconcile-failed` inside capture windows. The
  fixed file itself, 40 runs (`/tmp` loop: 4 rounds of 10 concurrent
  `taskset -c 0,1` runs, load 134–168): 40 passed, 0 checkpoint warnings.
- **Not covered:** other test files that delete an open storage's directory
  can still leave a checkpoint worker behind in the same test process. Their
  warnings could reach this file's capture only if Bun ran them in the same
  worker process just before it; none was observed.
- **Evidence to collect on recurrence:** record the effective `NODE_ENV`
  and both captured warnings from the original backend shard configuration
  under load.

## Resolution (2026-12-16)

- **Root cause:** The assertion counted process-wide console warnings during an awaited sweep. A storage warning in that interval produced the observed count of two. The CI log lacks the warning text, so its particular second emitter remains unknown.
- **Fix:** In `service-base.test.ts`, capture structured records for this sweep, check the entire native-agent warning sequence and the environment, and restore the logger in `finally`. Duplicate or unexpected native-agent warnings still fail.
- **Reproduced:** yes — on `fc552f5ce` inserted `createLogger("storage").warn("checkpoint.background-failed", { database: "main", reason: "worker-unavailable" })` immediately before reconciliation inside capture. With `mise run test:logged -- --name omission -- bun --cwd=apps/backend test ./src/core/native-agent/service-base.test.ts --parallel=1 --rerun-each=5 -t 'batch that omits'` the original failed 5/5 (length 2, `/tmp/orkestrator-test-run.BEDswK`), the fix passed 5/5 with the same injection. Removed the injection.
- **Stress:** `mise run test:logged -- --name omission-owner -- bun scripts/test-under-contention.ts --core 10 --burners 2 -- bun --cwd=apps/backend test ./src/core/native-agent/service-base.test.ts --parallel=1 --rerun-each=5` passed 365/365 (five whole-file runs, 90.0 s).
