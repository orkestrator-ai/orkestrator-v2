# Narrow composer sometimes has no measurable first button

- **ID:** 10315
- **Status:** resolved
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

## Resolution (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.

- **Root cause:** A one-time width scan assumed an earlier visibility check guaranteed measurable controls in a later layout. During a transient hidden row it returned undefined.
- **Fix:** `ComposerNarrowTools.spec.ts` checks the accessible label attribute on the first visible button in the primary row using a live locator. A missing or out-of-order attachment button still fails.
- **Reproduced:** yes — Temporarily hid primary buttons for 300 ms immediately before the order check. Mobile 480 px failed 3/3 before and passed 3/3 after. This reproduces the ordering assumption. The original layout transition was not traced.
- **Stress:** All 18 composer checks passed in the six-worker repeat without injection. Use the prebuilt fixture setup in [0382](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16). The first two commands used the temporary CSS before and after the fix.

```bash
mise run test:logged -- --name wnpre --show-output -- taskset -c 10-11 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=2 --retries=0 --repeat-each=3 --output=output/playwright/wnpre --reporter=list e2e/ComposerNarrowTools.spec.ts --project=mobile-chromium -g '480px'
mise run test:logged -- --name wnpost --show-output -- taskset -c 10-11 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=2 --retries=0 --repeat-each=3 --output=output/playwright/wnpost --reporter=list e2e/ComposerNarrowTools.spec.ts --project=mobile-chromium -g '480px'
mise run test:logged -- --name wfix --show-output -- taskset -c 6-9 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --repeat-each=3 --output=output/playwright/wfix --reporter=list e2e/{TranscriptArrival,NativeTranscriptAnnotations,ComposerNarrowTools,NativeHeldSend}.spec.ts -g 'content updates and another append|in an annotation comment returns|chat column|a held send survives|a held send refused'
```

### Rework verification (2026-12-16)

At `5f3a059d8`, all 18 composer checks passed in the [0382 rework run](0382-component-browser-parallel-load.md#rework-recurrence-2026-12-16)
and again in the separate 60/60 run below. Both used six workers on four
CPUs with no retries, including three mobile 480 px runs each.

```bash
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
mise run test:logged -- --name webui-r2-composer --show-output -- taskset -c 6-9 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --repeat-each=3 --output=output/playwright/webui-r2-composer --reporter=dot e2e/{ComposerNarrowTools,NativeTranscriptAnnotations,NativeHeldSend}.spec.ts
```
