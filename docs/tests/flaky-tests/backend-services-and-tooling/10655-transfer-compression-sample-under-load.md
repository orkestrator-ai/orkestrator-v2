# One slow sample switched compression off for the next 64 MiB

- **ID:** 10655
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Test:** `data over the route > what compresses well is sent compressed on a slow link, noise is not`
- **File:** `apps/backend/src/core/file-transfers/data-route.test.ts:128`
- **Run:** pull request CI, run 52625294721, job 162849962742 (`Tests (backend)`),
  Bun 1.5.0.
- **Failure:** after 51 ms, `expect(slow.coding).toBe("zstd")` received `identity`.
- **Isolated rerun:** the runner's own rerun of the file passed (770 ms).

## Resolution (2026-12-30)

- **Root cause:** a fault in the backend that the test showed. `Compressor`
  (`coding.ts`) packed one 256 KiB sample in the thread pool, measured the wall
  time and kept the answer for 32 blocks of 2 MiB. On this test's link
  (10 MiB/s) the sample has to be done in about 12 ms. Packing takes under a
  millisecond, but a wait for a pool thread or for the main thread counted too.
  One such moment sent 64 MiB uncompressed that would have shrunk to a fraction.
- **Fix:** the sample is packed on the calling thread. One that shrinks but took
  too long is timed up to five times and the shortest time counts, because
  load can only make a time longer. The test is unchanged.
- **Reproduced:** yes. `coding.test.ts` ("a busy moment during the sample does not
  switch it off") makes the first timing 500 ms long. Beside six busy loops on one
  core the unchanged data-route test failed 6 of 40 times before the fix.
- **Stress:** after the fix the data-route file passed 20 of 20 times and
  `coding.test.ts` 40 of 40. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores.
  Beside six busy loops on one core, where 6 of 40 failed before, the same test
  passed 40 of 40.
