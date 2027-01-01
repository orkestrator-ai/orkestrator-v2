# One test fills `/tmp` and the tests beside it fail

- **ID:** 10818
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `copying > a sparse file past 4 GiB arrives whole`
  (`apps/backend/src/core/file-transfers/engine.test.ts`). It took down
  `apps/backend/src/core/storage/native-agent-sessions.test.ts` and
  `apps/backend/src/core/build-pipeline/delivery.test.ts`.

## Observation

- **Command:** `mise run test` in the Test step of
  `flaky-app-tests-10c342c8be06-r1` at `a93b8bee9`, merge base `fdc1f5c3e`, on
  a 16-core x64 Linux machine, while the Electron suite ran.
- **Failure:** `SQLiteError: disk I/O error` in both files, then `EDQUOT: unknown
  error, write` in the runner, which stopped the workspace group with exit 130.
  The suite was reported as unfinished, so the files it covers had no result.
- **Alone:** both files passed in the runner's own rerun (2.6 s and 1.7 s).
- **Earlier the same day** the large-file test itself failed at `2deb85528`, in
  the suite and alone, with "The destination's disk is full".

## Cause

The test's source file is sparse, but the engine writes every byte of the copy:
4.3 GB. It wrote them to the temporary directory. On this host `/tmp` is a tmpfs
with a limit per user (`usrquota`) of 24.9 GiB, 23.0 GiB of it in use by other
work. The test checks the free space first, but `statfs` answers for the whole
file system (8.1 GiB free), not for the user's limit (1.9 GiB left).

The killed process left its directory behind, which dates the events:

| Time | Event |
| --- | --- |
| 23:19:26.79 | `from/huge` finished; the copy starts |
| 23:19:29.34 | the copy failed and was removed |
| 23:19:29.38 | the first empty `orkestrator.sqlite` of `native-agent-sessions.test.ts` |

## Resolution (2026-12-30)

- **Root cause:** gigabytes written to a small file system that every other test
  process shares.
- **Fix:** on Linux the test makes its folders in `/var/tmp`, which is on disk
  (`createLargeTempDir` in `tests/large-temp-dir.ts`). The name carries the
  process's PID, so a later run removes what a killed one leaves. The assertions
  are unchanged.
- **Follow-up (2026-12-31):** the test used to return early, and so pass, when its
  file system had too little room. The helper now takes the space needed, passes
  over a directory without it or held in memory, and fails when none is left;
  `ORKESTRATOR_TEST_LARGE_TMPDIR` names another directory.
- **Reproduced:** no, not on purpose: filling the limit would break the other
  work on the host. The two failed runs above are the evidence.
- **Stress:** none run.
