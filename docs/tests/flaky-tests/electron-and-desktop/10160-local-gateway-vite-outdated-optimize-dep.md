# Local gateway renderer misses its profile title after Vite rejects optimized dependencies

- **ID:** 10160
- **Status:** open
- **Date observed:** 2026-12-08
- **Branch base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Test:** `a local window on the gateway transport shows terminal output and recovers`
- **File:** `e2e/agent-testing/local-gateway-transport-electron.spec.ts:996`
- **Original command:** `mise run test:logged -- --name address-agent-electron -- mise run test:agent:electron`, one Playwright worker. The suite reported 73 passed, 4 failed, 11 skipped and 8 did not run in 742.1 seconds.
- **Failure:** The renderer kept the static title `Orkestrator AI` for the 60-second startup deadline. Its diagnostics recorded HTTP 504 `Outdated Optimize Dep` on renderer resource loads before the title assertion.
- **Owning file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=startup-review-2002-gateway-owner mise run test:logged -- --name address-gateway-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/local-gateway-transport-electron.spec.ts`, one worker, passed all three tests in 121.2 seconds.
- **Evidence:** `output/agent-testing/electron-smoke/electron/results.json` and its renderer diagnostics, and `output/agent-testing/startup-review-2002-gateway-owner/electron/results.json`.

The failed responses establish that the renderer could not load the optimized
modules. Which Vite operation invalidated the files is unverified. Other
startup-title failures are tracked in [0470](0470-electron-launch-title-timeout-under-load.md).
