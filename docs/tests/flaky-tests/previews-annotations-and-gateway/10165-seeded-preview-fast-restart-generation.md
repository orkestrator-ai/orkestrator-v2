# Seeded preview can return the old generation after a fast restart

- **ID:** 10165
- **Status:** open
- **Date observed:** 2026-12-08
- **Branch base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Test:** `6. fast restart refuses the old generation inside the verification window (3230)`
- **File:** `e2e/agent-testing/service-preview-seeded-electron.spec.ts:746`
- **Original command:** `mise run test:logged -- --name address-agent-electron -- mise run test:agent:electron`, one Playwright worker. The suite reported 73 passed, 4 failed, 11 skipped and 8 did not run in 742.1 seconds.
- **Failure:** The restarted server returned a new marker within the verification window, but `endpointGeneration` was still 4 at line 772, where the spec expected it to be greater than 4.
- **Owning file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=startup-review-2002-seeded-owner mise run test:logged -- --name address-seeded-preview-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/service-preview-seeded-electron.spec.ts`, one worker, passed all six tests in 21.4 seconds. Running only the named test had failed earlier because its serial predecessors had yet to open the preview tab.
- **Evidence:** `output/agent-testing/electron-smoke/electron/results.json`, `output/agent-testing/startup-review-2002-electron-focused/electron/results.json` and `output/agent-testing/startup-review-2002-seeded-owner/electron/results.json`.

The restart marker can reach the preview before the fixture samples a new
endpoint generation. The cause of the generation delay remains unverified.
