# A resize in a static document moved the reader in a full browser run

- **ID:** 10575
- **Status:** resolved
- **Date observed:** 2026-12-23
- **Test:** `static documents in the virtualized transcript › a resize while reading history does not move the reader or pull them down`, `mobile-chromium`
- **File:** `e2e/StaticHtmlTranscript.spec.ts:97`
- **Base commit:** `bd810837c`, on `selective-test-pipeline-5e73c901476a-r1` at `1b05cdcf0`
- **Original command:** `mise run test:logged -- --name fix-browser-2 -- mise run test:browser`, six workers, no retries: 2,483 passed, 193 skipped, 2 failed (10.0 minutes). The other failure was a race in `e2e/CloseRetention.spec.ts`, repaired in the same change as this entry.
- **Failure:** line 117, `Math.abs(after.y - before.y)` expected at most 2, received 372.25. The frame grew as expected but had moved.
- **Reruns:** `mise run test:browser:files -- e2e/StaticHtmlTranscript.spec.ts e2e/CloseRetention.spec.ts` passed every case in this file, twice. It had also passed in the full browser run just before, on code that differs only in `useLongPressAction.ts`, which this screen does not use.
- **Related:** [6040](6040-static-html-specs-under-host-load.md) covers the same file, but only timeouts. This is a wrong value, so it is a case of its own.
- **Recurrence, same day:** the next full browser run, at `6fa49e8a3`, failed at the same line with the same 372.25.

## Resolution (2026-12-23)

- **Root cause:** a race in the test. It jumps to the document with the fixture's `scrollToIndex`, then scrolls the control to mid-screen. A jump that is still settling puts its own position back, so the test's scroll was undone (`scrollTop` 151745, then 151382 again). The control stayed behind the composer, and Playwright scrolled to reach it when it clicked. That scroll is the 372 px; the resize moved nothing.
- **Fix:** the test repeats its scroll until the control stays at mid-screen, then takes the first position. No assertion, deadline or skip changed.
- **Reproduced:** yes — `--repeat-each=12` with six workers, together with `e2e/TerminalFind.spec.ts`, failed 11 of 12 mobile runs. A probe that logged the scroll position on each frame showed the scroll taken back in each failing run.
- **Stress:** `bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StaticHtmlTranscript.spec.ts e2e/TerminalFind.spec.ts -g "a resize while reading history|counts output that arrives" --repeat-each=20` passed 80 of 80.
