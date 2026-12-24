# Graph Run: Shift+F10 shows no node menu

- **ID:** 10586
- **Status:** open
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
