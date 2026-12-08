# Mobile question shortcut sometimes leaves the next answer unfocused

- **ID:** 10131
- **Status:** open
- **Test:** `question shortcut keeps focus through advancement and ignores IME confirmation`
- **File:** `e2e/QuestionSubmitShortcut.spec.ts:84`

## Observation (2026-12-08)

- **Base:** `f30dc91aec28a37ed305bb731a47c15e61a152df`
- **Reviewed commit:** `4c497c03b90b804cb98bce5dc806187f9a48ad8e`
- **Command:** `mise run test:logged -- --name browser -- mise run test:browser`
- **Configuration:** mobile Chromium, 8 suite workers. The browser run reported
  2067 passed, 166 skipped, 2 failed and 1 flaky.
- **Failure:** after Meta+Enter advanced the question, the next response textbox
  existed but was inactive for the 30-second focus assertion (33.2 seconds for the attempt). The test passed
  on the runner's retry. The desktop case passed on its first attempt.
- **Isolated rerun:** `mise run test:logged -- --name address-question-shortcut -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/QuestionSubmitShortcut.spec.ts --project=mobile-chromium --workers=1`
  exited 0. The cause of the intermittent focus loss is undetermined.
