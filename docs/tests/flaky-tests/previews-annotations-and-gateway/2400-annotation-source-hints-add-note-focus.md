# Annotation source-hints capture loses Add note focus

- **ID:** 2400
- **Status:** open
- **Date observed:** 2026-11-01
- **Test:** `development source hints survive native spool and renderer capability gating into verified stored evidence`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts:1587`
- **Original command:** `ORKESTRATOR_AGENT_TEST_PROFILE=agent-session-import-review-fixes ORKESTRATOR_AGENT_TEST_RUN_ID=session-import-review-fixes mise run test:logged -- --name electron-preview-session-import -- mise run test:agent:electron`, one worker on macOS, branch based on `15f22fc6d`.
- **Failure:** `expect(locator).toBeFocused()` on `getByRole('button', { name: 'Add note', exact: true })` received inactive after 5 seconds. The owning file and its legacy-preview flow were unchanged by the session-import fixes.
- **Suite counts:** 52 total, 40 passed, 2 failed, 2 skipped, 8 did not run; 377.5 seconds. All 21 service-preview tests passed.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_PROFILE=agent-session-import-review-fixes ORKESTRATOR_AGENT_TEST_RUN_ID=session-import-review-isolated-annotations mise run test:logged -- --name annotation-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts` passed the complete unchanged owner: 14 passed, 1 skipped, 78.1 seconds, one worker.
- **Evidence:** full-suite compressed log `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.4ofvtx/electron-preview-session-import.log.gz`; isolated results under `output/agent-testing/session-import-review-isolated-annotations/electron/`.
- **Hypothesis:** native focus changed during the full Electron run. The isolated pass establishes intermittent behavior, but does not establish who moved focus. No assertion, timeout or skip was changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: focus loss on an added note in the full Electron suite. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

Addendum (2026-11-15): the Electron config's new `expect: { timeout: 30_000 }` lengthens this `toBeFocused` wait, but the recorded symptom is focus having moved elsewhere (a wrong state, not a late signal), so the case stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in 11 commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom. #2559 fixed which window the focus diagnostics read on Linux; this case was on macOS and is a wrong-focus state, not a diagnostic.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the element that held focus at the failure (the spec's focus diagnostics now name the host window), to show what took it from `Add note`.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. This check passed once in the headless Electron run (20 passed, 3 skipped, 5 did not run, 0940 failed later). `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=preview-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts service-preview-seeded-electron.spec.ts --workers=1` No focus transfer away from Add note. Need active element and host window at the point focus is lost on macOS.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Passed in two whole runs of the owner on Linux. Focus was lost on macOS, where
another app can take it. Needs a Mac.
