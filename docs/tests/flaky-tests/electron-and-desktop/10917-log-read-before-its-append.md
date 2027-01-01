# The launcher test reads `electron.log` before it is written

- **ID:** 10917
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `Electron readiness > wires Electron spawn settings and keeps readiness during status persistence`
- **File:** `apps/desktop/scripts/dev/lifecycle.test.ts`

## Observation

- **Command:** six test files of the profile runner with `--parallel=4`, on a
  shared Linux host (x86_64, 16 cores), base `fdc1f5c3e`: 186 passed, 1 failed.
- **Failure:** `ENOENT` for the profile's `electron.log`, in the case `agent-test on
  linux, mode=window`.
- **Alone:** the file passed 3 of 3.

## Resolution (2026-12-30)

- **Root cause:** in the test. `attachLog` appends what Electron prints without
  waiting for the write, so that the launcher never blocks on its log. The test
  read the file as soon as the launcher was ready, which can be before the append.
- **Fix:** the test reads until the line is there, for at most two seconds. What it
  asserts is the same.
- **Reproduced:** yes. With each append delayed by 50 ms the old cases fail and the
  new ones pass.
- **Stress:** the whole file 20 times in a row, 20 of 20 passed (load average 21.18 at the end).
