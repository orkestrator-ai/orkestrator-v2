# Growing group above a reader moves them by what is left of the fold

- **ID:** 10774
- **Status:** resolved
- **Date observed:** 2026-12-30, on #3103 at `1298ef555` and on its base
  `31959a872`.
- **File:** `e2e/ToolGroupFold.spec.ts`
- **Test:** `a live group growing above a released reader preserves their place
  with no-preference motion`, phone layout, Chromium.
- **Failure:** `maxError` 69.5 where at most 2 is allowed: 6 of 220 with #3103's
  app and 7 of 220 with main's, load average 50 to 161 on 16 cores.

## Resolution (2026-12-30)

- **Root cause:** a product fault. The scroll controller holds a settled reader's
  place across a fold as a bounded navigation, which ends once its target stays
  within a pixel for two frames with no height change. The fold's easing starts
  under a pixel a frame, so the hold ended 5 ms into the animation in the failing
  trace. Virtuoso compensated for the rest only while it still took the list to be
  scrolling up; when that had lapsed, the whole fold (69.5 px) moved the reader.
- **Fix:** `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`
  keeps a navigation to a row or box open, and restarts its budget, while a tool
  group is folding or opening.
- **Reproduced:** yes. A probe that repeated the test's steps failed 1 of 90 with
  69.5 px on `fdc1f5c3e`. The new case `… and a slow start` runs the fold's first
  painted frames at a hundredth of its speed: on `fdc1f5c3e` it failed 8 of 8 in
  WebKit and 5 of 8 in Chromium, by 43 to 71 px, and passed 16 of 16 with the
  fix. A controller unit test fails without the fix.
- **Stress:** on `233e99a39`, 16 cores, `bunx playwright test --config
  e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts -g "growing above a released
  reader preserves their place with no-preference motion" --workers=4
  --repeat-each=100 --retries=0` against a prebuilt fixture passed 400 of 400 in
  WebKit and 400 of 400 in Chromium (load average 41 to 68). Then the phone
  Chromium case ran 200 times on each app side by side (load average 39 to 72):
  4 failed on `fdc1f5c3e` (69.5 px twice, 5.7 and 2.5), none with the fix. macOS,
  real Safari, iPhone and iPad were not tested.
