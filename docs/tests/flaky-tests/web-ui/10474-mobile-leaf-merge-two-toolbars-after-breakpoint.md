# Mobile leaf merge: two toolbars just after the breakpoint on WebKit

- **ID:** 10474
- **Status:** resolved
- **Date observed:** 2026-12-21
- **Test:** `a leaf merge reports its failure after the window crosses the breakpoint`
- **File:** `e2e/MobileAppShellLayout.spec.ts`
- **Failure:** `[data-mobile-toolbar]` matched two toolbars, a strict mode
  violation, where the test expected one with `data-presentation="grid"`.
- **Original command:** the CI `Mobile shell (webkit)` job, runs 50861656486
  (main, `4c2eda685`) and 50937864852 (`3723e25a6`).

## Resolution (2026-12-22)

- **Root cause:** the desktop layout rightly has two toolbars while a leaf is
  shown. WebKit handles the resize after `setViewportSize` returns, so the
  locator could still match both, and Playwright does not retry a strict mode
  violation. It is a test race; the settled phone layout has one toolbar.
- **Fix:** the test checks for two toolbars on the desktop layout, then waits
  for exactly one after returning to the phone width before it checks the
  presentation and the reported failure.
- **Reproduced:** yes — repeated ten times on both layouts on base
  `2dd4df2d8`, WebKit failed 4 of 20 with CI's error. Chromium passed 20 of 20.
- **Stress:** with the fix, WebKit passed 30 of 30, and 4 of 4 under CPU
  contention. Chromium passed 20 of 20.
