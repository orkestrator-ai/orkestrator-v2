# WebKit reload can outrun the last overview scroll

- **ID:** 10349
- **Status:** resolved
- **Test:** `a reload keeps the pinned step, its Tests tab and the overview scroll position`
- **File:** `e2e/PipelineFlow.spec.ts:1021`

## Observation (2026-12-15)

[Run 49648805023](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/49648805023/job/152915801041), main at `40cc2609c`, WebKit, mobile-chromium layout. One failure and seven passes in 57.4 s. Expected 881, received 1704. The companion `a reload keeps the pinned step and the overview scroll position` in `e2e/GraphRunFlow.spec.ts:101` also restored zero instead of 647 or 122 on other heads.

```sh
ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name overview-scroll-webkit -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts e2e/GraphRunFlow.spec.ts --grep 'overview.*scroll position' --workers=1
```

## Pre-fix observation (2026-12-16)

[Run 49794900628](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/49794900628/job/153411874739) at `ddd2f1592` ran the command above. Both layouts timed out after 30 s at line 1052. Mobile expected 881 and received 1704, desktop expected 96 and received 0. Six passed and two failed in 1.5 min. The base predates fix `fc552f5ce`. The original reproduction base was `7da8e2f13`. On the fixed tree the isolated WebKit rerun passed 4/4.

```sh
PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_PORT=27346 ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name pipeline-isolated --show-output -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts --grep 'a reload keeps' --workers=1 --retries=0 --repeat-each=2 --reporter=line
```

## Resolution (2026-12-16)

- **Root cause:** The DOM already held the requested offset when navigation started. The scroll listener could still have an earlier offset pending, or none at all. Flushing that value on pagehide lost the final movement.
- **Fix:** `fc552f5ce` (squashed from `3f888ab71`) reads the visible scroller synchronously on pagehide before flushing. Hidden and restoring views retain the previous guards. The unit regression omits the final scroll event.
- **Reproduced:** yes — on the original reproduction base the isolated pattern below received 1704 instead of 880 once in eight runs. Six passed and one lost a trace to a concurrent invocation. Separate output directories prevent that unrelated error.
- **Stress:** 8/8 passed on the branch in 20.3 s. The combined WebKit run including Graph Run keyboard actions also passed five repetitions of both layouts without retries.

```sh
PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_PORT=27659 ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name isolated --show-output -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts --workers=1 --retries=0 --project mobile-chromium --grep 'a reload keeps' --repeat-each=8 --output=/tmp/ci-eed2fc50/isolated --reporter=line
```
