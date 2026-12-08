# Project search machine filter focus in mobile Chromium

- **ID:** 10118
- **Status:** open
- **Observed:** 2026-12-06 on `efficiency-relay-projections-18942fbe8318-r1`.
- **Base:** `cd59fada5d5767cffcdf237cd9e7b8c9186de74f`.
- **File:** `e2e/ProjectSearchMachines.spec.ts:60`.
- **Test:** `the machine filter narrows the merged list to one machine`.
- **Original command:** `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=8 mise run test:logged -- --name browser -- mise run test:browser`.
- **Failure:** The 8-worker component run scheduled 2,216 tests. Mobile Chromium reported the case after 33.1 s. The filter was open and the `mbp3` menu item was present, but `toBeFocused()` reported it inactive at the 30 s assertion deadline. The runner's first retry passed in 3.9 s.
- **Suite counts:** The component run finished with 2,049 passed, 166 skipped and one flaky case.
- **Isolated rerun:** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-project-search --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/address-findings/project-search e2e/ProjectSearchMachines.spec.ts`. All 22 desktop and mobile cases passed in 35.1 s. The mobile machine-filter test passed in 1.6 s.
- **Evidence:** The original failure context is in `output/playwright/test-results/ProjectSearchMachines-the--e1e67--merged-list-to-one-machine-mobile-chromium/error-context.md` in the observing worktree.

The cause is unconfirmed. The assertion failed after the ArrowDown sequence,
with the expected item present. A recurrence can use the trace to check
which element received each key and whether menu focus moved between keys.

## Recurrence (2026-12-07, action acknowledgement review)

- **Branch and base.** `acknowledge-actions-8cf7b9640468-r1` at base `8c206a56f3e1489958ed343f6a007d7662edd3c0`. The recurrence check against `origin/main` returned `open`.
- **Aggregate command.** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-findings-browser -- mise run test:browser`. The component suite ran with six workers and reported 2,071 passed, 166 skipped, two failed (both Data Saving Gateway), and this one flaky case.
- **Failure.** Mobile Chromium took 32.5 s. After the filter opened and the test pressed ArrowDown, the visible `mbp3` menu item stayed inactive at the 30 s focus assertion. The automatic retry passed in 2.5 s.
- **First isolated run.** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-findings-project-search --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/agent-testing/address-findings-ced82d331/project-search e2e/ProjectSearchMachines.spec.ts`. Twenty cases passed. Both Chromium projects failed the same focus assertion in 31.0 s each.
- **Second isolated run.** The same command with `--output output/agent-testing/address-findings-ced82d331/project-search-second` again passed 20 cases and reproduced the focus assertion failure in both Chromium projects.
- **Evidence.** The observing worktree retains the isolated traces in `output/agent-testing/address-findings-ced82d331/project-search/`. The focus failure also occurred with one worker, so aggregate concurrency alone does not explain it. The project-search spec and filter implementation were outside this branch's diff.
