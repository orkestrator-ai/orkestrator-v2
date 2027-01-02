# Scroll tests turn before the list has settled from its opening jump

- **ID:** 11178
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Base commit:** not recorded. Seen on the branch of #3233, before it merged.
- **Test:** `a reader who scrolls … px down before the row mounted above is measured stays there`, in normal and slow frames.
- **File:** e2e/StreamingTranscript.spec.ts
- **Original command:** not recorded. Repeated runs of these cases in WebKit (`ORKESTRATOR_E2E_BROWSER=webkit`).
- **Worker configuration:** not recorded. Load average about 110 on 16 cores.
- **Failure:** the test's own setup checks, not the app's behaviour. 2 of 280 runs failed with the fix of #3233, and 3 of 14 with the library patch before it. In four of the five traces the list stood at an offset of 7820 to 9332 when the test turned, and it settles at 7471. In the fifth the rows above were still changing.
- **Isolated rerun:** none failed in 276 later runs at a load average of 19 to 36.
- **Disposition:** resolved, see below.

## Resolution (2027-01-02)

- **Root cause:** a test bug. `correctionsOver` (`e2e/scroll-quiet.ts`) ended
  after 250 ms without a `scroll` event. A jump into rows that were never mounted
  settles in six or more steps, and each needs frames: rows mount, are measured
  up to two frames later, and the correction's `scroll` event comes with the next
  frame. When those frames came later than 250 ms, the time ran out between two
  steps.
- **Fix:** the wait also needs five consecutive frames without a scroll. The 250 ms
  are unchanged, and every scroll starts both again. No assertion, retry or limit
  changed.
- **Reproduced:** yes, by holding frames back in the page.
  - With 200, 300 or 400 ms of work in every frame, the old wait ended in WebKit 1
    or 2 frames after the last scroll, at 9447 or 10841 px. The list then went on
    through 8518, 7820, 7355 and 6890 px and settled at 6192 px. (Offsets depend on
    the machine's fonts.) Chromium did the same at 300 and 400 ms: 8867 px, settled
    at 5850 px. With five quiet frames as well, every wait ended at the settled
    offset. One run for each engine, duration and wait, with the jump and the wait
    begun together.
  - With 300 ms of work in every frame until the jump's wait ended, the cases above
    failed 10 of 24 times in WebKit with the old wait, all on the setup checks
    (`mountedAbove` 3 instead of 1, `stillMounted` false, `measuredBefore` true),
    and 0 of 24 with the new one. Chromium passed 24 of 24 with either,
    probably because it dispatched the overdue `scroll` event before the overdue
    timer (not traced).
- **Regression check:** `e2e/ScrollQuiet.spec.ts`. `the wait for corrections
  outlasts a list whose frames are held back` runs the page's frame callbacks at
  least 400 ms apart. With the old wait it failed 14 of 14 times in each engine, and
  with the new one it passed 14 of 14. Those runs, and the stress runs below, came
  before the review of this fix. Until then the callbacks ran on a 400 ms interval,
  and a machine that drew no frame for 800 ms could run them twice in one frame.
  Now each run waits for a drawn frame of its own, which `frames held back run once
  for each frame that is drawn` checks. Two more cases run on the page's own clock:
  `the wait for corrections ends with the hold on a list that has settled` checks
  that a settled list is still waited for less than 300 ms, and `a scroll during the
  wait for corrections starts the whole hold again` that a scroll 200 ms into the
  wait is followed by the full 250 ms.
- **Stress:** no failure in any of these, with `--retries=0`, both engines side by
  side and 2 or 3 workers each, on 18 cores that other work shared. Each ran as
  `ORKESTRATOR_E2E_BROWSER=<engine> bunx playwright test --config
  e2e/playwright.config.ts <files>`.
  - `e2e/StreamingTranscript.spec.ts -g "before the row mounted above is measured"`:
    288 of 288 in WebKit and 144 of 144 in Chromium, at a load average of 46 to 158.
  - `e2e/ScrollQuiet.spec.ts e2e/StreamingTranscript.spec.ts --repeat-each=2`: 140
    of 140 in each engine, at 46 to 65.
- **Limits:** the original failure came in under 1 % of runs, so the stress runs
  alone would not prove the fix; the held frames do. No failing run was recorded
  on a starved machine with the timer itself in the trace. Firefox and real Safari
  were not tested.
