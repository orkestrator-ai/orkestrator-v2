# Auto-pipeline long description: the last line is not in the viewport after scrolling it into view

- **ID:** 10279
- **Status:** resolved
- **Date observed:** 2026-12-12
- **Branch base:** `ba5c2c8e3` (branch `20261212-013955-fb7f76b14144`, network-bytes batches 7 and 8; its only renderer change is in `apps/web/src/lib/native/node-transport.ts`, which this fixture page does not reach)
- **Test:** `the description fills the page and is never cut off` (desktop-chromium)
- **File:** `e2e/AutoPipeline.spec.ts:96`
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser` (component suite, 5 workers, 2,310 tests: 2,141 passed, 1 failed, 168 skipped, 18.7 min), on Linux host A (x64, 16 cores; Linux 7.1.8) in the task's private loopback network namespace.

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

## Recurrence: mobile, under host load (2026-12-14)

On branch `project-sync-integrity-a6059d12e8ee-r1` at `08c182b5f` (merge base
`473c88c49`), `mise run test:logged -- --name browser -- mise run test:browser`
was run with the host's 15-minute load average at about 40. On
mobile-chromium the test failed earlier than in the first observation, at
line 121: `scrollIntoViewIfNeeded` reported "Element is not attached to the
DOM" after repeated "element is not stable" retries. A detached node points
to the rendered description being replaced during the scroll, which fits the
layout-churn hypothesis above. The owner passed in a four-file rerun with two
workers once load had dropped. The full recorded command then passed
(1,164.8 s). `mise run flaky:recurrence -- 10279 --base 473c88c49` reported
the case open.

## Recurrence 2026-12-14 (feature build flow review fixes)

`feature-build-flow-8280dadaafc7-r1` at `bbcd63fd8`, merge base
`5b0c948ee721323ff429aae6f83a975cf8f05e8a`. The branch changes feature
planning, story tickets and `FeaturesView`, not the auto-pipeline draft.
`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=6600000 mise run test:logged -- --name test-browser-2 -- mise run test:browser`
(four workers, no retries): 2,177 passed, 168 skipped, 3 failed in 51.2 min.
Desktop `e2e/AutoPipeline.spec.ts:96` failed with `toBeInViewport` reading
viewport ratio 0, as before. The complete owner, run together with
`e2e/NativeTranscriptAnnotations.spec.ts` with `--workers=1` on both projects,
passed (128.9 s). `mise run flaky:recurrence -- 10279 --base 5b0c948ee --registry-ref origin/main`
reported `open`. No trace was kept, so the late-growth hypothesis above is
still unconfirmed. No assertion, deadline, retry or skip changed.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.

- **Root cause:** The substring locator matched the single paragraph containing all the raw Markdown while the lazy renderer loaded. Scrolling that tall paragraph could succeed before React replaced it. The next lookup then found the actual last paragraph off screen. Replacement during the scroll also explains the detached target.
- **Fix:** In this change, `e2e/AutoPipeline.spec.ts` waits for an exact match on the final paragraph and uses that locator for the scroll and viewport assertion. The fallback cannot satisfy the match.
- **Reproduced:** yes — temporarily delayed the lazy Markdown import in `AutoPipelineDescriptionField` by 900 ms. Delay alone allowed the assertion to finish early (4/4 passed). To force replacement between scroll and assertion, waited for the rendered Context heading immediately after scrolling. With both probes, `NODE_ENV=development ORKESTRATOR_E2E_PORT=26713 mise run test:logged -- --name coord-browser --show-output -- bunx playwright test --config e2e/playwright.config.ts --retries=0 e2e/AutoPipeline.spec.ts -g 'description fills' --workers=2 --repeat-each=2` failed 4/4 before (viewport ratio 0) and passed 4/4 after, two per viewport. Removed both probes.
- **Stress:** `NODE_ENV=development ORKESTRATOR_E2E_PORT=26713 mise run test:logged -- --name coord-browser --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bunx playwright test --config e2e/playwright.config.ts --retries=0 e2e/AutoPipeline.spec.ts e2e/FloatingNotices.spec.ts e2e/CoordinatorPaneTree.spec.ts --workers=6 --repeat-each=3` passed 156, skipped 42 by existing viewport rules, failed 0. The long-description case passed 6/6. Burners ran unpinned on macOS.
