# Concurrent component runs lost Playwright traces

- **ID:** 10430
- **Status:** environmental
- **Observed:** 2026-12-21 on macOS arm64, base `689ae27c2059fe5664834304fe7c064b526186fb`.
- **Command:** `mise run test:logged -- --name browser --show-output -- mise run test:browser`, three workers. The 30-minute deadline interrupted the run after 1,584 of 2,440 component cases started, with nine failures and three interruptions.
- **Failure:** Three mobile Chromium cases reported `browserContext.close: ENOENT` for trace files under `output/playwright/test-results/.playwright-artifacts-{0,1,2}`. No assertion failure was reported for these cases.

| File | Test |
| --- | --- |
| `e2e/NativeChatShellRefreshShimmer.spec.ts:51` | the refresh highlight moves across the bars unless motion is reduced |
| `e2e/NativeChatShellDockNotice.spec.ts:191` | busy waits before offering a refresh and clears on recovery |
| `e2e/NativeChatShellDockNotice.spec.ts:191` | initial busy waits before offering a refresh and clears on recovery |

A focused Playwright invocation started in the same checkout during these three
cases. It used the same default output directory and failed to start its server
because port 1422 was occupied. The missing files on all three workers at that
point are consistent with Playwright clearing the output directory at startup.
Use a separate `--output` directory and a free `ORKESTRATOR_E2E_PORT` for every
overlapping invocation, including ones that might fail to start a server.

## Isolated reruns

With a free `ORKESTRATOR_E2E_PORT` per run, each complete owner passed on its
own with one worker. No test or timeout changed.

- `mise run test:logged -- --name NativeChatShellRefreshShimmer --show-output -- bunx playwright test --config e2e/playwright.config.ts NativeChatShellRefreshShimmer.spec.ts --workers=1 --output=output/agent-testing/sidebar-bg-d6fafd/NativeChatShellRefreshShimmer` had 9 passes and 1 desktop-only case skipped on mobile in 21.4 s.
- `mise run test:logged -- --name NativeChatShellDockNotice --show-output -- bunx playwright test --config e2e/playwright.config.ts NativeChatShellDockNotice.spec.ts --workers=1 --output=output/agent-testing/sidebar-bg-d6fafd/NativeChatShellDockNotice` had 18 passes in 58.7 s.
