# Reduced-motion NativeChatShell logo spec: Chromium page crash under load (`e2e/GlobalStyles.spec.ts`)

- **ID:** 9856
- **Status:** open
- **Date observed:** 2026-09-26
- **Test:** `[desktop-chromium] › e2e/GlobalStyles.spec.ts:56:1 › connecting
  NativeChatShell logo respects the reduced-motion preference`.
- **Failure:** `page.goto: Page crashed` before any assertion ran.
- **Original command:** `mise run test:logged -- --name browser-components --
  mise run test:browser` while validating the recurring-processes branch
  (`implement-recurring-processes-aaceef7ccc03-r1`): 94 passed, 47 skipped,
  one failed, in 1.6 min. An isolated agent-test profile (Electron, Vite,
  backend and a Docker fixture) and another session's `mise run test` were
  running on the same host.
- **Isolated rerun:** `mise run test:logged -- --name globalstyles -- bunx
  playwright test --config e2e/playwright.config.ts e2e/GlobalStyles.spec.ts`
  passed twice.
- **Evidence:** `/tmp/orkestrator-test-run.c8wHDG/`.
- **Hypothesis:** a renderer crash caused by host memory pressure, not by the
  spec: the page crashed during navigation, and the branch touches neither
  `NativeChatShell`, the global styles nor this spec (it only adds a
  `ReadCoordinatorFixture` route to the component fixture).

## Triage note (2026-11-15)

Not changed. `page.goto: Page crashed` is the browser process dying on a saturated host, not a test deadline; no test-side signal can prevent it. Stays `open` until it recurs on an idle host (then it is a product or browser bug) or is reclassified `environmental` by the owner of the host evidence.

## Investigation (2026-12-08)

Checked on base `922113751`. The one commit that changed the owning spec
since the last note, `ab25de23e` (component fixture served as a static build),
only taught the touch-callout case to read linked stylesheets; it does not
touch this case. It does make every fixture page load a few hundred built
chunks instead of the dev server's ~1,900 modules, which lowers the per-page
renderer cost, but nothing measures whether that removes the crash, so it is
not counted as a fix. No product or spec change was made.

- `mise run test:logged -- --name flaky-globalstyles -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-9856-0206 e2e/GlobalStyles.spec.ts`
  passed (exit 0, 13.8 s, 14 cases across both projects).
- `mise run test:logged -- --name flaky-0206-9856-contention -- bun scripts/test-under-contention.ts --core 9 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0206-9856 e2e/GlobalStyles.spec.ts --repeat-each=10`
  passed (exit 0, 526.5 s, 140 cases, this case ten times on desktop).

CPU starvation does not reproduce `page.goto: Page crashed`; the recorded
condition was host memory pressure, which was not reproduced and has no
recorded measurement. Stays `open`. Needed: a recurrence with the host's
memory state (free memory, the browser's exit reason or the kernel OOM log)
captured, which would either support reclassifying it `environmental` or,
on an idle host, point at a renderer bug.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Desktop logo navigation passed 4/4.

Still open. A browser crash needs renderer exit and host memory evidence. CPU contention alone did not crash the page.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The desktop case passed 30 of 30 with more workers than cores, without a page
crash.

**Still open because** a renderer crash cannot be attributed without the
renderer's exit reason and the host's free memory at that moment, and no
failure has recorded them.
