# WebKit runs of the transcript specs under host load

- **ID:** 10971
- **Status:** open
- **Date observed:** 2026-12-31
- **Base:** `9459fc71d4a6` (`main`)
- **Observed on:** the branch that let the fold-threshold test sample slow
  WebKit frames
  ([10774](../web-ui/10774-fold-above-reader-hold-ends-early.md)). It changes
  only test helpers and `ToolGroupFold.spec.ts`. CI runs none of these cases in
  WebKit, except the wheel in `ToolGroupFold.spec.ts`.

The six specs that use `e2e/transcript-anchor-probe.ts` or
`e2e/painted-frames.ts` ran in both engines, split over two commands per engine
(`ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name <name> -- bunx
playwright test --config e2e/playwright.config.ts <specs> --workers=3
--retries=0`), all four at once, at a load average of 100 to 154 on 16 cores.
Both Chromium commands passed. WebKit passed 191, skipped one and failed four.
Each spec then ran whole in WebKit, the four side by side at a load average of
about 65: three passed, and `TranscriptPaging.spec.ts` failed another case.

| Test | File | Failure | Whole file again | Same case on the base's code |
| --- | --- | --- | --- | --- |
| `a detached reader holds their place through a reflow in either direction` | `e2e/StreamingTranscript.spec.ts` | 9 samples, more than 10 expected | passed | failed 2 of 8 |
| `native: paging before prose in a byte-bounded view holds the original tool position` | `e2e/TranscriptPaging.spec.ts` | `maxError` 213.25, at most 2 expected | this case passed | failed 2 of 19, by 213.25 |
| `native: widening the first window holds a reader who scrolled up` | `e2e/TranscriptPaging.spec.ts` | `maxError` 246, at most 2 expected | failed only here | failed 3 of 24, by 246 |
| `a live group growing below a released reader preserves their place with no-preference motion` | `e2e/ToolGroupFold.spec.ts` | `releaseReader`: a wheel left the list 148 px from its end for 30 s | passed | passed 9 of 9 |
| `prompt rail glides to a distant virtualized row and reader wheel cancels ownership` | `e2e/TranscriptPromptNavigator.spec.ts` | the prompt's row rested 1.5 px from its place, at most 1 expected | passed | passed 15 of 15 |

On the branch the same cases failed 2 of 8, 4 of 19 (two of them with 4 and 6
samples), 7 of 24, 0 of 9 and 4 of 15. The branch does not change what the first
three and the last run in the page, and the wheel turns before any probe starts.

## What is known

- **Too few samples.** These anchor probes name no animation, so
  `painted-frames.ts` drops every late sample, and slow WebKit frames are always
  late (the cause of 10774's last section). With 20 ms of work in every frame the
  base's code took no sample in 4 of 4 runs of the reflow case and 6 of 6 of the
  paging case. The probe would need the clocks of whatever moves its layout. The
  cases also wait a fixed 800 ms, which may hold fewer than ten slow frames.
- **The anchor off by 213.25 or 246 px.** The values repeat exactly, on the base's
  code too: a sampled layout had the reader's part one row's height away. For the
  246 px case that layout was also drawn on screen. Both are one app fault, now
  fixed: see the last section.
- **The wheel and the prompt rail.** Seen in the runs above only; not explained.

## The Test step's WebKit runs (2026-12-31)

At `fec8608d4`, same base, the build's Test step ran the six specs in WebKit with
`mise run test:browser:files`, in three commands. All three passed.
`ToolGroupFold.spec.ts` passed 68 of 68 without a retry. In the others, seven
runs failed once and passed on their retry. The load average was not recorded.

| Test | File | First failure |
| --- | --- | --- |
| `error notice clears a long transcript and preserves the history anchor through growth` (mobile), and the same for `desync` | `e2e/NativeChatShellDockNotice.spec.ts` | `probe.missing` 19 and 21, 0 expected |
| `native: find reaches a prepended row after the base index moved` (mobile and desktop), and the same for `reviewer` (desktop) | `e2e/TranscriptPaging.spec.ts` | twice the found row had left the page when it was measured; once its index was 74, below 10 expected |
| `native: widening the first window holds a reader who scrolled up` (mobile) | `e2e/TranscriptPaging.spec.ts` | `maxError` 246, as above |
| `native: paging before prose in a byte-bounded view holds the original tool position` (desktop) | `e2e/TranscriptPaging.spec.ts` | `maxError` 213.25, as above |

The first two rows are new here. They were not run on the base's code. The find
case is not explained; it starts no probe. The dock case is explained below; it
names no animation, so the sampling rule it runs under is the base's.

## The dock notice case failed its retry too (2026-12-31)

At `bca8fb33a` the Test step ran the same command again. `refresh notice clears a
long transcript and preserves the history anchor through growth` (mobile) failed
twice: `probe.missing` 29, 0 expected, then `maxError` 2.5 on the retry, at most 2
expected. The other 75 cases passed without a retry. The load average was not
recorded.

- **Cause, read from the two traces:** the test's setup, not the dock notice.
  `readHistory` turns the wheel by 1600 px, waits for the scroll button and for
  any whole row on screen, and starts the probe on that row. WebKit animates a
  wheel, so the list can still be moving then. In the first trace the row was
  picked about 90 ms after the wheel. The screencast shows rows 93 to 99 about
  30 ms later, and rows 85 to 87 another 60 ms later, before the test clicked
  `refresh`. The list came to rest on rows 81 to 87. A row picked among the first
  ends up below the view, where the list can unmount it. The trace does not say
  which row it was. On the retry the last ten probe entries hold one offset, so
  the row had moved 2.5 px earlier and then stood still.
- **Not proved by a rerun:** no run with a changed test was made.
- **Likely fix:** `scrollQuiet` (`e2e/scroll-quiet.ts`) after the wheel, before
  the row is picked, as `VirtuosoFollow.spec.ts` does. It loosens no check. It was
  left out of this branch, which does not cause the failure.

## The widening case failed its retry too (2026-12-31)

At `c74d1be80` the Test step ran `TranscriptPaging.spec.ts` in WebKit again. The
load average was about 90 on 16 cores just after it. `native: widening the first
window holds a reader who scrolled up` (mobile) failed twice, `maxError` 246 both
times. The desktop case failed once, by 12, and passed on its retry. Three find
cases also failed once, as in the first Test step.

- **The jump is on screen.** The screencasts in the three traces show it. In each,
  the list stands still after the wheel. The first new frame after the full read
  was released (190 to 250 ms later) has every row lower, and the next one, 37 to
  47 ms on, has them back. Measured in the images, the rows moved by 232 px in both
  mobile runs and by 9 px on desktop, which is 246 and about 12 CSS px at the
  images' scale. These are the probe's own values.
- **So this is a fault of the app in WebKit, not of the test:** when earlier
  messages land above a reader, one frame can show their place moved. The test is
  right to fail, and its limit must not be raised.
- **Not from the branch.** It changes no app code. This probe names no animation,
  so it samples by the base's rule, and the base's code failed by the same 246 px
  (3 of 24, first table).
- **Open then:** why WebKit draws that frame (answered in the next section), and
  whether real Safari does the same (still not tested).

## The 246, 213.25 and 12 px jumps: cause and fix (2026-12-31)

- **Root cause:** the app relied on the order in which resize observers are
  delivered. New rows are placed at an estimate and measure shorter. The scroll
  controller corrects that before paint. Virtuoso measures the rows one frame
  later and moves the list by the same amount again. The controller undoes that in
  its own frame callback, which has to run after Virtuoso's. It asks for that
  callback from its own observer, so the order of the two observers decides.
- **Measured on a bare page:** six observers created 1 to 6 that first observed in
  the order 3 1 6 2 5 4 are delivered 1 to 6 by Chromium 161 and 3 1 6 2 5 4 by
  WebKit 27.2. The controller observes the scroller before the list mounts, so in
  WebKit it comes before Virtuoso's list observer. A trace of the page shows it:
  the controller's callback, then `scrollBy(-246)`, then the paint, then the undo
  one frame later.
- **Fix:** each frame of a navigation to a row measures once more after all of the
  frame's callbacks and before its paint (`frame-settle.ts`,
  [transcript-scroll.md](../../../architecture/transcript-scroll.md#measured-convergence)).
- **Before and after, WebKit, load average 50 to 100 on 16 cores.** The cases now
  also run with 40 ms of work in every frame. Their probe names the animations
  that move its layout, so it takes samples there, and they wait for 40 frames
  rather than a fixed time.

  | Case | Base's code | With the fix |
  | --- | --- | --- |
  | widening, normal and slow frames | 10 of 16 moved: 7 by 246 px, 3 by 12 px | 0 of 16 moved |
  | byte-bounded paging, normal and slow frames | 4 of 8 moved, by 213.25 px | 0 of 8 moved |

  One more run on each side of the widening case took too few samples (8 and 10,
  more than 10 needed), with a fixed 2 s wait that 40 frames has since replaced.
  After that the slow cases passed 16 of 16.
- **Checked without WebKit:** `frame-settle.test.ts` runs the callbacks in WebKit's
  order and fails on the base's code by the same 246 px.

## The find case: cause and fix (2026-12-31)

- **Root cause:** the test, twice. It looked for the row by a key that starts with
  `row-3`, which also matches rows 30 to 39. Those are on screen until find has
  moved the list, so it could read one of them (index 64 to 79). It also read once,
  as soon as the row appeared. On the way find's own index navigation takes the row
  out and puts it back within one frame, and a read in between finds no list.
- **The reader does not see that:** in 12 traced runs on each side no painted
  frame lacked the row once it was shown.
- **Fix:** the test finds the row by its sentence and reads once the list has come
  to rest (`scrollQuiet`). Its three checks are unchanged. WebKit passed 28 of 28
  on the base's code and 28 of 28 with the fix above; before, 17 of 48 and 25 of 48
  failed.
- **Checked again (2026-12-31):** on the build with the later fixes, WebKit ran the
  find cases 48 of 48 (`--repeat-each=12`, two workers, load average 65 to 90) and
  the whole file 79 of 79. Nothing was changed for them.
- **The app fault above reached find too:** the base's code drew find's row 78 px
  away for a frame in 9 of 12 traced runs, the fixed code in none.

## The dock notice cases (2026-12-31)

- **Cause, proved:** the test's setup, as the traces suggested. `readHistory`
  picked its anchor row while WebKit's wheel animation still moved the list.
  On the base's code, WebKit with 4 workers at a load average of 40 to 80 on 16
  cores failed 7 of 48: three with `Anchor must be visible before measurement`
  (the row left the page between the pick and the probe), three with `maxError`
  2.5, one with `probe.missing` 76.
- **Fix:** `scrollQuiet` after the wheel, before the row is picked. It also
  gives the probe the layout animations it can sample by (`LAYOUT_ANIMATIONS`,
  now in `transcript-anchor-probe.ts`), waits 12 frames before the probe stops so
  the notice's last change is sampled, and adds the error notice in slow frames
  (40 ms of work in every frame). No limit or check was loosened.
- **Result:** WebKit passed 96 of 96 (load average up to 87), and the whole file
  79 of 79 with the paging spec beside it. Chromium passed once.
- **Still finds the fault:** with a page script that moved the reader 30 px up
  once the notice was shown, the cases failed 8 of 8 in WebKit and 8 of 8 in
  Chromium, in slow frames too, each time by 30 px (one by 222.5).

## The reflow case (2026-12-31)

- **Cause, proved:** the test, twice. Its 800 ms wait held too few slow frames,
  and its anchor probe named no animation, so a slow frame that changed the page
  was not sampled at all: 2 of 30 failed on the base's code with 4 and 2 samples.
  After the wait became 40 frames 3 of 72 still failed, with 9 or 10 samples,
  since not every frame is sampled.
- **Fix:** the probe names `LAYOUT_ANIMATIONS`, the test waits 40 frames and
  then for 12 samples (`waitForAnchorSamples`), and it also runs in slow frames.
  WebKit passed 72 of 72 (the case in both modes and the new case below), at a
  load average of 30 to 78.
- **Still finds the fault:** with a page script that leaves the reader 30 px up
  after the reflow, the slow case failed 4 of 4 in WebKit and 4 of 4 in Chromium,
  by 29.75 or 30 px. A shift that the app puts back before the next frame (9470
  then 9500) is not a fault, and passed in Chromium as it should.
- **An app fault it found:** see the next section.

## The prompt rail: 1.5 px from its place (2026-12-31)

- **Root cause:** an app fault, not the test. When the glide ends, the window
  shrinks and a spacer takes the place of the rows that leave it. Virtuoso
  rounds each row's height (`Math.round` in its `itemSize` default), so the
  spacer differed from the rows by up to half a pixel each: five rows of 88.75
  and 86.75 px left the list 1.25 px taller, and with nothing scrolling there
  was nothing to correct it. The rows rested at 17.5 px or 16.5 px where the
  test wants 16 within 1. Traced in a page: the trim follows convergence with
  no `scroll` event between, and the spacer's padding went from 0 to 441 px.
- **Chromium has the same fault, but this case does not show it.** Its rows are
  88.75 and 86.75 px too, and its spacer was 441 px for rows of 439.75 px. In 3 of
  3 runs with rounded heights (2027-01-01) the spacer already had that height while
  the glide still moved, so the glide's last steps made up for it and the row
  rested at 15.5 px, 0.5 off. WebKit can trim as the glide converges, with
  `scrollTop` unchanged. Why the two differ in that is not known.
- **Fix:** `VirtualizedMessageList` passes `itemSize` that reads the fraction
  (`getBoundingClientRect`). A unit test pins it, and a browser case checks the
  spacer equals the leaving rows' height (it failed by 1.25 px on the base's
  code, in Chromium and WebKit).
- **The test's own fault, after it:** the last check read `scrollTop` after a
  wheel. WebKit animates the wheel, and each step can mount rows above that
  measure 233 px shorter than estimated, so Virtuoso lowers `scrollTop` while the
  rows on screen stay in place: 8 of 30 failed by that on the base's code too
  (`scrollTop` 6032 where more than 10066 was expected). The test now follows a
  row's place, not the offset, and still needs the wheel to move the list by 60 px.
- **Made stricter in review (2027-01-01):** the test waited for the list to rest
  before it read the place it compares with, so a pull-back or a glide that went
  on during that wait passed, and so did a row that had left the page. The row
  must now be there and rest 60 to 92 px from where the 90 px wheel found it, and
  the cancelled glide may not write again. In a page that ran the same steps the
  row rested exactly 90 px on, with no write after the cancel, in 15 of 15 WebKit
  and 3 of 3 Chromium runs (load average 36 to 40 on 16 cores).
- **Result, before the stricter check:** the rail case passed 40 of 40 in WebKit
  with both fixes; on the base's app the new test failed 9 of 37, all by the
  1.5 px.
- **Once, unexplained:** `lastOutcome` was `expired`, not `converged`, in one of
  40 runs on the fixed app with two workers beside other load. Not seen again in
  70 runs.

## The wheel in `ToolGroupFold.spec.ts` (2026-12-31)

- **What was seen:** `releaseReader` loops one wheel at a time until the list is
  200 px from its end, and waits for each to raise the gap. In a page at a load
  average of 60, 4 of 720 wheels on the base's app left the gap where it was
  (0 to 134): the wheel's first step mounts a row that measures 209 px shorter,
  the browser clamps the list to its end (gap 0), and Virtuoso's correction then
  puts the gap back at 134. The list did shrink, and the next wheel went on from
  there. The same 720 on the fixed app had none.
- **Fix:** a wheel now counts when the gap grew or the list got shorter. A wheel
  that did neither still times out. The cause is read from the traces of those
  4 runs; the original 30 s failure was not reproduced, so this is not proved.
- **Result:** the released-reader cases passed 60 of 60 in WebKit with two workers
  (5 repeats), on the fixed app and on the base's.

## Two more cases from the Test step (2027-01-01)

Both are in `e2e/StreamingTranscript.spec.ts`, and in both the test asked too
early. The second also met an app fault, fixed since: see "The jump after a
turn" below.

- **`a real wheel after a history jump is never pulled back`.** The test read
  `scrollTop` ten frames after a wheel of 240 px, and again one second later.
  Ten frames is about 170 ms at 60 Hz, shorter than WebKit's wheel animation, so
  the first read was taken while the list still moved: the second was 1 to 5 px
  further down (11410, 11412, 11778 and 11781 against a final 11414 or 11783, the
  same value every run). Run alone, 15 of 16 runs failed this way the first
  time and 8 of 16 the second (8 runs in each project); with the same app, without the `itemSize` change, 12 of 12 desktop runs passed, so the
  row measurement is not the cause and the wait is. The test now waits until the
  list has not scrolled for five frames (`scrollQuiet`), reads the position
  there, and also asserts that the cancelled jump writes no more (`writes`
  unchanged). After it: 30 of 30 runs passed, and 144 of 144 in the whole file
  (`--repeat-each=4`, six workers, 32 busy loops on 16 cores).
- **`rows that leave the rendered window take their exact height with them`.**
  It failed in several runs of the Test step (most passed on the retry), in two
  ways: the spacer was 0 after the scroll (off by 439.75, the height of the five
  leaving rows), or it never rose above 0 in 30 s. An earlier version of this
  record blamed rows that were not measured yet under load. That was wrong: the
  test fails on a quiet machine and passes on a busy one.
  - **Cause, proved:** for 200 ms after a `scrollBy` of its own, Virtuoso keeps
    the scroll direction it had. The test scrolls up twice, and Virtuoso corrects
    the first of these with a `scrollBy`. The scroll down to 883 px came within
    the 200 ms, so Virtuoso took it for an upward one and "corrected" it by
    -695.75 px, for three rows that came into view below. The list landed at
    187 px and the first five rows mounted again. In 80 runs timed in Chromium,
    all 7 that jumped scrolled 173 to 199 ms after the last `scrollBy`, and none
    that scrolled after 201 ms or more did.
  - **Not from `itemSize`:** the jump came in 12 of 20 runs without it, and in 15
    of 20 on `main`'s app. The 200 ms are the library's own, not our patch's. A
    reader who scrolls down right after scrolling up could meet the jump too; that
    was not tried by hand.
  - **Before:** in Chromium with one worker, 65 of 84 failed at a load average of
    1 to 6 on 16 cores, and 0 of 80 at 7 to 43. Load hides this failure.
  - **Fix:** the test waits until the list has not scrolled for 250 ms
    (`correctionsOver` in `e2e/scroll-quiet.ts`) before it scrolls down. Every
    scroll starts that wait again. The wait for measured rows stays; no check was
    loosened. Since flake
    [11178](../native-agents-and-transcripts/11178-scroll-tests-turn-before-the-list-settles.md)
    it also needs five frames without a scroll.
  - **After:** 80 of 80 passed in Chromium with one worker, at a load average of
    12 to 18. The old test beside them failed 1 of 20, 185 ms after the last
    `scrollBy`. In the 40 new runs that were timed the gap was 434 to 572 ms, so
    none scrolled inside the 200 ms. The machine did not get quiet enough to run
    the new test where the old one fails most of the time.

## The dock notice wheel that moved nothing (2027-01-01)

- **What was seen:** in WebKit, `desync notice clears a long transcript and
  preserves the history anchor through growth` failed its retry in the Test step,
  and `refresh` cases failed once each: the wheel of 1600 px left the list at its
  end, so the "Scroll to bottom" button never came in 30 s. Measured alone, the
  `desync` case failed this way in 2 of 280 runs, in 1 of 160 without the
  `itemSize` change, and in 1 of 280 on `main`. So that change is not needed for it.
- **Seen in the traces:** the list is at its end (28630 px on a phone viewport)
  when the wheel turns, and at a lower end (28408 px) afterwards.
- **Not proved:** the likely cause is the one in "The wheel in
  `ToolGroupFold.spec.ts`" above. The wheel's first step mounts a row that
  measures shorter, the browser clamps the list to its new end, and the rest of
  the animation is lost. No failing run was recorded with its scroll events.
- **Change:** `readHistory` waits for the list to settle at its end
  (`tailSettled`, now shared from `e2e/scroll-quiet.ts`) before the wheel. The
  wheel then comes 182 to 354 ms after the list last moved, not 33 to 177 ms.
- **Not shown to be a fix:** with the change 440 of 440 runs of the `desync` case
  passed in WebKit, but so did 300 of 300 of the old test beside them, at a load
  average of 11 to 23. In the 320 of these that were recorded, old and new, the
  list had the same end when the wheel turned and shrank after it. The wait does
  not remove that step, so the failure may come back.

## The jump after a turn: cause and fix (2027-01-01)

The app fault of the exact-height case above: a reader who scrolls down within
200 ms of a correction of Virtuoso's own was moved.

- **Cause, proved:** the 200 ms for which Virtuoso keeps its direction. In a page
  that scrolled up 300 px and then down 500 or 900 px, 0 to 170 ms after the
  correction, the row being read ended up to 480 px from where the scroll put it,
  in both engines. By 1500 px in Chromium it was up to 929 px.
- **With a real wheel:** three turns up and then four down in Chromium moved the
  reader 489 px in 5 of 18 runs, and in 0 of 18 with the fix. In WebKit the same
  probe says nothing: each scripted wheel cuts the last one's animation short.
- **Not by an upgrade or in the app:** Virtuoso 4.18.28 has the same code, and
  nothing in its interface reaches the direction.
- **Not by calling it "down":** tried, and a reader who then scrolled 60 px was
  moved 233 px, because the row that the correction had mounted above lost its own
  compensation. `main` did not do that.
- **Fix:** in the library patch, only what changes above the place where the
  reader turned is compensated
  ([transcript-scroll.md](../../../architecture/transcript-scroll.md#maintaining-the-virtuoso-patch)).
  The same page then came to rest within 0.75 px in Chromium and 1.5 px in WebKit
  (whole-pixel offsets), in normal and slow frames.
- **Test:** `a reader who scrolls … px down … after an upward correction stays
  there` in `e2e/StreamingTranscript.spec.ts`. On the old library its 900 px cases
  failed 8 of 8 in each engine, by 467 to 478 px. Its 60 px cases pass there, and
  failed 8 of 8 in each engine with the direction simply called "down".

## Still open

- **Not proved fixed:** the dock notice wheel that moved nothing.
- **Not explained:** the prompt rail's one `expired` outcome; whether the wheel
  fault of the first table is this mechanism; whether real Safari shows any of
  it (macOS, Safari and iOS were not tested).
