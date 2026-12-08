# Terminal toolbar reload briefly exposes duplicate readiness outputs

- **ID:** 0237
- **Status:** resolved
- **Date observed:** 2026-10-15
- **Test:** `[mobile-chromium] › e2e/TerminalCornerToolbar.spec.ts:72 › touch
  history is visible and opens on tap at phone and tablet widths`.
- **Failure:** line 79's `terminal-ready` assertion after `page.reload()`
  resolved to two outputs, both `false`, causing a strict-mode violation.
- **Original command:** `mise run test:logged -- --name coordinator-all-browser --
  mise run test:browser`, nine Playwright workers alongside the non-iOS suite.
  Result: 220 passed, 61 skipped, 1 failed in 63.3 seconds.
- **Isolated rerun:** `mise run test:logged -- --name
  coordinator-browser-terminal-rerun -- mise run test:browser --
  e2e/TerminalCornerToolbar.spec.ts` passed in 7.3 seconds. The owning spec,
  terminal implementation, and terminal fixture were unchanged.
- **Full rerun:** `mise run test:logged -- --name coordinator-browser-final --
  mise run test:browser -- --workers=2` passed in 131.5 seconds (221 passed,
  61 skipped).
- **Evidence:** `/tmp/orkestrator-test-run.BfgDqZ/coordinator-all-browser.log.gz`.
- **Hypothesis:** readiness assertion races fixture replacement during a
  viewport change and reload under load. The isolated pass establishes
  intermittency, not the cause. No assertions were loosened or skipped.

## Auto-pipeline address validation — 2026-11-10

Observed on `autopipeline-text-boxes-7182fc46ef5e-r1` at `944b37af1`, based on
`8d0ae2764e0a5875144d15ee0f526608e6c1c1e8`. The reviewed commit `02f72782c` remains in history.

- **Original command:** `ORKESTRATOR_E2E_PORT=15182 ORKESTRATOR_PUBLIC_E2E_PORT=15183 mise run test:logged -- --name browser -- mise run test:browser`.
- **Aggregate result:** incomplete at the 1,800 s runner deadline; 69 named failures,
  last progress 1,194/1,814, with no final pass/skip totals. Public-site tests were not reached.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.pcV7xY/browser.log.gz`.
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=15214 mise run test:logged -- --name address-terminalcornertoolbar-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-terminalcornertoolbar-alone e2e/TerminalCornerToolbar.spec.ts`; exit 0, exit 0, one worker and both viewport projects.
- **Recurrence check:** `mise run flaky:recurrence -- 0237 --base 8d0ae2764e0a5875144d15ee0f526608e6c1c1e8 --registry-ref origin/main` reported `open`.

| Project | Location | Exact test |
| --- | --- | --- |
| mobile-chromium | `e2e/TerminalCornerToolbar.spec.ts:72` | touch history is visible and opens on tap at phone and tablet widths |

The owning spec and its implementation were unchanged. No assertion, deadline,
retry or skip was changed. This establishes intermittency, not its cause.
This observation was a reload timeout, not the duplicate-ready assertion in the original case.
The full run and remaining undetermined failures are recorded in
[9924](../aggregate-validation-runs/9924-auto-pipeline-fix-browser-owners.md).

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the original failure is a strict-mode violation (two `terminal-ready` outputs), not an expired wait.

## Resolution (2026-12-08)

- **Root cause:** two copies of the fixture in one document. The terminal
  fixture (`e2e/fixture/TerminalCornerToolbarFixture.tsx`) renders exactly one
  `terminal-ready` output, and the fixture page's only `createRoot` is the one
  in `e2e/fixture/main.tsx`; two outputs, both `false` straight after a
  reload, mean that entry ran twice in that document and mounted a second,
  not yet ready tree beside the first. Only Vite's dev server can do that: it
  re-executes modules on hot updates, and outside CI the suite reused a
  dev server already running for the checkout, while other sessions edited
  its sources. The same suite's
  [0234](0234-project-navigation-browser-startup.md) run logged repeated
  `createRoot()` calls during HMR with duplicate navigation elements. The
  2026-11-10 recurrence was a reload that missed the then 30 s test budget in
  an aggregate that hit its 1,800 s deadline with 69 failures, a saturated
  host rather than this state.
- **Fix:** already on main in `ab25de23e` (#2551, 2026-11-23). The component
  suite now builds the fixture once per run and serves the build with
  `vite preview` (`e2e/playwright.config.ts`, `fixtureWebServer`;
  `e2e/fixture-server-mode.ts` defaults to `build`), never reusing another
  server (`reuseExistingServer: false`) and checking the listener is this
  run's preview (`e2e/fixture-server-setup.ts`). A build has no HMR client,
  so the entry chunk runs once per document and a second tree cannot appear.
  The reload-timeout variant is covered only by `6302f96c6` (120 s test
  budget, 30 s assertion watchdog) and the lighter built page, which is a
  raised budget and weaker evidence.
- **Reproduced:** no. A dev server with the fixture config, driven by a
  throwaway script outside the tracked tree (`output/playwright/flaky-hmr/`),
  hot-updated `e2e/fixture/main.tsx`, the terminal fixture,
  `TerminalCornerToolbar.tsx` and `lib/utils.ts` through
  `server.reloadModule`, and then really edited and restored the fixture and
  `main.tsx`; each produced a fast refresh or a full page reload, never a
  second tree, so today's Vite does not show the exact trigger. The fix rests
  on the build removing module re-execution altogether.
- **Stress:** `mise run test:logged -- --name flaky-0237-contention -- bun scripts/test-under-contention.ts --core 9 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0237 e2e/TerminalCornerToolbar.spec.ts --repeat-each=10`
  passed (exit 0, 398.8 s, 60 cases scheduled; the mobile touch case ten
  times, 20 reloads, each with a single `terminal-ready`).
