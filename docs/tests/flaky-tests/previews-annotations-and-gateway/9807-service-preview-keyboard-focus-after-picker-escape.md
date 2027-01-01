# Focus is not back on the picker button right after Escape closes it (`e2e/agent-testing/service-preview-electron.spec.ts`)

- **ID:** 9807
- **Status:** resolved
- **Date observed:** 2026-11-17, while working to-do 8301 (retired); branch
  `fix-electron-specs-40620b5e0572-r1` from `main` at `0265e7882`
- **Test:** `the picker, service dialog, diagnostics and Cmd/Ctrl+L work from the keyboard`
- **File:** `e2e/agent-testing/service-preview-electron.spec.ts:1760`
  (`expect((await focused()).label).toBe("Preview service svc-a")`, read once
  straight after the picker menu closed on Escape)
- **Original command:**
  `ORKESTRATOR_AGENT_TEST_RUN_ID=8301-service-preview-file mise run test:logged -- --name service-preview-file -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts`
- **Worker configuration:** macOS 27.2 arm64, Electron 45.2.3,
  Playwright 1.65.0, one worker, the whole owning file on the Mac's own
  display, shared with the user's other windows. Load average about 6.7.
- **Failure:** `Expected: "Preview service svc-a"`, `Received: null` (the
  focused element had no `aria-label`). The two earlier picker choices in
  the same case had passed. 12 passed, 1 failed (this case), 10 skipped
  because the file runs serially; 56 s.
- **Isolated rerun:** the same whole-file command again
  (`8301-service-preview-file-2`) passed all 23 cases, this one included
  (197 s).
- **Not this case:** [0620](0620-service-preview-keyboard-picker-register-item.md)
  (resolved) is the same test failing in the picker's arrow-key moves; this
  failure is a later step, the focus return after Escape.
- **Hypothesis:** the read races Radix's focus return. The menu closes and
  its content unmounts, and the trigger is refocused in the menu's
  close-auto-focus handling, so `getByRole("menu")` reaching zero does not
  prove focus has moved yet; a single read can see the body or a portal
  element. A window that lost key focus to another application
  ([0271](../electron-and-desktop/0271-electron-native-focus-shared-macos-desktop.md))
  would give the same reading. `focused()` also returns `pageFocused`, which
  would separate the two, but the assertion compares only the label, so the
  run did not record it. Not established; nothing was changed. The next step
  is to reproduce it with the whole `focused()` result in the failure message
  before choosing between polling the label and refocusing the window.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** After the observation the owning spec changed in #2421 (label casing) and #2588 (profile isolation); #2355 recorded this case without changing the picker's focus return. None of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the focused element (tag and role) right after Escape in a failing run, to show whether focus returned late or went elsewhere.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The full service preview owner passed 23/23 on disposable Xvfb (one worker, 781.4 s). `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u DISPLAY -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND -u QT_QPA_PLATFORM PATH="<extracted-Xvfb>/usr/bin:$PATH" ORKESTRATOR_AGENT_TEST_RUN_ID=svc-f848 mise run test:logged -- --name svc --show-output -- xvfb-run -a bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts --workers=1`. The initial setup retained Wayland session settings and Electron could not launch. Clearing them selected the private display. Escape restored the expected label. Need active element, role and focused window at the macOS failure to distinguish delayed return from lost focus.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** a race in the test. Radix returns focus to the menu's button from a
  `setTimeout(0)` after Escape closes the menu. The spec read the focused
  element's label once, before that timer had run.
- **Fix:** `toBeFocused()` on the button replaces the single read. The expected
  element is the same.
- **Reproduced:** yes — holding that timer for 400 ms failed the old read 2 of 2 with
  `null`; the new assertion passed.
- **Stress:** the whole `service-preview-electron.spec.ts` passed 24 of 24 cases in each
  of 2 runs with 0 retries, at a load of about 28.
