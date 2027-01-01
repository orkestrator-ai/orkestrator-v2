# Inspector transcript: a follower's stable-end check sees one frame under WebKit

- **ID:** 9976
- **Status:** open
- **Date observed:** 2026-11-13
- **Base:** `17d28238c` (`main`).
- **Observed head:** branch `webkit-macos-input-9c0ac85051e8-r1` (the to-do 7766
  fix: one change to the transcript controller's growth pin and the spec's
  `wheelUpFromEnd`, both after this assertion in the test). The first macOS
  observation predates the controller change, with only the spec helper
  changed.
- **Test:** `Graph Run shows the newest message when its pane returns`
- **File:** `e2e/InspectorTranscriptHide.spec.ts`, `expectStableEnd`'s
  `expect(samples.length).toBeGreaterThan(1)`, reached from the follower part
  of the test (after "Append transcript entry" and showing the pane again),
  before any wheel input.
- **Browser:** Playwright WebKit (`ORKESTRATOR_E2E_BROWSER=webkit`),
  `desktop-chromium` project both times. Not seen in Chromium.

## Symptom

`Expected: > 1`, `Received: 1`. `expectStableEnd` samples every animation
frame for 750 ms and stops early when a frame leaves the end (bottom gap over
1 px) or the overview has moved. One sample means either the first frame broke
the loop, or a single frame took 750 ms. The assertion order hid which.

## Runs

- macOS 27.2 on Mac A (Apple M5 Pro, 18 cores), Playwright 1.65.0 WebKit 27.2
  (build 2388) installed natively, load average about 50 with nine other builds:
  `ORKESTRATOR_E2E_BROWSER=webkit ORKESTRATOR_E2E_PORT=15766 bunx playwright test --config e2e/playwright.config.ts e2e/InspectorTranscriptHide.spec.ts --workers=2 --repeat-each=3`:
  41 passed, 1 failed here (repeat 2).
- Linux WebKit: the same command with `--workers=2 --repeat-each=3` and
  `PW_TEST_CONNECT_WS_ENDPOINT` pointing at `npx playwright@1.65.0 run-server`
  in `mcr.microsoft.com/playwright:v1.65.0-noble` (arm64, Docker Desktop),
  the fixture server on the Mac, load average about 23: 39 passed, 3 failed,
  one of them here (the other two were `page.goto` timeouts).
- **Isolated rerun:** `--grep "Graph Run shows the newest message" --workers=1 --repeat-each=10`
  in the same Linux WebKit: 20 passed.
- Resolved case [6380](6380-inspector-transcript-hide-webkit-offset.md) saw the
  same failure once in 2026-11-06's runs and found no cause.

## Hypothesis

Unconfirmed. Both observations were on a heavily loaded host, where one
WebKit frame can exceed 750 ms. A first frame away from the end (the
follower's pin landing a frame late after the pane is shown) would fail the
same way and be a product defect.

## Change in this case

`expectStableEnd` now checks every sample's bottom gap and overview offset
before the sample count, so the next failure says whether the first frame left
the end, moved the overview, or was the only frame in 750 ms. No threshold,
wait or assertion was loosened.

## Triage note (2026-11-15)

Not changed. The recorded failures are value mismatches in real scroll/layout measurements (scroll offsets, fold gaps, sampled frames), not expired waits, so a larger Playwright budget does not address them; each needs its own live reproduction (WebKit, CPU throttling) first. Stays `open`; nothing verified in this pass.

## Investigation (2026-12-08)

Branch `flaky-web-ui-9dd57a63722b-r1`, base `922113751`, investigated with
[9981](9981-inspector-reader-place-webkit-restore.md), which was fixed in the
same change. WebKit 2388 now launches on this Arch host through
`PLAYWRIGHT_BROWSERS_PATH="$(bun scripts/playwright-webkit-host-libs.ts --print-path)"`.
`mise run flaky:recurrence -- 9976 --base 922113751 --registry-ref origin/main`
answered `open`. No failure of this case has been recorded since the
per-sample assertions were moved ahead of the count on 2026-11-13.

- **Not reproduced.**
  - `PLAYWRIGHT_BROWSERS_PATH=/home/me/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name ith-webkit-graph-run -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --output output/playwright/flaky-ith-wk --repeat-each=20 --grep "Graph Run shows the newest message" e2e/InspectorTranscriptHide.spec.ts`
    passed 40 of 40, with a host load average of 25 to 36 over the run.
  - The whole file, 10 repeats each in WebKit and Chromium at
    `--workers=2` (9981's stress runs), passed 140 of 140 in each engine,
    including 20 of this test in each.
- **Observed once, 2026-12-08, with the reordered assertions.** In
  `PLAYWRIGHT_BROWSERS_PATH=/home/me/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name ith-webkit-recheck -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=2 --retries=0 --output output/playwright/flaky-ith-wk --repeat-each=4 e2e/InspectorTranscriptHide.spec.ts`
  (55 passed, 1 failed), `[desktop-chromium] Graph Run shows the newest message when its pane returns`
  failed at line 114, `expect(sample.bottomGap).toBeLessThanOrEqual(1)`, with
  2. It was reached from line 146, the follower's check after the pane
  returned. So the failure is a sampled frame 2 px off the end, not a single
  750 ms frame. That run had 9981's controller fix. It also had a
  concurrent, uncommitted change to `patches/react-virtuoso@4.18.19.patch`
  (upward compensation kept for two more frames), installed in
  `node_modules` minutes before. Whether either contributed was not
  determined. The same command with
  `--repeat-each=30 --grep "shows the newest message"` then passed 180 of 180,
  at a load average of 11 to 24.
- **Ruled out: 9981's race.** 9981 was a `scroll` queued while the transcript
  was shown and dispatched once it was hidden, which Virtuoso read as an
  offset of 0. A temporary local edit queued such a `scroll` (one pixel up
  and back) as the follower's pane was hidden, with 9981's fix disabled, in
  all three views of this test: 18 of 18 passed in WebKit
  (`--workers=2 --repeat-each=3 --grep "shows the newest message"`, through the
  fixture dev server). The `latest` activation brings the follower to the end
  before `expectStableEnd` samples, so that race does not produce one sample.
- **Still open:** why a follower's frame lands 2 px off the end within
  750 ms of the pane returning. The 2026-11-13 single samples may have been
  the same: under the old order, a first frame off the end ended the loop
  at one sample. Not tried: logging every
  frame's gap and scroll height and Virtuoso's writes around that window,
  with and without the concurrent `react-virtuoso` patch, at the
  repetitions above. A `bun scripts/test-under-contention.ts` run could not
  be used: pinned to one core, the fixture build or page loads did not
  finish within the runner's limits (see 9981's Resolution). A prebuilt
  fixture served outside the contention would make that possible.

Status stays open; nothing in this test or its assertions was changed.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. WebKit passed 12/12 Graph Run returns with three workers on two cores. The prebuilt fixture setup is in [0382](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16).

```bash
PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name wwk --show-output -- taskset -c 10-11 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=3 --retries=0 --repeat-each=6 --output=output/playwright/wwk --reporter=list e2e/InspectorTranscriptHide.spec.ts -g 'Graph Run shows the newest message'
```

Still open. Capture per-frame scroll height, offset and list writes on a nonzero gap. All sampled returns here met the end check.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

**Not run.** The failure is specific to WebKit, which was not installed on the
sweep's host. The same file had a different fault on Chromium, now fixed as
[10747](10747-inspector-wheel-tick-five-second-limit.md): a 5 s limit on one
read. That fault cannot explain a gap of 1 to 2 px here, so this case stays
open.
