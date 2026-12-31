# Schedule search speed test measured the machine, not the search

- **ID:** 10870
- **Status:** resolved
- **Date observed:** 2026-10-24
- **Test:** `every-minute search stays fast…`
- **File:** `packages/protocol/src/schedule-time.test.ts`
- **Failure:** more than 2,000 ms had passed.
- **First recorded in:**
  [9891](../aggregate-validation-runs/9891-scheduled-jobs-review-validation.md)

## Resolution (2026-12-31)

- **Root cause:** the test limits the cost of a search but measured elapsed time,
  which includes the time other processes had the core.
- **Fix:** it measures the processor time of its own process. The limit is still
  2,000 ms.
- **Reproduced:** yes — beside 40 busy loops the old test took 5,761 ms and failed;
  the new one passed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8.
