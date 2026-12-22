# Design canvas keyboard journey loses focus after a frame's resize handle

- **ID:** 10478
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `keyboard-only journey keeps focus through acknowledgement, panels, culling and errors`
  (desktop-chromium)
- **File:** `e2e/DesignCanvasAccessibility.spec.ts:364`
- **Base:** `370b5d043f5c9b586692dc56a3d9385c5670a0b1`; observed at `3e2d0d7d8`,
  which changes no design canvas code or test.
- **Original command:** review preparation's `mise run test:browser` on a Linux
  arm64 worker, with one retry per test.
- **Failure:** at the journey's end, `expectFocusNeverLost` (line 260) found
  `["lost after button[Resize frame Homepage]"]` instead of `[]`, after 1.6 min.
  Suite: 2,284 passed, 1 flaky (this case), 8 failed, 179 skipped.
- **Reruns:** the runner's retry passed (1.2 min), as did the mobile project in
  the same run. The complete owning file then passed alone for desktop:
  `bunx playwright test --config e2e/playwright.config.ts
  e2e/DesignCanvasAccessibility.spec.ts --project=desktop-chromium --retries=0`.
- **Hypothesis:** none established. The watcher records a loss once focus has
  been on `<body>` for two animation frames and 100 ms, so either a loaded host
  stretched a brief handover past that, or the focused resize handle was removed
  and focus never came back. The second would affect users: the loss was not
  located in the journey, so check that first. Not reproduced; no assertion,
  timeout or skip changed.
