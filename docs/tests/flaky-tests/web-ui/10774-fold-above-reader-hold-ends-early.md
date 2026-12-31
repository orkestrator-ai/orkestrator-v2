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

## Slow-start case without samples (2026-12-30)

- **Failure:** the `… and a slow start` case failed 1 of 800 runs in the WebKit
  stress run on `060400981` (16 workers, desktop layout): `painted anchor samples
  during the fold`, 0 where more than 1 is expected. No movement was reported.
- **Root cause:** the test helper, not the app. It slowed the fold at
  `animationstart`, which comes with the first frame after the fold begins. The
  trace has no screencast frame for 556 ms around the fold. On a bare page in
  WebKit, a first frame 498 or 499 ms late found the fold running, but it ended
  before `updatePlaybackRate()` applied (6 of 6); from 500 ms it was already gone.
  The second also throws in the listener, which the failing trace does not show.
- **Fix:** `foldAcrossPaintedFrames` slows the fold in the task that closes the
  group, before any frame. No check or limit changed.
- **Reproduced:** by forcing it, not by load: 700 instrumented runs at a load
  average up to 145 all passed. Closing the group inside a frame and blocking the
  page for 700 ms gave the same message in 6 of 6 WebKit runs with the old
  helper. With the new one 6 of 6 passed, and the reader moved at most 1.75 px.
  Repeats on the final commit had not run when this was written.

## Group unmounted during the test's setup (2026-12-30)

- **Failure:** `TypeError: null is not an object (evaluating 'list.scrollTop')`
  in 4 of 800 runs of the WebKit stress run on `2cad545cc` (16 workers, phone
  layout, three plain runs and one `… and a slow start`). The same run in Chromium
  passed 800 of 800. The group had not grown yet, so no fold was tested.
- **Root cause:** the test's setup. It scrolled up until the list mounted the
  group, then placed it with a second call from the runner. In all four traces the
  group was then at the edge of the 400 px overscan, and three of them caught it
  gone (the fourth ends just before). The offsets show the row above it measured
  210 px shorter than its 320 px estimate. Virtuoso computed its range from the
  new sizes and the old offset (26,872 - 400 = 26,472, past the group's end at
  26,469) and only then scrolled by -210 px, so the group left the page until the
  next `scroll` event. The second call found the row and ran after it was gone.
- **Not the patch:** Virtuoso orders its range and its upward compensation this
  way itself, and Orkestrator's clamp handling acts only on an offset at the
  list's end. The rows on screen kept their place (offset and rows both moved
  210 px), and all four page snapshots show the group mounted again.
  `main`'s copy of the test has the same two calls.
- **Fix:** one call in the page mounts and places the group, and ends only when
  the group is in place after two rendered frames. No check or limit changed.
- **Reproduced:** no; the cause was read from the four traces and the library's
  source. Repeats with this fix had not run when this was written.

## Fold ran out with one sample taken (2026-12-30)

- **Failure:** `painted anchor samples during the fold`, 1 where more than 1 is
  expected, in 2 of 800 runs of the WebKit stress run on `4c0c15b2a` (16
  workers, phone layout, the plain case). Chromium passed 800 of 800. No movement
  was reported.
- **Root cause:** the test's sampling, not the app. In both traces the fold ran
  for the whole 5 s its tenth of a speed allows, so the 12 samples that end the
  slowing were never reached. `painted-frames.ts` skips a sample when the
  document's animation clock has moved since its frame. On a bare page in WebKit
  that clock moved for every late task once a frame's own work took 20 ms (0 of
  497 samples kept; all 794 with no work), although every height read was still
  the painted one. It differed only when the animated element's own style had
  changed. In Chromium a late read does run ahead of its frame.
- **Fix:** each frame holds the fold where it was painted until the frame is
  sampled, and a probe that names its animation judges a late sample by that
  animation's clock, provided the DOM did not change either. The fold cannot run
  out while samples are missed. No check or limit changed. One check was added:
  the reader's place at rest, because a slow WebKit run takes almost no sample
  after the fold.
- **Reproduced:** yes, with 40 ms of work in every frame. In WebKit the old
  helper failed 12 of 12 (3 with this message, 3 with no sample at all, 6 because
  the group had not folded within the 30 s wait) and the new one passed 12 of 12.
  Chromium passed 12 of 12 with each.
- **Still finds the fault:** with the controller's fix switched off, the slow
  start case failed 18 of 18 by 68.5 to 71 px: 6 in Chromium, 6 in WebKit, and 6
  in WebKit with slow frames, which only the new check caught.
- **Under load:** 32 of 32 in WebKit (load average 36 to 51), with 11 or more
  samples of every fold. The 800-run repeat ran later (see the last section).

## WebKit commands that ran no test (2026-12-30)

- **Failure:** both WebKit commands exited 1 after eight minutes in the last two
  validation runs, on `8c857ac2c` too. Neither ran a test: `playwright install`
  gave up with "An active lockfile is found" on `__dirlock` in the private
  browsers directory.
- **Root cause:** `scripts/playwright-webkit-host-libs.ts`, not a test or the app.
  It links every directory of the shared browser cache into the private one. It
  ran while another checkout was installing a browser, so it also linked
  Playwright's lock. That install ended, and the link pointed nowhere but still
  blocked the lock. `main` has the same script.
- **Reproduced:** yes. In a private directory with such a link,
  `mise run playwright:install` exited 1 after 7 m 50 s; without it, 0 after 1.3 s.
- **Fix:** the script never links the lock and removes a link left earlier. Its
  new unit test fails with the old script.

## Wheel cut short in WebKit (2026-12-30)

- **Failure:** `a reader scrolling up into unmeasured rows keeps their place across
  slow frames`, phone layout: wheel moves 44, 247, 240, 237, 240, 235 where each
  must exceed 200. It was the one failure of 96 when the plain WebKit command ran
  on `8c857ac2c`'s specs and app (five workers, load average about 32).
- **Root cause:** the test. WebKit animates a wheel. When its first step already
  mounts a row above, that row measures 210 px (desktop: 231 px) shorter than its
  estimate, the browser clamps the list, and Virtuoso's correction puts the reader
  back where that step took them. The correction cancels the rest of the
  animation. The reader keeps their place; the wheel just ends early. The failing
  trace does not record this; it was read from the reproduction.
- **Not this branch:** with random work of up to 40 ms on the page's main thread, a
  probe of the first wheel fell short in 33 of 153 on this branch's app and 37 of
  151 on the merge base's (`fdc1f5c3e`), by the same steps, 44 px among them. The
  merge base's own test failed 4 of 20 on its own app, each time on the first
  wheel only.
- **Fix:** in WebKit the test turns the wheel again until the distance is covered.
  In both engines every wheel must now leave the row at the top of the viewport
  where it took it. Chromium must still cover each distance with one wheel.
- **Still finds the fault:** with the library's longer "up" direction (0793)
  switched off, Chromium failed 3 of 10, the row going back 208 to 231 px. WebKit
  failed 0 of 20, and the old test did not fail there either (0 of 20), so only
  Chromium proves that fix. With it on, the new test passed 20 of 20 in WebKit
  with the random work, and 10 of 10 in Chromium.

## Checks on `8c857ac2c` and what is left (2026-12-30)

- The 800-run repeat in WebKit passed 800 of 800 (16 workers, load average 8 to 61).
- With the merge base's app, the slow start case still failed 6 of 6 in each
  engine, by 68.5 to 70.7 px.
- **Fixed later, see the next section:** `a live group crossing the fold threshold folds into its
  line` waits in `readGroupProbe` for a painted sample. With 20 or 40 ms of work in
  every frame WebKit takes none, and 16 of 16 runs failed (15 on that wait, one on
  the test's time limit). `main` has the same wait. No WebKit run of this branch
  failed on it without the added work.
- **With both fixes committed:** the plain WebKit command passed 96 of 96 five
  times, and once in Chromium. The 800-run repeat passed 800 of 800 in each
  engine, run side by side (16 workers each, load average up to 75). WebKit ran
  from a freshly prepared private browsers directory.

## Fold-threshold test without samples in slow WebKit frames (2026-12-31)

- **Failure:** `a live group crossing the fold threshold folds into its line`
  timed out in `readGroupProbe`, which waits for a sample it has not read yet.
- **Root cause:** the test's sampling, not the app. Its probe named no
  animations, so a sample counted only while the document's animation clock stood
  where its frame left it. In WebKit, with 20 or 40 ms of work in every frame,
  that clock had moved by the time of the sample in every frame, at rest too (32
  of 32 frames at rest). In those 32 no animation ran, and the DOM, the viewport
  and the list's geometry were as the frame left them. In Chromium the clock
  moved in none of the 680 frames at rest, with or without the work.
- **Fix:** the probe passes the clocks of every animation in the list, and
  `painted-frames.ts` takes an empty list of clocks as "nothing is animating". A
  late sample then counts if the clocks, the DOM and the viewport are unchanged,
  so slow frames are sampled at rest and while the fold is held. An anchor probe
  that names no animation still drops every late sample. No limit or check was
  loosened.
- **Reproduced:** yes, on `9459fc71d` at a load average of about 70 on 16 cores.
  A copy of the spec with a busy loop in every animation frame failed 8 of 8 in
  WebKit with 20 ms and 8 of 8 with 40 ms, all on this wait with at most one
  sample taken; without the loop 8 of 8 passed. With the fix 16 of 16 passed with
  20 ms and 16 of 16 with 40 ms, each run with 5 to 34 samples, and Chromium
  passed 12 of 12 with 40 ms.
- **Still finds the fault:** with the app changed to hold the list 30 px off its
  end only while the group folds, the test failed 4 of 4 in each engine, both
  without added work and with 40 ms, each time by 30 px. With the gap left after
  the fold it failed 2 of 2 in each of the same four settings. With the
  controller's hold from the first resolution switched off, `… above a released
  reader … and a slow start` failed 2 of 2 in Chromium, in WebKit, and in WebKit
  with 40 ms, by 68.5 to 71 px.
- **The reader's folds too:** with that fix alone, only the automatic fold was
  held. In slow WebKit frames the reader's own folds and openings gave no sample
  while they moved, and one at rest afterwards satisfied the wait. With 40 ms of
  work and the app changed to hold the list 30 px off its end for the first
  400 ms of the reader's fold only, the test passed in WebKit (one run). Now every fold and
  opening in the test is held for its painted frames, and the list's distance
  from its end is checked in them. With that fault in the reader's opening, their
  fold or the reversed opening, the test failed 6 of 6 in each engine, one run of
  each with and without the 40 ms.
- **Kept covered:** the test also runs `… in slow frames`, with 40 ms of work in
  every frame. With an empty list of clocks refused again, its case with reduced
  motion failed 2 of 2 in WebKit on the wait above. Chromium does not show that
  fault. CI runs the case in both engines.
- **Limit:** a frame whose own work changes the DOM after the probe's callback is
  not sampled when it is late. In slow WebKit frames a gap shown for one such
  frame only is missed; without slow frames it is still sampled. The same goes
  for a gap shown only in the last part of a fold, once 12 painted frames were
  sampled and it runs on at its own speed.
