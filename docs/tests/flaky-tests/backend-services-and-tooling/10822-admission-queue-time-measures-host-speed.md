# The admission queue-time test measures how fast the host is

- **ID:** 10822
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `fb076263b`; the run was for pull request #3129 at
  `c16b2cd9f`, which changes only the file tree
- **Test:** `admission queue time excludes runner setup and idle gaps`
- **File:** `tests/unit/host-test-scheduler.test.ts`
- **Original command:** GitHub Actions job `Tests (root-bridges)`, run
  52864889357, job 163655458010, in the group
  `root node-only tests (contention-sensitive)`
- **Failure:** expected a queue time below 200 ms, received 233 ms. The case
  took 951 ms.
- **Isolated rerun:** the runner's own rerun of the file alone passed (5.8 s).

## Resolution (2026-12-31)

- **Root cause:** the test slept 350 ms before the first group and 350 ms
  between two groups, then expected the published `queuedMs` to stay below
  200 ms on the real clock. `queuedMs` rightly includes the time each group
  waits to be admitted: writing its ticket, publishing its state and polling.
  On a slow host two admissions alone take more than 200 ms, so the limit
  measured the host. The scheduler counted correctly and is unchanged.
- **Evidence:**
  - The two sleeps take 700 of the recorded 951 ms. Counting either one in
    full would give at least 350 ms, not 233 ms.
  - A probe read `queuedMs` around each step while another process held the
    queue's write lock for 130 ms per admission. It was 0 ms after the setup
    sleep, 141 ms after the first admission, still 141 ms after the idle sleep
    and 278 ms after the second admission. Without the lock the total was 2 ms.
- **Fix:** the test passes its own `clock` to `createTestAdmission` and moves it
  by a different amount for setup, waiting, running, the idle gap and teardown.
  It then expects the exact `queuedMs` and `executionMs`. The sleeps and the
  200 ms limit are gone, so real admission time cannot reach the totals.
- **Still catches the bug:** four temporary faults in `scripts/test-admission.ts`
  each made it fail: counting all time without a group, only the setup, only the
  time after the first group, and joining the queue without settling the clock
  first.
- **Reproduced:** yes, with a temporary blocking wait at the start of the
  scheduler's `enqueue`. At 125 ms per admission the old test failed with 261 ms
  in a case of 1,004 ms, and at 1,000 ms with 2,012 ms. The new test passed at
  both. What slowed the GitHub runner (processor or disk) is not known.
- **Stress:** not run. The result no longer depends on elapsed time, and 60 busy
  processes on an 18-core macOS host did not slow admission down (2 ms).
