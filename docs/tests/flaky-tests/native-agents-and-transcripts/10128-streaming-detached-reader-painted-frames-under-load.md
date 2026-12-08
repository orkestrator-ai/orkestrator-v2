# Detached reader's row across painted frames during streaming

- **ID:** 10128
- **Status:** resolved
- **Date observed:** 2026-12-07
- **Test:** `a detached reader's row holds every painted frame while new rows stream`, mobile-chromium only.
- **File:** `e2e/StreamingTranscript.spec.ts:236`.
- **Base commit:** `8c206a56f` (`main`), on the ui-performance 1004 branch.
- **Original command:** `NODE_ENV= mise run test:logged -- --name e2e-focused -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts` with nine specs (`EnvironmentStatusMarker`, `CoordinatorActivity`, `FirstFindLands`, `StaticHtmlTranscript`, `StreamingTranscript`, `TranscriptPaging`, `TranscriptListRenders`, `ProviderFailure`, `CoordinatorPaneTree`).
- **Worker configuration:** the config's default workers, both projects, on a shared host that was running other sessions' work.
- **Failure:** listed among the run's failures; the failure message was not read, because the run's artifact directory was out of bounds for that session.
- **Suite counts:** 177 passed, 32 skipped; the other failures in that run were the `EnvironmentStatusMarker` and `CoordinatorActivity` cases the branch's own change had made stale, fixed in the same change.
- **Owning-file rerun:** `NODE_ENV= mise run test:logged -- --name e2e-streaming -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts` passed (33.0 s).
- **Hypothesis:** timing under load, like the neighbouring StreamingTranscript cases (0207, 0631, 1601); not established. The branch's transcript-find change (matches computed from a deferred query) does not run unless the find bar is open, which this test does not open. No assertion, timeout or skip was changed.

## Resolution (2026-12-08)

- **Root cause:** a product race on a slow renderer. A history jump is a
  bounded navigation that ends at 30 frames or 750 ms, whichever comes first
  (`DEFAULT_OPERATION_BUDGET` in
  `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`).
  Convergence is measured in frames: the jump to row 40 in the long fixture
  converges in 7 or 8. On a starved renderer frames came 150–200 ms apart, so
  the 750 ms deadline ended the jump after 4 or 5 frames, mid-correction, with
  outcome `expired`. The test waits for `converged` or `clamped` before it
  starts its anchor probe, and `lastOutcome` stays `expired`, so the poll can
  never pass. A user on a slow machine gets the same short jump. This is the
  `expired` failure 10027's resolution recorded as not covered.
- **Fix:** `MIN_FRAMES_BEFORE_DEADLINE` (12) in the same file: the `maxMs`
  deadline may end a navigation only after it has had that many frames
  (capped at the budget's `maxFrames`). The 30-frame bound still ends a
  navigation that never settles, and reader input still cancels one at once.
  On a 60 Hz renderer 12 frames take 200 ms, so nothing changes there.
  `docs/architecture/transcript-scroll.md` ("Measured convergence") says so.
  New tests in `transcript-scroll-controller.test.ts`, with frames 190 ms
  apart on a controlled clock: `slow frames do not end a navigation that is
  still converging` (fails without the fix: the jump had already ended after
  4 frames) and `slow frames still end a navigation that never settles once
  it has had its frames` (ends after exactly 12; without the fix after 4).
  The spec, its assertions and its timeouts are unchanged.
- **Reproduced:** yes — temporary copies of `StreamingTranscript.spec.ts` and
  `VirtuosoFollow.spec.ts` with a `beforeEach` that set Chromium's CPU
  throttling to 6x (`Emulation.setCPUThrottlingRate`, removed afterwards),
  run with `--workers=12 --repeat-each=5` on `922113751` at host load 15–34:
  6 of 140 failed, all at the `lastOutcome` poll with `expired` (this test on
  desktop twice, and the reflow test 10027 four times). Diagnostics logged
  from the failing runs showed `operationFrames` 4 or 5. Without throttling,
  the unchanged owners passed 560 of 560 (`--workers=18 --repeat-each=20`,
  load 22–26), so ordinary contention on this host did not reproduce it.
- **Stress:** the same throttled copies with the fix, `--workers=12
  --repeat-each=10`, load 9–39: 280 passed, 0 failed, 0 flaky
  (`mise run test:logged -- --name throttle6-fixed -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts <throttled copies> --workers=12 --repeat-each=10`).
  The unchanged transcript scroll specs (`FirstFindLands`,
  `InspectorTranscriptHide`, `NativeChatShellDockNotice`,
  `NativeFollowStability`, `PullRequestTranscriptPane`,
  `StreamingTranscript`, `ToolGroupFold`, `TranscriptArrival`,
  `TranscriptHold`, `TranscriptPaging`, `TranscriptPromptNavigator`,
  `VirtuosoFollow`) passed with the fix: 207 passed, 5 skipped, 0 failed.
