# Touch compose input geometry spec: coarse-pointer media query false under load (`e2e/GlobalStyles.spec.ts`)

- **ID:** 0206
- **Status:** open
- **Date observed:** 2026-10-13
- **Test:** `[mobile-chromium] › e2e/GlobalStyles.spec.ts:90 › touch compose
  input geometry › uses a real 16px font and preserves the twelve-line scroll
  threshold`.
- **Failure:** the page reported it was not a touch device:
  `matchMedia("(hover: none) and (pointer: coarse)")` returned `false` on the
  `/styles` page, so the touch-only geometry under test was never applied.
- **Original command:** `mise run test:browser` while validating the agent
  SDK upgrade branch (`update-sdks-binaries-bcd11c2c1347-r1`): 162 passed,
  57 skipped, one failed. Five other agent sessions were running typechecks,
  bridge suites and builds in the same worktree on the same host.
- **Isolated rerun:** the spec rerun alone passed (1 passed, 2.2 s).
- **Evidence:**
  `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.8o5vxx/browser.log.gz`.
- **Hypothesis:** the mobile-chromium device emulation (touch, coarse pointer)
  had not taken effect for the page when the spec evaluated the media query
  under heavy host load. The branch changes chat tool and sub-agent cards
  only; it touches neither the styles page, the compose input nor this spec.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the recorded failure is a wrong value (`matchMedia("(hover: none) and (pointer: coarse)")` returned `false`), not an expired wait.

## Investigation (2026-12-08)

Checked on base `922113751`. The only commit that changed the owning spec
since the last note, `ab25de23e` (static fixture build), does not touch this
case or the device emulation. The `mobile-chromium` project still emulates a
phone with `hasTouch: true` alone (`e2e/playwright.config.ts`); the
`(hover: none) and (pointer: coarse)` result comes from Chromium's touch
emulation, which Playwright applies when it creates the page, not from product
code. Nothing in the app or the `/styles` fixture can make that query false.

- `mise run test:logged -- --name flaky-globalstyles -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-9856-0206 e2e/GlobalStyles.spec.ts`
  passed (exit 0, 13.8 s).
- `mise run test:logged -- --name flaky-0206-9856-contention -- bun scripts/test-under-contention.ts --core 9 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0206-9856 e2e/GlobalStyles.spec.ts --repeat-each=10`
  passed (exit 0, 526.5 s, 140 cases; this case ten times on mobile).
- The same query, read after a `page.reload()` at two widths, passed 20 times
  in `e2e/TerminalCornerToolbar.spec.ts` under the same contention (see
  [0237](0237-terminal-toolbar-reload-duplicate-ready.md#resolution-2026-12-08)).

Not reproduced. Stays `open`. Needed: a recurrence with its trace, to see
whether the touch emulation was missing for the whole page (a browser-side
emulation race on page creation) or the page was replaced, before deciding
between a harness fix (for example waiting for the emulated media state before
the first navigation) and a Chromium report.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Mobile touch geometry passed 4/4.

Still open. Capture the failing context’s touch capability and pointer media state before and after navigation to distinguish missing emulation from a page replacement.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The mobile case passed 16 of 16 under load.

**Still open because** the wrong media-query value was not reproduced. A
recurrence needs the context's touch capability and the pointer media state
before and after the navigation.
