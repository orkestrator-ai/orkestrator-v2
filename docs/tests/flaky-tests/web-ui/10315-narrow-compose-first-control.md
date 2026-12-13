# Narrow composer sometimes has no measurable first button

- **ID:** 10315
- **Status:** open
- **Date observed:** 2026-12-13
- **Base:** `161227e2a578dbb900b40ab70fd2f133e394e96f`

`mise run test:logged -- --name browser-scenarios -- mise run test:browser`
scheduled 2,342 cases on four workers. On mobile Chromium,
`e2e/ComposerNarrowTools.spec.ts:10`, “a 480px chat column hides the session tools”,
expected Add attachment and received undefined at line 32. The test checks
visibility and then samples button widths in a separate evaluation. A layout
change between those reads could explain the result. A concurrent focused
run also disturbed other tests' trace output. This assertion failed in the
page itself. No per-test duration was printed.

After rebasing onto `f7bfeb4b4`, the owner alone passed all three widths in
68.4 s including fixture startup. The output directory was separate.

```sh
mise run test:logged -- --name narrow-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --project mobile-chromium --workers=1 --output output/agent-testing/features-narrow-check e2e/ComposerNarrowTools.spec.ts
```
