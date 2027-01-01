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
- **The app fault above reached find too:** the base's code drew find's row 78 px
  away for a frame in 9 of 12 traced runs, the fixed code in none.

## Still open

The reflow case with too few samples, the wheel in `ToolGroupFold.spec.ts`, the
prompt rail and the dock notice cases are as described above.
