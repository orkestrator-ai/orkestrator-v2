# A resize in a static document moved the reader in a full browser run

- **ID:** 10575
- **Status:** open
- **Date observed:** 2026-12-23
- **Test:** `static documents in the virtualized transcript › a resize while reading history does not move the reader or pull them down`, `mobile-chromium`
- **File:** `e2e/StaticHtmlTranscript.spec.ts:97`
- **Base commit:** `bd810837c`, on `selective-test-pipeline-5e73c901476a-r1` at `1b05cdcf0`
- **Original command:** `mise run test:logged -- --name fix-browser-2 -- mise run test:browser`, six workers, no retries: 2,483 passed, 193 skipped, 2 failed (10.0 minutes). The other failure was a race in `e2e/CloseRetention.spec.ts`, repaired in the same change as this entry.
- **Failure:** line 117, `Math.abs(after.y - before.y)` expected at most 2, received 372.25. The frame grew as expected but had moved.
- **Reruns:** `mise run test:browser:files -- e2e/StaticHtmlTranscript.spec.ts e2e/CloseRetention.spec.ts` passed every case in this file, twice. It had also passed in the full browser run just before, on code that differs only in `useLongPressAction.ts`, which this screen does not use.
- **Related:** [6040](6040-static-html-specs-under-host-load.md) covers the same file, but only timeouts. This is a wrong value, so it is a case of its own.
- **Hypothesis, not proven:** the test waits a fixed 200 ms after scrolling before it reads the first position. A row above that is measured later than that would shift the frame. No assertion, deadline or skip changed.
