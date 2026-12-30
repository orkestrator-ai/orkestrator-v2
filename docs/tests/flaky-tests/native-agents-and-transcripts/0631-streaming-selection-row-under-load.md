# Streaming transcript selection loses row zero before selection setup

- **ID:** 0631
- **Status:** resolved
- **Date observed:** 2026-10-21
- **Test:** `[desktop-chromium] › a selection in the first row survives clipped overscan up to the protection bound`
- **File:** `e2e/StreamingTranscript.spec.ts:195`
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`
- **Worker configuration:** default Playwright configuration, alongside the complete repository suite and isolated browser suite.
- **Failure:** the 30-second test deadline expired waiting for `[data-chat-message-index="0"]` in `row.elementHandle()` at line 208, after the visibility assertion and eight animation frames.
- **Suite counts:** 454 total, 371 passed, 80 skipped, 3 failed (281.7 s). The other failures were the two AgentLaunchDialog native branch-suggestion cases; these also failed their owning-file rerun.
- **Isolated rerun:** `mise run test:logged -- --name streaming-transcript-isolated -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts --workers=1 --output=output/playwright/schedule-wakeup-streaming-repro` passed all 14 cases across both viewport projects (22.0 s).
- **Evidence:** `orkestrator-test-run.kaCCGS/browser.log.gz` under the host temporary directory. An earlier overlapping owning-file rerun encountered Playwright artifact-directory ENOENT errors; it is not the passing isolation evidence.
- **Hypothesis:** the row leaves the virtualized render window between the initial visibility check and handle capture under load. The changed ScheduleWakeup rendering path is absent from this fixture. No assertion, timeout, or skip in this owner changed.

## Remote workspace main merge — 2026-10-21

- **Snapshot:** main `01752fea4` merged into pre-merge HEAD `aade0bcd53dc983ef89e072ace5509effbfee957`, with portal-test and workspace-tree integration fixes.
- **Original command:** `mise run test:logged -- --name merge-browser -- mise run test:browser`, default parallel browser workers alongside repository and isolated-stack browser validation.
- **Failure:** row zero was absent at the five-second visibility deadline on line 206, before selection setup.
- **Suite counts:** 398 passed, 81 skipped, one failed; exit 1 after 222.8 seconds. The public-site stage passed separately with one worker in 17.4 seconds.
- **Owning-file rerun:** `mise run test:logged -- --name merge-streaming-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts --workers=1` passed the complete unchanged owner, exit 0 after 22.1 seconds.
- **Evidence:** `orkestrator-test-run.nS7rpL/merge-browser.log.gz` under the host temporary directory.
- **Assessment:** confirmed intermittent recurrence. Concurrent validation may contribute, but the cause is unproven. No assertion, timeout, retry or skip changed.

## Recurrence — 2026-11-15 (Environment Files review fix)

Desktop `a selection in the first row survives clipped overscan up to the protection bound` (`e2e/StreamingTranscript.spec.ts:196`) failed in `mise run test:logged -- --name browser -- mise run test:browser`: the transcript scroller was not found at line 36 (alongside the 0253 recurrence in the same worker). The complete owner passed alone in the three-owner rerun recorded under 0253. `mise run flaky:recurrence -- 0631 --base f53768371` answered open.

Branch `environment-files-1d94a340e118-r1` at `8dbbf2872`, base `f53768371`, Linux x86_64, Bun 1.4.4. The branch's only `apps/web` change is one Settings help string in `GlobalSettings.sections.tsx`; it changes no component spec and no Playwright config. No assertion, timeout or skip changed.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. In the first observation row 0 had already passed its visibility assertion and then left the DOM before `elementHandle()`, so the 30 s test timeout expired on an unmounted row (wrong state); the hypothesis is a virtualized render-window change. The 2026-11-15 budget change in `e2e/playwright.config.ts` is not claimed as a fix.

## Sweep note (2026-12-08): not reproduced, stays open

On `922113751` (macOS arm64, 18 cores, host load average 15–44 from other sessions), the unchanged `StreamingTranscript.spec.ts` and `VirtuosoFollow.spec.ts` passed 560 of 560 with `--workers=18 --repeat-each=20` (`mise run test:logged -- --name streaming-stress2 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts --workers=18 --repeat-each=20`), and an earlier `--workers=12 --repeat-each=8` run of `StreamingTranscript.spec.ts` alone also passed. Temporary copies of both specs with Chromium CPU throttling (`Emulation.setCPUThrottlingRate`, removed afterwards) reproduced only the history-jump `expired` failure, fixed under [10128](10128-streaming-detached-reader-painted-frames-under-load.md#resolution-2026-12-08); with that fix they passed 280 of 280 at 6x (`--workers=12 --repeat-each=10`) and 168 of 168 at 12x (`--workers=12 --repeat-each=6`). Row 0 never left the DOM before `elementHandle()`, and the scroller was always found. Since the last observation the component fixture is served as a static build (`ab25de23e`, #2551, 2026-11-23) and the transcript rows keep their identity across updates (`5124c9a58`, #2654); neither is claimed as a fix. Needed to close: a reproduction on a current base; a recurrence should keep its Playwright trace and the scroller's `orkTranscriptScrollDiagnostics()` at the failing poll.

## Sweep note (2026-12-16)

Base `fc552f5ce`, Linux x86_64, reachability check off. Both viewports passed 5/5. The scroller mounted and row zero remained available through selection setup.
The unchanged owners ran together under contention with no retries (150 passed, 10 existing skips in 184.8 s).

`mise run test:logged -- --name native-browser -- env ORKESTRATOR_E2E_PORT=18643 bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts e2e/RichTranscriptPerf.spec.ts --workers=8 --repeat-each=5 --retries=0 --reporter=dot`

Still open. The earlier failure did not reproduce. On recurrence retain the trace and `orkTranscriptScrollDiagnostics()` around the failed assertion to distinguish a missing row or scroll event from an incorrect follow decision.

## Resolution (2026-12-30)

- **Root cause:** inferred from the code of October. Only a wheel or a held
  pointer released follow then. When the clamp in 0207 took the test's release
  back, the jump to row 0 did not release it either, and the next growth moved the
  list to its end and unmounted row 0. The 2026-11-15 sighting is a different
  failure: the scroller itself was missing, which is a page load. The fixture has
  been a static build since 2026-11-23.
- **Fix:** #1300 (`29fbf3589`, 2026-10-26) made any plain movement away from the
  end release follow, so the failure can no longer happen this way. The test now
  also waits for a settled list before it releases, as in 0207.
- **Reproduced:** no — row 0 stayed mounted in 160 of 160 rounds on both the old
  and the new build, because #1300 is in both. The cause is therefore inferred,
  not observed.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. CI does not run this spec in WebKit. macOS was not tested.
