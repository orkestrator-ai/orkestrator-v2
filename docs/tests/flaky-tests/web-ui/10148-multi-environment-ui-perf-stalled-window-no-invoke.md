# Multi-environment UI perf: a stalled window records no invoke

- **ID:** 10148
- **Status:** resolved
- **Date observed:** 2026-12-07
- **Test:** `in-page deadlines > cleans up watch and status observers for stalled failure`
  (`tests/unit/multi-environment-ui-perf.integration.test.ts:177`).
- **Original command:** GitHub Actions CI on PR #2690 (merged as `6c02b8454`),
  run 47938868410, 2026-12-07; the root group in parallel.
- **Base commit:** not recorded in the ticket that reported it; PR #2690 does
  not touch `watchWindow`, the function at fault.
- **Failure:** `expect(watch.invokeMs).toContain(null)` failed: `invokeMs`
  was empty.
- **Isolated rerun:** the owning file passed alone in 10.5 s.
- **Matching cases:** none. [2882](2882-multi-environment-ui-perf-chromium-launch-hook.md)
  and [2711](2711-ui-perf-chromium-startup-timeout.md) are the same file's
  Chromium launch and close hooks timing out, not an assertion.

## Resolution (2026-12-08)

- **Root cause:** `watchWindow` in `e2e/perf/multi-environment-ui-perf.ts`
  takes its `start` time and then checks `performance.now() - start <
  durationMs` before its first timer sample and its first invoke. When the
  renderer is descheduled for longer than the window (80 ms in the test)
  between those two points, both loops end without a sample and the window
  reports no invokes at all, so the probe hides exactly the stall it exists
  to measure.
- **Fix:** both loops are `do … while`, so every window takes at least one
  timer sample and one invoke before checking the clock. A new case,
  `samples one invoke and one timer when the page stalls past the window`,
  holds the renderer for 120 ms in the first `requestAnimationFrame` call
  (made right after `start`) and asserts `invokeMs` is `[null]` and one timer
  lag was recorded.
- **Reproduced:** yes — a 100 ms busy wait injected in the test page's
  `requestAnimationFrame` wrapper made all three `stalled …` cases fail with
  the CI message (`Expected to contain: null`, `Received: []`); the new case
  fails against the old `watchWindow` and passes with the fix.
- **Stress:** `mise run test:logged -- --name mep-stress -- bun scripts/test-under-contention.ts -- bun test tests/unit/multi-environment-ui-perf.integration.test.ts --rerun-each=10`
  passed (exit 0, 143.5 s; 8 tests × 10).
