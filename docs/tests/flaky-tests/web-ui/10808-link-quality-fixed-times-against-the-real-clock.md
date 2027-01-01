# A window's first files are judged too old in a long test run

- **ID:** 10808
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `the window's link > is judged from the page's own first files before anything is preloaded`
- **File:** `apps/web/src/lib/link-quality.test.ts:183`

## Observation

- **Command:** `mise run test` in the Test step of
  `flaky-app-tests-10c342c8be06-r1` at `2deb85528`, merge base `fdc1f5c3e`, on a
  shared 16-core Linux host. The branch does not change the test or
  `link-quality.ts`.
- **Failure:** `slowLinkReason()` was `null` instead of a throughput of 400,000
  bits per second.
- **Alone:** passed in 200 ms, in the runner's own rerun of the file.

## Cause

In the test. It describes a download that ended 9,100 ms after the page started,
while `startLinkQuality` compares it with the real `performance.now()`, which
under Bun counts from the start of the test process. A download is dropped once
it is more than five minutes old (`TRANSFER_MAX_AGE_MS`), so the test fails in
any process that has run for longer than 309.1 s.

- In the failing run the file started 455 s after the web suite's first file. In
  an earlier run of the same commit it started 293 s after it, and passed.
- `LinkEstimator` given that download answers 400,000 at 309,100 ms and `null` at
  309,101 ms.

The app is right: a page's own first files are never that old when it starts
measuring.

## Resolution (2026-12-30)

- **Root cause:** the test's fixed times were compared with the age of the test
  process (above).
- **Fix:** the test holds `performance.now()` at 9,200 ms, just after its
  download, as the "new estimates of the same network" case in the same file
  already did. `link-quality.ts` is unchanged.
- **Reproduced:** no, not as a test run. `LinkEstimator` alone gave the failing
  answer at 309,101 ms and the right one at 309,100 ms.
- **Stress:** none run. The test no longer reads the real clock.
