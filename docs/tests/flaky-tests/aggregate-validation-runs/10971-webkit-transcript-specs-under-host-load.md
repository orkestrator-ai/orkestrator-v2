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
  246 px case that layout was also drawn on screen, see the last section. Why the
  app draws it is not explained.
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
- **Open:** why WebKit draws that frame, and whether real Safari does the same.
  The 213.25 px case was not looked at this way.
