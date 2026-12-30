# Mobile title tooltip stays open after Space

- **ID:** 0228
- **Status:** open
- **Date observed:** 2026-10-15
- **Test:** `[mobile-chromium] › e2e/MobileAppShellLayout.spec.ts:12 › long
  mobile titles stay between controls and support touch and keyboard dismissal`.
- **Failure:** at line 93, `getByRole("tooltip")` still matched one element
  after `title.press("Space")`, instead of zero, for the five-second assertion
  timeout.
- **Original command:** `mise run test:logged -- --name component-browser --
  mise run test:browser`, nine Playwright workers, alongside `mise run test`.
  Result: 197 passed, 57 skipped, 10 failed in 74 seconds. Nine other failures
  were trace-file ENOENT errors caused by an overlapping focused Playwright run
  clearing the shared output directory; they are not classified as flakes.
- **Isolated rerun:** `mise run test:logged -- --name mobile-browser-alone --
  bunx playwright test --config e2e/playwright.config.ts
  e2e/MobileAppShellLayout.spec.ts --workers 1` passed in 4.6 seconds (3 passed,
  3 skipped). The owning spec and production mobile layout were unchanged.
- **Full rerun:** `mise run test:logged -- --name component-browser-clean --
  mise run test:browser` passed in 60.8 seconds with no overlapping Playwright
  invocation.
- **Evidence:** `/tmp/orkestrator-test-run.SH0gZ2/component-browser.log.gz`.
- **Hypothesis:** tooltip focus/keyboard state may race under parallel host
  load. The isolated pass establishes intermittency, but does not establish
  the cause. The implementation changes the design-host client and unit-test
  coverage, not the mobile tooltip or its browser fixture.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the tooltip stayed open after `Space` for the whole wait, which points at a lost or mishandled keypress rather than a late signal; cause unclear.

## Investigation (2026-12-08)

Checked on base `922113751`. The commit that changed the owning spec since the
last note, `2478cf993`, fixed a lost-Escape race in the sibling cases (an
Escape sent before the projects drawer took focus); this case already waited
for the drawer's focus before its Escape, and its Space step is unchanged.
Earlier, `496489074` (2026-10-27) changed how a tap on the bubble closes the
tooltip; the keyboard path is untouched. No fix for this symptom is on main.

Code read for the keyboard path (`apps/web/src/components/layout/MobileAppShellLayout.tsx`,
Radix Tooltip 1.4.1 and Presence 1.1.11): Space activates the title on keyup;
the title's `onClick` only prevents Radix's close when the last pointer-down
on the title was touch or pen, and every earlier touch tap on the title ends
in a click that clears that record, so a keyboard activation should reach
Radix's `onClose`. The closed bubble then stays mounted only for its exit
animation. No path that keeps it open was found by reading.

- `mise run test:logged -- --name flaky-0228-contention -- bun scripts/test-under-contention.ts --core 9 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0228 e2e/MobileAppShellLayout.spec.ts --project mobile-chromium --repeat-each=15`
  passed (exit 0, 499.8 s; 90 cases scheduled, this case 15 times).

Not reproduced; cause not established. Stays `open`. Needed: a failing trace,
to tell whether the Space keyup produced no click (the title lost its active
state between keydown and keyup), the bubble reopened after closing, or the
bubble stayed in its exit animation without an `animationend`.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Mobile title dismissal passed 4/4.

Still open. Capture the focused element and Space keydown, keyup and click targets on a miss to distinguish a lost click from a reopened tooltip.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The case passed 20 of 20 under load and 16 of 16 with CPU throttling.

**Still open because** the tooltip that stayed after Space was not reproduced.
A recurrence needs a trace with the focused element and the targets of the key
events.
