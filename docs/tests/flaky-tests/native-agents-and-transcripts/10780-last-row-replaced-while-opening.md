# Last row replaced when it grows while the transcript opens

- **ID:** 10780
- **Status:** resolved
- **Date observed:** 2026-12-30, on #3103 at `1298ef555`.
- **File:** `e2e/StreamingTranscript.spec.ts`
- **Test:** both `a follower stays at the latest row when the list grows from …
  before the scroll event` tests, desktop layout, WebKit.
- **Failure:** `clampedBy` -150 or -100 where more than 200 is expected, because
  the 400 px of padding the test put on the last row was gone: 6 of 80 with
  #3103's app, 0 of 80 with main's at `31959a872`. These are the tests of
  [1601](1601-streaming-reflow-follow-under-load.md), with another cause.

## Resolution (2026-12-30)

- **Root cause:** a product fault. Rows mount at an estimate; when they measure
  shorter, the browser clamps the offset to the new end before Virtuoso measures
  them. #3103 measured first only when the clamp's `scroll` event found the
  offset at the end. When the last message had grown again by then it did not, so
  the offset was read against the old sizes and the last row was replaced, with
  any selection in it.
- **#3103 made it more common.** Before it, an opening list could lose the row at
  one stage (offset 23,902 in the fixture). Its early measurement takes the list
  through a second clamped stage at 22,973, the offset the failing traces started
  from. A probe that grew the last row at the first and second clamp replaced it
  at both with #3103 (16 of 90 runs) and only at the first without it (8 of 84).
- **Fix:** `patches/react-virtuoso@4.18.19.patch`. Virtuoso's resize delivery
  notes the clamped offset and height, and an event at that offset is measured
  first too, compensating only for what the clamp did not already move.
- **Reproduced:** yes. The new cases in `ToolGroupFold.spec.ts` (`a last message
  with … taken as a transcript opens keeps its row when it grows at clamp …`) grow
  the row inside the clamp's own event. On `fdc1f5c3e` the untouched and selected
  rows were replaced 5 of 5 times at both stages on desktop in both engines; a row
  given focus was kept. With the fix all 60 runs passed in each engine. The unit
  tests in `virtuoso-cancellation.test.tsx` fail without each part of the fix.
- **Found on the way:** the first version of this fix stopped a follower 272 px
  short after a reflow (3 of 41 phone runs in WebKit), because the event reported the
  offset from before the measurement. It now reports the one after it, and 150 of
  150 runs of a reflow probe passed where 11 of 120 had failed.
- **Stress:** on `233e99a39`, 16 cores, `bunx playwright test --config
  e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts -g "before the scroll
  event" --workers=4 --repeat-each=100 --retries=0` against a prebuilt fixture
  passed 400 of 400 in WebKit and 400 of 400 in Chromium (load average 41 to 68).
  Then the desktop WebKit cases ran 200 times on each app side by side (load
  average 39 to 72): 13 failed on `fdc1f5c3e`, all with `clampedBy` -150 or -100,
  none with the fix. macOS, real Safari, iPhone and iPad were not tested.

The streaming tests still wait only for the list to be at its end, not for it to
settle, so they can meet the opening list as before.
