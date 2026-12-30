# Non-sticky transcript anchor spec: history never scrolled away from the bottom under load (`e2e/StreamingTranscript.spec.ts`)

- **ID:** 0207
- **Status:** resolved
- **Date observed:** 2026-10-14
- **Test:** `[desktop-chromium] › e2e/StreamingTranscript.spec.ts:137 ›
  non-sticky history keeps its anchor while new transcript rows stream`.
- **Failure:** `expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(100)`
  at line 144 timed out after 5000 ms: after scrolling to the historic tool row
  and waiting eight frames, the viewport still read as near the bottom, so the
  anchor assertions never started.
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`
  while validating the OpenCode boundary cleanup branch
  (`opencode-bridge-a8c2ab5c85b9-r1`): 186 passed, 57 skipped, one failed. Two
  agent sessions were running full backend, web and root suites in sibling
  worktrees on the same host.
- **Isolated rerun:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/StreamingTranscript.spec.ts --project desktop-chromium` passed three
  times in a row (6 passed, 3.3 s each).
- **Evidence:** `/tmp/orkestrator-test-run.Sd5TLg` (browser log),
  `output/playwright/test-results/StreamingTranscript-non-st-4370f--new-transcript-rows-stream-desktop-chromium/trace.zip`.
- **Hypothesis:** the programmatic scroll to the historic row had not settled
  within the frame budget under heavy host load. The branch removes unreachable
  renderer OpenCode code and moves OpenCode transcript normalization to the
  backend; it does not change the transcript scroller, Virtuoso follow logic or
  this spec's fixture.

## Recurrence — 2026-10-17

- **Commit:** `1456a8787` (Multi Review fullscreen keyboard scope and coverage).
- **Original command:** `mise run test:logged -- --name review-browser-suite -- mise run test:browser`.
- **Worker configuration:** 9 Playwright workers, with repository and isolated-stack suites also running.
- **Failure:** Mobile Chromium timed out after 5000 ms in `releaseStickyScroll`
  (line 46): distance from the bottom remained 1 instead of exceeding 100.
- **Suite counts:** 396 total, 326 passed, 69 skipped, 1 failed (3.1 minutes).
- **Isolated rerun:** `mise run test:logged -- --name review-transcript-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts --project mobile-chromium --workers=1` passed all 6 tests (8.4 seconds including fixture startup).
- **Evidence:** `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.jqrGan/review-browser-suite.log.gz`.
- **Hypothesis:** Same scroll-settlement failure under load; no changes to the
  transcript scroller or its owning spec in this commit. The isolated pass
  establishes intermittence, not a root cause or a fix.


## Recurrence — 2026-10-23

- **Branch:** `animate-tool-calls-9f849713d495-r1`.
- **Original command:** `ORKESTRATOR_E2E_PORT=1457 mise run test:logged -- --name transcript-browser -- bunx playwright test --config e2e/playwright.config.ts StreamingTranscript.spec.ts ToolGroupFold.spec.ts --workers=2`.
- **Worker configuration:** Two Playwright workers, with the repository suite and static checks running on a host shared with other worktrees.
- **Failure:** Desktop Chromium timed out after 5000 ms in `releaseStickyScroll` (line 46); distance from the bottom remained 1 instead of exceeding 100. The history-anchor assertions did not run.
- **Suite counts:** 20 total, 17 passed, 3 failed; the other two failures were in the new folding fixture's scroll setup and were corrected separately.
- **Isolated rerun:** `ORKESTRATOR_E2E_PORT=1458 mise run test:logged -- --name streaming-isolated -- bunx playwright test --config e2e/playwright.config.ts StreamingTranscript.spec.ts --workers=1 --output output/playwright/streaming-results` passed all 14 cases (39.4 seconds including fixture startup).
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.e3CStO/transcript-browser.log.gz`.
- **Observation:** The same existing scroll-release setup failed intermittently; the isolated owning-file pass does not establish a root cause or a fix.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. `releaseStickyScroll` sets `scrollTop` synchronously, yet the polled distance stayed at 1 for the whole 5 s: the follower re-pinned the list, or the scroll was lost. That is wrong state, not a late signal, so the 2026-11-15 `expect: { timeout: 30_000 }` change in `e2e/playwright.config.ts` is not claimed as a fix.

## Sweep note (2026-12-08): not reproduced, stays open

On `922113751` (macOS arm64, 18 cores, host load average 15–44 from other sessions), the unchanged `StreamingTranscript.spec.ts` and `VirtuosoFollow.spec.ts` passed 560 of 560 with `--workers=18 --repeat-each=20` (`mise run test:logged -- --name streaming-stress2 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts --workers=18 --repeat-each=20`), and an earlier `--workers=12 --repeat-each=8` run of `StreamingTranscript.spec.ts` alone also passed. Temporary copies of both specs with Chromium CPU throttling (`Emulation.setCPUThrottlingRate`, removed afterwards) reproduced only the history-jump `expired` failure, fixed under [10128](10128-streaming-detached-reader-painted-frames-under-load.md#resolution-2026-12-08); with that fix they passed 280 of 280 at 6x (`--workers=12 --repeat-each=10`) and 168 of 168 at 12x (`--workers=12 --repeat-each=6`). `releaseStickyScroll` never left the distance at 1, and the post-jump distance poll never failed. Since the last observation the component fixture is served as a static build (`ab25de23e`, #2551, 2026-11-23) and the transcript rows keep their identity across updates (`5124c9a58`, #2654); neither is claimed as a fix. Needed to close: a reproduction on a current base; a recurrence should keep its Playwright trace and the scroller's `orkTranscriptScrollDiagnostics()` at the failing poll.

## Sweep note (2026-12-16)

Base `fc552f5ce`, Linux x86_64, reachability check off. Both viewports passed 5/5. The 600 px release cleared the 100 px threshold and the anchor held through appends.
The unchanged owners ran together under contention with no retries (150 passed, 10 existing skips in 184.8 s).

`mise run test:logged -- --name native-browser -- env ORKESTRATOR_E2E_PORT=18643 bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts e2e/RichTranscriptPerf.spec.ts --workers=8 --repeat-each=5 --retries=0 --reporter=dot`

Still open. The earlier failure did not reproduce. On recurrence retain the trace and `orkTranscriptScrollDiagnostics()` around the failed assertion to distinguish a missing row or scroll event from an incorrect follow decision.

## Resolution (2026-12-30)

- **Root cause:** the test released follow while the list was still measuring its
  rows. The browser's clamp then took the release back, so the distance stayed at
  0. Eight frames of waiting did not prove that measuring was over. Every sighting
  (the last on 2026-10-23) also predates the scroll controller (#1212,
  2026-10-24).
- **Fix:** the test helper waits until the latest row is shown and the list's size
  has not changed for eight consecutive frames, then releases (`tailSettled` in
  `StreamingTranscript.spec.ts`).
- **Reproduced:** yes — releasing in the list's first frames stuck at 0 in 48 of
  80 rounds; with the settled condition 0 of 80.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. CI does not run this spec in WebKit. macOS was not tested.
