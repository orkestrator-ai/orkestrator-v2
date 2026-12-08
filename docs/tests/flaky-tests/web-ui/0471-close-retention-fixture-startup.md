# Close-retention fixture misses its startup control under parallel load

- **ID:** 0471
- **Status:** resolved
- **Date observed:** 2026-10-18
- **Test:** `closing a Grok tab keeps the conversation; resume restores it and the next prompt continues it`
- **Owning file:** `e2e/CloseRetention.spec.ts:264`
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser` (nine workers).
- **Failure:** the desktop case could not find the `New agent tab` button at the five-second `toBeEnabled` deadline while its fixture navigation finished.
- **Suite counts:** 348 passed, 80 skipped, four failed across 432 cases, 329.2 s logged. Other failures matched the Monaco and pane startup cases 0173 and 0351.
- **Owning-file rerun:** `mise run test:logged -- --name browser-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/DiffViewerMobile.spec.ts e2e/PaneBreakpoint.spec.ts e2e/CloseRetention.spec.ts --workers=1` passed the unchanged files sequentially (exit 0, 96.6 s logged).
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.kKsMFU/browser.log.gz` and `output/playwright/test-results/` on the observing host (the rerun may replace the latter).
- **Hypothesis:** fixture and renderer startup exceeded the short default assertion deadline under concurrent worktree/browser load (host load about 47). Unconfirmed; no assertion or timeout changed.

## Inherited-settings validation — 2026-10-22

- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`, nine workers, concurrent non-iOS aggregate validation.
- **Test:** `closing a Grok tab during a turn stops it and keeps the conversation`, `e2e/CloseRetention.spec.ts:358` (desktop Chromium).
- **Failure:** after reload, `New agent tab` temporarily matched two buttons (one disabled), so `toBeEnabled` failed with a strict-mode violation at line 396.
- **Suite counts:** 412 passed, 85 skipped, one failed across 498 cases; 197.8 seconds logged. The public-site phase did not run after this failure.
- **Owning-file rerun:** `mise run test:logged -- --name grok-close-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --workers=1` passed the unchanged owner (exit 0, 59.4 seconds).
- **Evidence:** `orkestrator-test-run.JJG7SR/browser.log.gz` under the host temporary directory, with the original trace under `output/playwright/test-results/` (later runs may replace it).
- Reload/fixture reconciliation under concurrent load is a possible cause; renderer source edits during the initial run may also have contributed. No close-retention implementation, assertion, deadline or skip changed.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the 2026-10-22 observation is a strict-mode violation (two `New agent tab` buttons), not an expired wait.

## Resolution (2026-12-08)

- **Root cause:** the 2026-10-22 state, two `New agent tab` buttons for a
  moment, one disabled, is a second copy of the fixture in the same document.
  `CloseRetentionFixture` (`e2e/fixture/CloseRetentionFixture.tsx`) renders one
  such button, disabled until its page-wide hydration promise settles; the
  page's only `createRoot` is in `e2e/fixture/main.tsx`. A second, still
  disabled button beside the first means that entry ran again in the
  document, which only Vite's dev server does (hot updates re-execute
  modules). That run noted renderer source edits arriving while it ran, and
  outside CI the suite reused a dev server already running for the checkout.
  The 2026-10-18 miss was the then five-second assertion deadline expiring
  while the dev-served page loaded about 1,900 modules on a host at load 47.
- **Fix:** already on main. `ab25de23e` (#2551, 2026-11-23) serves the
  component fixture as a static build made once per run, with
  `reuseExistingServer: false` and a check that the listener is this run's
  preview (`e2e/playwright.config.ts`, `e2e/fixture-server-mode.ts`,
  `e2e/fixture-server-setup.ts`). A build has no HMR client, so the entry
  runs once per document and cannot mount a second fixture; the page also
  loads a few hundred chunks instead of ~1,900 modules. The startup-deadline
  variant is otherwise covered only by `6302f96c6` (30 s assertion watchdog,
  120 s test budget), which is a raised budget and weaker evidence.
- **Reproduced:** no. Simulated hot updates and real, reverted edits of
  `e2e/fixture/main.tsx` and a fixture module on today's dev server (recorded
  in [0237](0237-terminal-toolbar-reload-duplicate-ready.md#resolution-2026-12-08))
  each gave a fast refresh or a full reload, not a second tree, so the exact
  dev-server trigger was not shown. The resolution rests on the build
  removing module re-execution.
- **Stress:** `mise run test:logged -- --name flaky-0471-3600-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0471-3600 e2e/CloseRetention.spec.ts`
  passed (exit 0, 193.2 s, 40 cases). Then
  `mise run test:logged -- --name flaky-0471-3600-contention -- bun scripts/test-under-contention.ts --core 10 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0471-3600-contention e2e/CloseRetention.spec.ts --grep "closing a (Grok|Pi) tab" --repeat-each=3`
  passed (exit 0, 284.3 s, 24 cases: both Grok close cases, the Grok approval
  case and the Pi case, three times per project, with the fixture host and its
  bridges pinned to one core beside three busy-loop burners).

The Pi composer miss in the same file stays open as
[3600](3600-close-retention-pi-composer-missing-under-load.md).
