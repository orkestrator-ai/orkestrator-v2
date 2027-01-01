# 519 px toolbar test: the minimum window measured a 588 px pane (`service-preview-electron.spec.ts`)

- **ID:** 9812
- **Status:** open
- **Date observed:** 2026-11-16
- **Base:** `a8b89f1541e7abb6af36d45121593ae14640a3ca`.
- **Observed head:** branch `legacy-retirement-8d61cbbc6765-r1` at
  `136ccab06`. The branch changes the service toolbar's contents
  (`ServiceBrowserTab`, `browser-address`), but not the pane being measured:
  that element (`@container/browser absolute inset-0`, the same classes as on
  `main`) is positioned and is an inline-size container, so nothing inside it
  can change its width. The branch does not change the sidebar, its panel
  limits or the window's minimum size.
- **Test:** `at a 519 px pane the address takes its own full-width row in
  service and URL tabs` in `e2e/agent-testing/service-preview-electron.spec.ts`
  (line 1946).
- **Failure:** the setup check `the minimum window already gives a pane wider
  than 519 px`: `shortfall` was -69, so the pane measured 588 px right after
  the window was set to its minimum (800 × 600). This check runs before the
  toolbar is measured, and none of the toolbar assertions ran.

## Observations

- 2026-11-16, `mise run test:agent:electron` on the signed-in user's Hyprland
  display, full suite, one worker: failed as above (67 passed, 1 failed,
  5 skipped, 8 did not run). The same test run alone on that display measured
  exactly 519 px, then timed out in `page.screenshot`.
- 2026-11-16, headless (`ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1`), whole
  owning file: passed once (shortfall 0, 519 px; both tabs' toolbar layout
  correct), then failed once with shortfall -69 (14 passed, 1 failed, 8 did
  not run).
- Seven later headless runs did not reproduce it: four of every test up to and
  including this one, and three of this test alone with the window first
  widened to 1060 px and shrunk to the minimum just before the measurement.
  Each measured an 800 px window, an 800 px viewport, a 280 px sidebar and a
  519 px pane.
- After the change below, three headless runs of the whole owning file
  passed it, each recording an 800 × 600 window (minimum 800 × 600, not
  maximized, zoom 1), an 800 px viewport and panels of 280 and 519 px.
- The test passed in the seven earlier `test:agent:electron` runs on this host
  listed in case [9811](9811-crashed-service-renderer-view-hidden-after-reload.md).

## Hypothesis

Not established. 588 px is 69 px more than the 519 px a stable 800 px window
with its 280 px sidebar and 1 px handle leaves, so either the window was 869
px wide when measured or the sidebar was 211 px; the sidebar's minimum is
280 px. The test read the pane after only waiting for it to be wider than
0 px. Mid-resize layout was tried (widening first, then shrinking) and did not
reproduce it.

## Change made

No assertion, timeout or skip was loosened. The test now waits until the
renderer's viewport equals the window's content width before it measures,
and the setup check's message (and the `toolbar-window-adjust` annotation)
carries the window size, minimum size, content width, maximized state, zoom
factor, viewport width and every panel's width. The next failure will show
which part of the window took the width.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in three commits after the last observation (#2588 profile isolation, #2421 label casing, #2355 two macOS failures that recorded 9807); none of them targets this symptom. The case's own change (wait for the viewport to equal the window, and a detailed setup message) is on `main` at `922113751`; it adds evidence rather than fixing a cause.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** one failure with the new setup message, which names the window, viewport and panel widths.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The full service preview owner passed 23/23 on disposable Xvfb (one worker, 781.4 s). `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u DISPLAY -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND -u QT_QPA_PLATFORM PATH="<extracted-Xvfb>/usr/bin:$PATH" ORKESTRATOR_AGENT_TEST_RUN_ID=svc-f848 mise run test:logged -- --name svc --show-output -- xvfb-run -a bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts --workers=1`. The initial setup retained Wayland session settings and Electron could not launch. Clearing them selected the private display. The 519 px assertion passed. Need window, viewport and side-panel widths during a 588 px miss to distinguish a layout transition from an OS minimum.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Passed in every whole run of the owner today. Not reproduced here, and no cause is established. The setup message added on
2026-11-16 has not been hit yet; it will show which panel was wide.
