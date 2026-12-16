# Timer-less rich transcript stream: first streamed row not found

- **ID:** 10296
- **Status:** resolved
- **Date observed:** 2026-12-13
- **Base:** merge base `ea7fb9c71` (branch
  `slow-environment-creation-202b3a6accfc-r1`, reviewed at `2e3932ecf`). The
  branch changes environment creation only; nothing it touches is imported by
  the rich transcript perf harness.
- **Test:** `timer-less streams advance only on external ticks and stop
  accepting ticks after stop` (`e2e/RichTranscriptPerf.spec.ts:4`),
  `desktop-chromium` project.
- **Failure:** `expect(locator).toContainText("Here is the generated module:")`
  on `locator('[data-chat-message-key^="perf-stream-"]').last()` timed out
  after 30 s with `element(s) not found` (spec line 35); the attempt took
  35.0 s. No streamed row had rendered after the external ticks.
- **Original command:** review preparation's
  `mise run test:logged -- --name browser -- mise run test:browser`
  (Playwright, 2,338 tests, 8 workers): 2,165 passed, 4 failed (in other
  specs), 1 flaky (this case), 168 skipped, 29.2 min.
- **Retry:** Playwright's automatic retry passed in 4.5 s. The same test passed
  first time in the `mobile-chromium` project of the same run (9.4 s).
- **Isolated rerun:** none recorded separately; the passing retry is the only
  rerun evidence. The review package's failure triage marks it `unrelated`
  (`passed-on-retry`, `not-import-traceable`).

## Notes

- The suite was loaded: two other specs in the run hit 30 s locator timeouts.
  [0493](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md)
  records earlier aggregate timeout clusters that included this spec file.
- The spec waits for `__richPerf.ready` and for `messageCount()` to grow by
  one before ticking, and the tick counters had already matched, so the
  stream message existed in the store; only its rendered row was missing.
- Hypothesis (unverified): the test installs `page.clock` before navigation,
  so any transcript rendering step scheduled on a timer (virtualised list
  window or stick-to-bottom scroll) advances only when the test moves the
  clock. Under load the new row may have been outside the rendered window
  when the locator wait began. Check which timers the transcript list uses
  under an installed clock the next time this recurs.

## Resolution (2026-12-16)

- **Root cause:** `messageCount()` and the tick counters describe the full store. They cannot guarantee the appended row is mounted in the virtualized transcript. The test depended on automatic follow for an assertion about the accumulated stream contents.
- **Fix:** In `RichTranscriptPerf.spec.ts`, use the fixture's existing `scrollToIndex(initial.messages)` after the three synchronous ticks. The previous count is the new row's zero-based index. Both content checks and all timer and counter checks remain.
- **Reproduced:** yes — at `fc552f5ce` temporarily called `window.__richPerf!.scrollToIndex(1500)` and waited for row 1500 in the viewport before starting the stream. Both projects failed at the first text assertion with no matching row (`mise run test:logged -- --name rich-window -- env ORKESTRATOR_E2E_PORT=18644 bunx playwright test --config e2e/playwright.config.ts e2e/RichTranscriptPerf.spec.ts --workers=2 --repeat-each=1 --retries=0 --reporter=dot`, `/tmp/orkestrator-test-run.wwDWRs`). With the same displaced window the fix passed 8/8 (`mise run test:logged -- --name rich-window -- env ORKESTRATOR_E2E_PORT=18644 bunx playwright test --config e2e/playwright.config.ts e2e/RichTranscriptPerf.spec.ts --workers=4 --repeat-each=4 --retries=0 --reporter=dot`). This reproduces the missing DOM precondition. The original CI run did not record its actual scroll position, and the ordinary baseline passed 10/10.
- **Stress:** Removed the displacement. `mise run test:logged -- --name rich-owner -- env ORKESTRATOR_E2E_PORT=18644 bunx playwright test --config e2e/playwright.config.ts e2e/RichTranscriptPerf.spec.ts --workers=4 --repeat-each=6 --retries=0 --reporter=dot` passed 12/12 in 93.8 s.
