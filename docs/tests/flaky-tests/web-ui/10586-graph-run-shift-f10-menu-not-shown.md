# Graph Run: Shift+F10 shows no node menu

- **ID:** 10586
- **Status:** resolved
- **Date observed:** 2026-12-24
- **Base:** `ab6d099b4a171b68457b919dfcaca932f41e8690`.
- **Observed head:** `environment-commit-lag-caa83d140c40-r1` at `60cc7d999`.
  The branch does not touch the graph run view or its test.
- **File:** `e2e/GraphRunFlow.spec.ts`
- **Test:** `Graph Run follows a newer snapshot while collapsed and restores keyboard actions`
  (`desktop-chromium`)
- **Failure:** line 116, after `selected.press("Shift+F10")`:
  `getByRole('menuitem', { name: 'Restart from here' })` was not found within
  30 s. The two dispatched `keydown` events just before it, Shift+F10 and
  ContextMenu, had each opened the menu.
- **Original command:** `mise run test:browser` in a review preparation on macOS.
- **Suite counts:** 2,507 passed, 194 skipped, 2 flaky, 1 failed (13.3 min).
- **Isolated rerun:** Playwright's own retry passed. The owning file then passed
  with
  `mise run test:logged -- --name graph-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/GraphRunFlow.spec.ts e2e/PaneBreakpoint.spec.ts --workers=2 --retries=0`
  (22.2 s for both files).

## Hypothesis

None established. Unlike the dispatched events, a real Shift+F10 can also
make the browser raise its own `contextmenu` event, and it needs the tab to hold
focus after the previous menu closed.

**Next evidence:** a failing trace that shows which element had focus at the
press, and whether the menu opened and closed again or never opened.

## Resolution (2026-12-30)

- **Root cause:** two faults. In the test, the step never had focus before its
  menu opened, so the closing menu gave focus back to the `Graph` toggle. Radix
  does that in a zero-delay timer, which on a busy host landed between Playwright
  focusing the step and pressing the key. In the product, a step only got a
  tooltip wrapper once it had an error, so the update that failed or restarted a
  step replaced its button and dropped the focus. Shift+F10 then did nothing.
- **Fix:** `FlowGraph.tsx` always wraps the step, so an update keeps the same
  button. The test focuses the step first and checks that each closed menu gives
  the focus back to it. A new browser test and a new unit test
  (`GraphRunTab.test.tsx`) fail a focused step and open its menu.
- **Reproduced:** yes — holding the page's zero-delay timers failed the unchanged
  test 4 of 4 times; the fixed test passed 10 of 10 under the same hold. The new
  browser test failed 2 of 2 on the old `FlowGraph.tsx`.
- **Stress:** `e2e/GraphRunFlow.spec.ts` with `--repeat-each` passed 50 of 50 in
  Chromium and 50 of 50 in WebKit. `bunx playwright test --config
  e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts
  e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts
  e2e/GraphRunFlow.spec.ts --workers=14 --repeat-each=10 --retries=0` against a
  prebuilt fixture, both Chromium projects, load average 78 to 137 on 16 cores:
  860 passed, 20 existing skips, none failed.
