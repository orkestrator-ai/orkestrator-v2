# Auto-pipeline long description: the last line is not in the viewport after scrolling it into view

- **ID:** 10270
- **Status:** open
- **Date observed:** 2026-12-12
- **Branch base:** `ba5c2c8e3` (branch `20261212-013955-fb7f76b14144`, network-bytes batches 7 and 8; its only renderer change is in `apps/web/src/lib/native/node-transport.ts`, which this fixture page does not reach)
- **Test:** `the description fills the page and is never cut off` (desktop-chromium)
- **File:** `e2e/AutoPipeline.spec.ts:96`
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser` (component suite, 5 workers, 2,310 tests: 2,141 passed, 1 failed, 168 skipped, 18.7 min), on beelink (Linux 7.1.8) in the task's private loopback network namespace.

## Symptom

```
Error: expect(locator).toBeInViewport() failed
Locator:  getByRole('button', { name: /^Description, rendered/ }).getByText('The last line of the description.')
Expected: in viewport
Received: viewport ratio 0
Timeout:  30000ms
  62 × locator resolved to <p>The last line of the description.</p>
```

The failure is at line 122, straight after
`scrollIntoViewIfNeeded()` on the same locator. The measurements before it
(the pane taller than its region, content no taller than the pane) had
passed, so the long description had rendered.

## Rerun

`mise exec -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/AutoPipeline.spec.ts`
through `test:logged`, the same morning: passed (24.5 s).

## Hypothesis

None with evidence. `scrollIntoViewIfNeeded` returns once it has scrolled;
if the page's layout grows again afterwards (a late-loading part of the
draft), the line can leave the viewport, and `toBeInViewport` does not
scroll again while it retries. That would need a trace from a failing run to
confirm.
