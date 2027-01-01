# Service preview paste target gains a stray character

- **ID:** 2398
- **Status:** open
- **Date observed:** 2026-11-01
- **Test:** `Edit-menu copy and paste reach a service view, and page clipboard
  access stays gated` in `e2e/agent-testing/service-preview-electron.spec.ts`.
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=typed-address mise run test:logged -- --name electron-service-preview -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron`,
  on macOS, one worker, on an uncommitted change from `main` at `066fcb497`. The
  Electron window ran on the developer's own desktop, with the production app
  open.
- **Failure:** `expect(received).toBe(expected)` at line 1510. Expected
  `pasted-into-svc-a`, received `pasted-into-svc-at`, unchanged for the 5-second
  poll. The test took 5.4 s. The serial suite then skipped the remaining 10
  tests: 8 passed, 1 failed, 10 did not run.
- **Rerun:** the same command with run ID `typed-address-2`, immediately after
  and with only formatting changed: the owning file passed 19 of 19, this test
  in 0.7 s. Rerunning the single test alone was not tried, because it depends on
  earlier tests in the serial file.
- **Hypothesis (unproven):** the paste itself arrived intact, and one extra
  character followed it in the focused textarea, which suggests a real key event
  rather than a clipboard problem. The window runs on a shared desktop and can
  take focus, so a keystroke meant for another application could land there.
  Nothing recorded in this run shows where the character came from. The test
  added in the same change types `/app/next` into the address bar two tests
  earlier and ends in the same letter, but it uses Playwright's `fill`, which
  sends no key for that text, and the rerun with that test present passed.
- **How to reproduce:** not reproduced; it has been seen once.

## Triage note (2026-11-15)

Not changed. Recorded failure: a stray character in a pasted value (a real clipboard/focus interaction on a shared desktop), not a budget. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in four commits after the last observation (#2588 profile isolation, #2421 label casing, #2355 two macOS failures that recorded 9807, #2319 legacy retirement); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** a recurrence on a host where the Electron window is not on the user's shared desktop (headless or a disposable display), which would rule a stray real keystroke in or out.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The full service preview owner passed 23/23 on disposable Xvfb (one worker, 781.4 s). `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u DISPLAY -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND -u QT_QPA_PLATFORM PATH="<extracted-Xvfb>/usr/bin:$PATH" ORKESTRATOR_AGENT_TEST_RUN_ID=svc-f848 mise run test:logged -- --name svc --show-output -- xvfb-run -a bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts --workers=1`. The initial setup retained Wayland session settings and Electron could not launch. Clearing them selected the private display. No stray character with isolated clipboard and input. Need a macOS recurrence with the focused element and input event source to distinguish a real keystroke from duplicate paste handling.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not run: seen once, on a Mac whose desktop someone else was using. Stray
keyboard input would explain it but cannot be shown after the fact. Needs a Mac.
