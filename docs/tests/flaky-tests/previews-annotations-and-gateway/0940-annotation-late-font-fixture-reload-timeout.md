# Annotation late-font case misses its fixture reload deadline under load

- **ID:** 0940
- **Status:** resolved
- **Date observed:** 2026-10-25
- **Test:** `pins and Show on page stay on the target or become explicit offscreen, in a closed modal, and across a late-font shift`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts:1811`
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=svc0042-suite-1 mise run test:logged -- --name ... -- mise run test:agent:electron` on branch `todo-0042-service-preview-rollout-f64ae24ade8a` (based on `00a0cb82e`), macOS 27.0 arm64, Electron 45.0.0, Playwright 1.64.0, one worker, host load 43 to 60.
- **Failure:** `Timeout 20000ms exceeded while waiting on the predicate` in the fixture script reload (`reloadFixtureScript`, whose preview reload resolves only after the load event a late font holds). Full suite: 31 passed, 3 failed (this, 0515 and 0941), 583.5 s.
- **Isolated reruns:** the unchanged owner failed the same test once more (`svc0042-owner-web-annotations-electron`: 8 passed, 1 failed, 4 not run after it, 114.3 s), then passed 13/13 (`svc0042-owner2-web-annotations-electron`, 118.6 s). The second full suite (`svc0042-suite-2`) passed it.
- **Not the branch's switches:** the branch moves three Chromium throttling switches into every Electron spec (`electron-launch-switches.ts`). An A/B of this one test passed 2/2 with and 2/2 without them (`svc0042-ab-switch-*`, `svc0042-ab-noswitch-*`).
- **Evidence:** `output/agent-testing/svc0042-suite-1/`, `svc0042-owner-web-annotations-electron/`, `svc0042-owner2-web-annotations-electron/`.
- **Hypothesis:** the late font and the reload's load event take longer than 20 s on a saturated host. Not established. No assertion, timeout or skip changed.
- **Recurrence (2026-10-28):** `Timeout 20000ms exceeded while waiting on the predicate` again in a full `mise run test:agent:electron` on branch `uniform-app-keyboard-shortcuts-376ba22a2bd4` (based on `6a6009a09`, keyboard shortcut routing), host load averages 11 to 35; the unchanged owner then passed alone (`rerun-web-annotations-electron`, 143.8 s).
- **Recurrence (2026-10-31):** the same `Timeout 20000ms exceeded while waiting on the predicate` in `reloadFixtureScript` (`e2e/agent-testing/web-annotations-electron.spec.ts:437`, test at `:1878`), in a full `mise run test:logged -- --name agent-electron-0880 -- mise run test:agent:electron` on branch `todo-0880-desktop-modal-dialogs-4539ddba3d6a` (based on `931e55417`), with other workers' suites running: 40 passed, 1 failed, 2 skipped, 4 not run. The test alone then passed 1/1, and the complete owner file passed 14/14 twice. That branch changes preview dialogs and `beforeunload`, but no fixture here uses either.


## Recurrence during essential-log fixes (2026-11-04)

- **Commit:** `7a32a2d5851205e641b39f858dc8f31e645a07e7`, branch `event-log-e9e5ce34a69b-r1`, macOS arm64; one Playwright worker.
- **Original command:** `mise run test:logged -- --name essential-electron -- mise run test:agent:electron`.
- **Failure:** `Timeout 20000ms exceeded while waiting on the predicate` at `reloadFixtureScript` (`e2e/agent-testing/web-annotations-electron.spec.ts:446`, called at `:2137`; case begins at `:2044`). Offscreen and modal checks finished before the late-font document reload failed. The full suite reported 46 passed, 3 failed, 3 skipped and 10 not run in 552.0 seconds; the other failures were the legacy preview Back case and workspace-realm startup.
- **Complete unchanged owner rerun:** `mise run test:logged -- --name essential-annotations-isolated -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts` passed with 14 passed and 1 skipped in 122.3 seconds. Neither the test file nor preview/pin implementation was edited by this branch. The full suite remains failed; this isolated pass does not qualify the other scenarios.
- **Evidence:** `output/agent-testing/essential-review-fixes/validation/essential-electron.log.gz`; the isolated Playwright results are `output/agent-testing/essential-review-fixes/validation/annotations-isolated-results.json`.
- **Attribution:** this matches the existing reload-deadline symptom. No cause is established from this recurrence, and no assertion, timeout or skip was changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: a 20 s fixture reload predicate in Electron. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in 11 commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** a failing run that records which part of the 20 s fixture reload predicate was still false (the reload, the late font, or the pin geometry).

## Resolution (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. One Playwright worker, headless Electron, concurrent browser jobs on 12 CPUs.

- **Root cause:** A mainFrame evaluation during navigation can be stranded by document replacement. In the failing trace the first check for the previous document began at 439919 ms and finished at 461520 ms during teardown. That one evaluation consumed the entire 20 s poll. The font and pin assertions had not started.
- **Fix:** Arm a one-shot dom-ready listener before reloading the fixture web contents. Only then evaluate the script and path. This still checks the page before load, while the font is pending.
- **Reproduced:** yes — `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=preview-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts service-preview-seeded-electron.spec.ts --workers=1` failed this check (20 passed, 1 failed, 3 skipped, 5 did not run, `/tmp/orkestrator-test-run.ro5cQh/electron.log.gz`). It passed once in the smaller unchanged run. Starting a reload directly while still polling across navigation failed twice in `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-fixed-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability' --repeat-each=2` (0/2, two dependent checks did not run, `/tmp/orkestrator-test-run.AMPexf/electron.log.gz`). One evaluation again spanned 21922 ms.
- **Stress:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=dom-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay' --repeat-each=2` passed both pin checks and both comparison checks using the same helper. Both shifts and the loading/settled assertions remain in place.
- **Final concurrent run:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-own-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability' --repeat-each=2` passed 4/4 (195.2 s) with separate Vite caches for the two suites, under host load above 30.
