# Documentation register tests timed out on a busy host

- **ID:** 11007
- **Status:** open
- **Date observed:** 2026-12-31
- **Base commit:** `f6c3deff8`
- **Tests:** `todo folders > the manual-test checklist names a source for every item and
  its links resolve` and `number claims > every docs/tests/flaky-tests file numbered 9800
  or above owns its claim`
- **Files:** `tests/unit/todo-index.test.ts`, `tests/unit/number-claims.test.ts`
- **Command:** `mise run guards` in a pipeline's Test step. Its `doc-registers` check
  runs three files with three parallel workers beside the other guards.
- **Failure:** `this test timed out after 60000ms`, after 62,175 ms and 71,581 ms. No
  assertion failed. 110 of 112 tests passed in 106 s.

## Evidence

- **Alone:** `mise run test:logged -- --name doc-registers-alone -- bun test
  ./tests/unit/todo-index.test.ts ./tests/unit/number-claims.test.ts --parallel=1` passed
  on the same commit within a minute of the failed run, in 1.2 s for both files.
- **The branch:** it changed neither test, nor the guard script, nor any file under
  `docs/todo/`, `docs/tests/` or `docs/number-claims/`, which are what both tests read.
- **The host:** the 15-minute load average was 85 on 18 cores just after the run. The
  step had started the format check, lint, type check and guards within a second of
  each other.
- **The other guards were slow too:** `source-guards` took 114.1 s and
  `inheritance-chains` 42.8 s. An earlier Test step on the same branch passed all guards
  in 24.6 s, with 13.2 s and 3.4 s for those two.

## Hypothesis

Both tests only list folders and read small files, synchronously and one after another,
so there is nothing for them to race with. The process most likely waited for the
processor or the disk. Which of the two was not measured.
[10781](../aggregate-validation-runs/10781-stalled-disk-sqlite-commit-timeouts.md) records timeouts from a stalled disk
on a shared host.

The 60 s limit is about 50 times what both files need, so a higher one is not the fix. If
this comes back, record the disk and processor waiting time during the run first.
