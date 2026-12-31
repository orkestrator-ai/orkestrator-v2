# The Playwright policy fixtures ran no test within a three-second deadline under load

- **ID:** 10963
- **Status:** open
- **Observed:** 2026-12-31, a worker's aggregate `mise run test:files` run on a Linux
  host with many test processes in parallel. Base: `8bd1806d5`.
- **Tests:** `Playwright timeout is sealed with its distinct outcome` and
  `Playwright assertion is sealed with its distinct outcome`
- **File:** `apps/backend/src/core/review/validation-worker.policy.test.ts`
- **Failure:** the fixture's stdout held only "Running 2 tests using 1 worker",
  "Timed out waiting 3s for the test suite to run" and "2 did not run", not
  "completed evidence". Playwright's global timeout of three seconds ended before
  its worker had started a first test.
- **Isolated rerun:** the same file passed alone, 50 of 50, together with two other
  review test files, in 42.7 s. The branch did not change the Playwright
  configuration or the fixture; its only change to the worker is the wording of
  some control errors.

Hypothesis, not confirmed: the global timeout of three seconds counts from the
start of the Playwright process, so a host that is slow to start a browser-test
worker spends it all before the first test. No assertion, deadline or skip was
changed.

## Recurrence (2026-12-31)

Both tests failed again in `mise run test:files -- --parallel=2` over seven review
worker files, with two more such runs beside it, on an 18-core Linux host at a load
average of 135 to 200. Base: `90d720ae8`. One stdout was empty; the other said
"Timed out waiting 4.318s for the test suite to run" and "2 did not run". The
unchanged file passed alone with one worker in 46.3 s.
