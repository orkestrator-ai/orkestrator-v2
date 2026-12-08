# Detached reader's row across painted frames during streaming

- **ID:** 10128
- **Status:** open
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
