# The CPU share of a spinning test group falls below the test's floor

- **ID:** 10696
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `8bc654a5b`, on branch `test-wait-optimization-80530541e1d5-r1`
- **Test:** `group CPU observation > measureCpu reports the CPU a real busy group used, descendants included; without it nothing is measured`
- **File:** `tests/unit/test-all.test.ts`
- **Original commands:** `mise run test:files` with 12 named files, and
  `mise run test:slow`, in a pipeline's Test step on a 16-core Linux host with
  other work.
- **Failure:** the measured share was 0.14 and 0.17 cores, where the test
  expected more than 0.2.
- **Isolated rerun:** `test:slow` reran the file alone and it passed (7.4 s).

## Resolution (2026-12-30)

- **Root cause:** the fixture spun for 1.8 s of wall time, and the test expected
  at least 0.2 cores over that time. How much CPU a process gets in a fixed
  time is up to the host. The sampler reported the low share correctly.
- **Fix:** the fixture burns 600 ms of CPU however long that takes, prints what
  it used and then idles for four sampling intervals. The test expects the
  sampler to report that amount, less 50 ms for the 10 ms ticks of `/proc`, over
  a span no longer than the run. The upper limit of 2.5 cores stays. This is
  stricter than before: a sampler that missed part of the CPU now fails. The
  three fixtures run at the same time, so a slow host does not add up their
  times.
- **Reproduced:** yes, with
  `bun scripts/test-under-contention.ts --burners 6 -- bun test ./tests/unit/test-all.test.ts -t "measureCpu reports"`.
  The old test failed with 0.13 cores (1 of 1).
- **Stress:** the new test passed 3 of 3 under the same command and once
  without contention.
