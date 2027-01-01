# Annotation Home preview hidden after reload

- **ID:** 0272
- **Status:** open
- **Date observed:** 2026-10-17
- **Test:** `Home native preview hides beneath board panels and returns without losing its tab`
  in `e2e/agent-testing/web-annotations-electron.spec.ts`.
- **Original command:** `mise run test:logged -- --name agent-electron -- mise run test:agent:electron`.
  Playwright used one worker; the non-iOS repository suite was also active.
- **Failure:** `visiblePreview` remained false after renderer reload and the
  explicit Home selection; the 30-second poll failed (then line 717).
- **Suite counts:** 3 passed, 2 failed, 1 skipped, 9 did not run. The other
  failure was the separately addressed independent-window focus assertion.
- **Isolated rerun:** `mise run test:logged -- --name annotation-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts`.
  All 10 tests passed in 68.3 seconds. The Home test and its assertions were
  unchanged. Repository validation remained active; the other Electron spec
  briefly ran concurrently during this diagnostic rerun.
- **Evidence:** failure log
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.MX48PV/agent-electron.log.gz`;
  rerun counts in `output/agent-testing/electron-smoke/electron/results.json`.
- **Hypothesis:** asynchronous renderer initialization may overwrite the explicit
  Home selection immediately after `waitForApi`; not confirmed. No timeout or
  assertion was relaxed, and no test was skipped.

## Recurrence during preview tunnel close-drain validation (2026-10-17)

- **Original command:** `mise run test:logged -- --name agent-electron -- mise run test:agent:electron`.
  One Playwright worker; the full non-iOS suite was also active, with groups
  waiting for shared host capacity.
- **Failure:** the same Home preview test timed out at the 30-second
  `visiblePreview` poll after renderer reload (line 718), expected `true`,
  received `false`. The run took 105.4 seconds: 4 passed, 1 failed, 1 skipped,
  9 did not run.
- **Isolated rerun:** `mise run test:logged -- --name electron-annotations-isolated -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/web-annotations-electron.spec.ts --workers=1`.
  All 10 unchanged tests passed; the logged command took 66.2 seconds. The
  non-iOS suite remained active.
- **Evidence:** original failure log
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.vrId94/agent-electron.log.gz`;
  isolated counts in `output/agent-testing/electron-smoke/electron/results.json`.
- **Hypothesis:** consistent with the existing renderer-initialization race;
  this run does not establish a cause. No assertion or timeout was changed.

## Root cause and fix (2026-10-18)

- **Recurrence:** in the full Electron suite during the real-Electron service
  preview qualification (load average 34 to 56), and this time **alone** too:
  `bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts`
  failed the Home test at the same line-718 poll (1 failed, 9 did not run, 35.2 s).
- **Cause:** a startup dialog ("Continue Without GitHub CLI", which an
  agent-test profile shows on every start) can reopen after the renderer
  reload, and an open dialog correctly hides native previews.
  `dismissStartupDialogs` closes it through Playwright locator handlers. Those
  run only before a locator action or assertion, never during the
  `app.evaluate` poll, so nothing closed the dialog. The new
  `service-preview-electron.spec.ts` showed the same symptom. An accessibility
  snapshot taken when its poll timed out (a locator call, so the handler ran)
  showed the view visible immediately afterwards.
- **Fix:** each `visiblePreview` read first runs
  `expect(getByRole("dialog")).toHaveCount(0, { timeout: 1_000 })`, which
  gives the handlers a turn. No timeout was loosened and no assertion removed.
  The service-preview spec's visibility helper does the same.
- **Verification:** with the fix, the owning spec passed 10/10 twice alone
  (1.5 and 1.1 min) on the same loaded host, right after the failing alone
  run. The service-preview spec, which hit the symptom before its equivalent
  fix, passed 13 consecutive runs after it.

## Reopened: recurrence in the 4340 Electron rerun on macOS — 2026-11-13

- **Branch and base:** Branch `electron-suite-rerun-4896909ed3cc-r1`, base `17d28238c` (4340 (retired) task 5, which changes no desktop or Electron spec code). `mise run flaky:recurrence -- 0272 --base 17d28238c`: resolved, and the base contains its fix (`2a13546f8b`), so this is a real recurrence and the case is reopened.
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=electron-4340 mise run test:logged -- --name agent-electron -- mise run test:agent:electron` (one Playwright worker, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`), on this Mac (macOS 27.2, Apple silicon) shared with nine other builds; the failure snapshot's CPU meter read 100 %.
- **Failure:** a different step from the 2026-10-18 cause: after selecting the project row and the **Home** tab, `getByRole("textbox", { name: "Browser address" })` was not found within 5 s (`web-annotations-electron.spec.ts:842`), before the reload the earlier fix covers. Test 7.7 s; the file's 18 later serial cases did not run. Suite: 43 passed, 4 failed, 6 skipped, 25 not run (serial cases behind a failure), 25.9 min.
- **Owning-file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=electron-4340-solo-web-annotations-electron mise run test:logged -- --name solo-web-annotations-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts` passed the complete unchanged owner (17 passed, 2 skipped, 115.7 s).
- **Evidence:** `orkestrator-test-run.2kT16D/agent-electron.log.gz` below the host temporary directory; results and traces under `output/agent-testing/electron-4340/electron/`; rerun under `output/agent-testing/electron-4340-solo-web-annotations-electron/electron/`.
- **Hypothesis:** the Home tab's browser surface renders later than 5 s after the click on a saturated host; not established. No assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: a native-view visibility poll in Electron after a renderer reload. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

Addendum (2026-11-15): `e2e/agent-testing/playwright.electron.config.ts` now sets `expect: { timeout: 30_000 }`, which would cover the 2026-11-13 5 s `Browser address` miss, but that recurrence was macOS-only and the earlier failures were a 30 s poll with a confirmed product cause, so the case stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in 11 commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** a whole-file Electron run on macOS that records which dialog or panel holds the native view hidden after the reload, before deciding whether the 30 s assertion budget already covers the 2026-11-13 miss.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. This check passed once in the headless Electron run (20 passed, 3 skipped, 5 did not run, 0940 failed later). `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=preview-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts service-preview-seeded-electron.spec.ts --workers=1` The Browser address appeared and native visibility returned. Need macOS panel and dialog state during the earlier address failure.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Passed in two whole runs of the owner (21 passed, 2 skipped, Xvfb). The remaining
miss was seen only on macOS. Needs a Mac: which dialog or panel hides the native
view after the reload.
