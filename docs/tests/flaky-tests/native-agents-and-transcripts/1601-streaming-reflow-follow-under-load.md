# Transcript bottom follow after a viewport reflow

- **ID:** 1601
- **Status:** resolved
- **Date observed:** 2026-10-31
- **Test:** `a follower stays at the latest row through a reflow`, both mobile-chromium and desktop-chromium.
- **File:** `e2e/StreamingTranscript.spec.ts:351`.
- **Original command:** `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4 mise run test:logged -- --name browser -- mise run test:browser`.
- **Worker configuration:** four Playwright workers, capped by the dedicated validation grant; one retry per failed test.
- **Failure:** the five-second poll at line 358 read a distance from the bottom of 88 pixels instead of less than 2 after resizing to 420 by 900. Both viewport cases passed on retry.
- **Suite counts:** 1,002 passed, 108 skipped, 13 failed, three flaky; 569.9 seconds. The third flaky result was the existing ToolGroupFold overflow-follow case (0747).
- **Owning-file rerun:** `ORKESTRATOR_REVIEW_VALIDATION=0 mise run test:logged -- --name streaming-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts --workers=1 --output output/playwright/review-streaming-owner` passed all 26 cases without retries in 111.2 seconds. A separate isolated application browser run was active on its own profile and server during this rerun.
- **Evidence:** `/tmp/orkestrator-test-run.ZCNLHR/browser.log.gz` and `/tmp/orkestrator-test-run.acPUsW/summary.json`. The complete browser suite remains non-green.
- **Hypothesis:** viewport reflow and follow convergence are sensitive to timing; the cause is not established. No source assertion, timeout, or skip was changed to obtain the pass.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. The 5 s poll read a stable 88 px distance after the reflow, which is a follow-state value rather than a late DOM signal; the cause is not established. The 2026-11-15 `expect: { timeout: 30_000 }` change in `e2e/playwright.config.ts` is not claimed as a fix.

## Sweep note (2026-12-08): not reproduced, stays open

On `922113751` (macOS arm64, 18 cores, host load average 15–44 from other sessions), the unchanged `StreamingTranscript.spec.ts` and `VirtuosoFollow.spec.ts` passed 560 of 560 with `--workers=18 --repeat-each=20` (`mise run test:logged -- --name streaming-stress2 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts --workers=18 --repeat-each=20`), and an earlier `--workers=12 --repeat-each=8` run of `StreamingTranscript.spec.ts` alone also passed. Temporary copies of both specs with Chromium CPU throttling (`Emulation.setCPUThrottlingRate`, removed afterwards) reproduced only the history-jump `expired` failure, fixed under [10128](10128-streaming-detached-reader-painted-frames-under-load.md#resolution-2026-12-08); with that fix they passed 280 of 280 at 6x (`--workers=12 --repeat-each=10`) and 168 of 168 at 12x (`--workers=12 --repeat-each=6`). The follower never stayed 88 px from the end after the reflow. Since the last observation the component fixture is served as a static build (`ab25de23e`, #2551, 2026-11-23) and the transcript rows keep their identity across updates (`5124c9a58`, #2654); neither is claimed as a fix. Needed to close: a reproduction on a current base; a recurrence should keep its Playwright trace and the scroller's `orkTranscriptScrollDiagnostics()` at the failing poll.

## Sweep note (2026-12-16)

Base `fc552f5ce`, Linux x86_64, reachability check off. Both viewports passed 5/5. Neither resize left the follower 88 px from the tail.
The unchanged owners ran together under contention with no retries (150 passed, 10 existing skips in 184.8 s).

`mise run test:logged -- --name native-browser -- env ORKESTRATOR_E2E_PORT=18643 bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts e2e/RichTranscriptPerf.spec.ts --workers=8 --repeat-each=5 --retries=0 --reporter=dot`

Still open. The earlier failure did not reproduce. On recurrence retain the trace and `orkTranscriptScrollDiagnostics()` around the failed assertion to distinguish a missing row or scroll event from an incorrect follow decision.

## Resolution (2026-12-30)

- **Root cause:** a product fault. A reflow first shrinks the list, and the
  browser clamps the offset. The rows then re-wrap and the list grows again before
  the clamp's `scroll` event is delivered. That one event showed an offset above
  the end with nobody scrolling, so the controller released follow and the list
  stopped 87 px short (318 px in another capture).
- **Fix:** `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`
  remembers the end at the last layout delivery. When the end has moved since, a
  movement with no reader input keeps follow if it stopped at that delivered end
  or within a viewport of the current one; a longer jump still releases it.
  Movements are judged on the geometry at the event, before Virtuoso reacts to it.
  `StreamingTranscript.spec.ts` and the controller's unit tests reproduce the
  order of events.
- **Reproduced:** yes — random frame delays broke 2 of 480 rounds on the old build
  and 0 of 960 after. The new browser test failed 10 of 10 on the old build (249
  px short) and passed 10 of 10 after. Two tests whose order of events a loaded
  host cannot change have since replaced it: the list grows from a shorter length
  that was delivered, or from one that never was. With the check removed both
  fail in both Chromium projects; with only the one-viewport rule removed the
  second fails in both. With the fix they passed 80 of 80
  (`mise run test:browser:files -- e2e/StreamingTranscript.spec.ts -g "before the
  scroll event" --workers=8 --repeat-each=20 --retries=0`, load average 52
  before these runs and 103 after them, on 16 cores). A first version of the second test shrank and regrew the list
  in one task and failed every time in Chromium, with the follower at the end:
  that frame's resize delivery pins it before the clamp's event. The original
  test itself failed 2 of 2 in desktop WebKit under load on the old build.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. In WebKit the reflow and reopen tests passed; on the
  original build 29 of 120 failed. An earlier version of this entry said that the
  clamp tests passed there too (120 of 120 in all). That does not hold for the
  two "before the scroll event" tests: they failed every time in WebKit, because
  they shrank the list in a task and relied on Chromium delivering the resize
  before the clamp's `scroll` event. They now shrink it in an animation frame
  callback, which gives both engines that order. CI does not run this spec in
  WebKit. macOS was not tested.

The "before the scroll event" tests later failed in WebKit for another reason,
recorded in [10780](10780-last-row-replaced-while-opening.md).
