# Ring times and fixed sleeps in the worktree-signal tests depend on load

- **ID:** 10676
- **Status:** resolved
- **Date observed:** December 2026, in local runs; no output was kept. The soak's
  deadline and a lost ring were noted earlier in
  [0946](0946-worktree-signal-start-ready-ring.md).
- **Test:** `rings at most once a second by default, delaying a second burst to the gap`,
  `400 ms bursts over a minute stay qualified through the receiver and retain the tail`,
  and the two tests before them
- **File:** `apps/backend/src/core/containers/worktree-signal-install.test.ts`

## Resolution (2026-12-30)

- **Root cause:** the tests, not the script. The time of a ring was taken when the
  fake `curl` had started, so a late first request made the one-second gap look
  shorter. The soak makes 155 writes 0.1 s apart and had 30 s for them, which
  0.1 s more per write uses up. The other tests let a fixed sleep pass where a ring
  had to come first.
- **Fix:** the ring times come from the script's own trace (`bash -x`): the clock
  reading its minimum gap counts from. The gap must now be the full second, not
  0.9 s. The fake `inotifywait` waits for the ring that has to come first
  instead of for a time. The maximum-wait test sets a quiet window longer
  than the test, so only the maximum wait can explain its ring. The soak
  compares its last ring with its last write, checks that every ring in the trace
  also sent its request, and has 90 s, because its work is
  fixed and nothing it checks depends on that limit.
- **Reproduced:** yes, for two of them. With the first `change` request 0.25 s late,
  the old gap test received 748 ms. With each `sleep` 0.12 s longer, the old soak
  ended at 30.1 s. The new tests passed with both. The lost ring in `rings
  ready, one ring per burst` was not reproduced; its waits were replaced all the same.
- **Stress** (before the soak also compared its requests with its rings): the whole
  file passed 8 of 8 times. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores.
