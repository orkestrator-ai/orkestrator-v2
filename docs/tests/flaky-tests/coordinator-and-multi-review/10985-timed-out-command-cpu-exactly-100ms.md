# A command ended by its time limit had used exactly 100 ms of CPU under load

- **ID:** 10985
- **Status:** open
- **Observed:** 2026-12-31, `mise run test:files -- --parallel=2` over eight review
  worker files, with two more such runs beside it, on an 18-core Linux host at a
  load average of 135 to 200. Base: `90d720ae8`.
- **Test:** `a command its time limit ends teaches the queue what it used`
- **File:** `apps/backend/src/core/review/validation-worker.capacity.test.ts`
- **Failure:** `cpuMs` was 100 where the test expects more than 100 (3.5 s).
- **Isolated rerun:** the unchanged file passed alone with one worker in 67.2 s.

Hypothesis, not confirmed: the busy loop gets 2.5 s of real time, and a crowded
host gave it too little CPU in that time. No assertion, deadline or skip was
changed.
