# Project search machine filter focus in mobile Chromium

- **ID:** 10118
- **Status:** resolved
- **Observed:** 2026-12-06 on `efficiency-relay-projections-18942fbe8318-r1`.
- **Base:** `cd59fada5d5767cffcdf237cd9e7b8c9186de74f`.
- **File:** `e2e/ProjectSearchMachines.spec.ts:60`.
- **Test:** `the machine filter narrows the merged list to one machine`.
- **Original command:** `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=8 mise run test:logged -- --name browser -- mise run test:browser`.
- **Failure:** The 8-worker component run scheduled 2,216 tests. Mobile Chromium reported the case after 33.1 s. The filter was open and the `mbp3` menu item was present, but `toBeFocused()` reported it inactive at the 30 s assertion deadline. The runner's first retry passed in 3.9 s.
- **Suite counts:** The component run finished with 2,049 passed, 166 skipped and one flaky case.
- **Isolated rerun:** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-project-search --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/address-findings/project-search e2e/ProjectSearchMachines.spec.ts`. All 22 desktop and mobile cases passed in 35.1 s. The mobile machine-filter test passed in 1.6 s.
- **Evidence:** The original failure context is in `output/playwright/test-results/ProjectSearchMachines-the--e1e67--merged-list-to-one-machine-mobile-chromium/error-context.md` in the observing worktree.

The cause is unconfirmed. The assertion failed after the ArrowDown sequence,
with the expected item present. A recurrence can use the trace to check
which element received each key and whether menu focus moved between keys.

## Recurrence (2026-12-07, action acknowledgement review)

- **Branch and base.** `acknowledge-actions-8cf7b9640468-r1` at base `8c206a56f3e1489958ed343f6a007d7662edd3c0`. The recurrence check against `origin/main` returned `open`.
- **Aggregate command.** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-findings-browser -- mise run test:browser`. The component suite ran with six workers and reported 2,071 passed, 166 skipped, two failed (both Data Saving Gateway), and this one flaky case.
- **Failure.** Mobile Chromium took 32.5 s. After the filter opened and the test pressed ArrowDown, the visible `mbp3` menu item stayed inactive at the 30 s focus assertion. The automatic retry passed in 2.5 s.
- **First isolated run.** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-findings-project-search --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/agent-testing/address-findings-ced82d331/project-search e2e/ProjectSearchMachines.spec.ts`. Twenty cases passed. Both Chromium projects failed the same focus assertion in 31.0 s each.
- **Second isolated run.** The same command with `--output output/agent-testing/address-findings-ced82d331/project-search-second` again passed 20 cases and reproduced the focus assertion failure in both Chromium projects.
- **Evidence.** The observing worktree retains the isolated traces in `output/agent-testing/address-findings-ced82d331/project-search/`. The focus failure also occurred with one worker, so aggregate concurrency alone does not explain it. The project-search spec and filter implementation were outside this branch's diff.

## Resolution (2026-12-08)

- **Root cause:** the test raced Radix's deferred focus move, not a product
  bug. A menu item's ArrowDown handler in `@radix-ui/react-roving-focus`
  (`RovingFocusGroupItem` `onKeyDown`) works out the next item from the
  keydown's own target, then moves focus in `setTimeout(() => focusFirst(...))`.
  The spec's loop pressed ArrowDown, checked `document.activeElement` once and
  pressed again without waiting for that timeout. A second press that arrived
  before the first press's timeout ran started from the same item, so the two
  presses moved focus by only one item. The loop allowed 11 presses for the 8
  moves `mbp3` needs (6 category items, "All machines" and "This machine"
  come first), so four lost presses ended the loop short of `mbp3` with no
  further key sent, and `toBeFocused()` waited the full 30 s. A starved
  renderer runs input and CDP evaluation ahead of timer tasks, which is why
  it showed on a busy host even with one worker. A probe on an idle host
  logged one lost press in an otherwise passing desktop run: keydowns at 969
  and 982 ms both targeted `All`, and focus reached `Projects` only at 984 ms.
  Nothing in the spec, the filter (`ProjectSearchBar.tsx`) or
  `dropdown-menu.tsx` changed after 2026-12-01 in a way that touches this; the
  race predates the first observation.
- **Fix:** `e2e/ProjectSearchMachines.spec.ts` finds `mbp3`'s index among
  the `menuitemradio` items. After each ArrowDown press it asserts that the
  next item is focused before it presses again, then asserts `mbp3` is
  focused as before. No timeout, retry or assertion was loosened. Each step now
  also checks the item that should hold focus.
- **Reproduced:** yes. An isolated owner run on this base,
  `mise run test:logged -- --name ps-owner --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-10118 e2e/ProjectSearchMachines.spec.ts`,
  passed 22 of 22 before the fix. The failure was therefore reproduced by
  injection. A temporary probe spec (since deleted) ran an `addInitScript` that
  made zero-delay `setTimeout` calls wait 60 ms, as on a starved renderer.
  Under that injection, the original loop failed in both projects with the
  recorded symptom: `mbp3` was "inactive" at the 30 s `toBeFocused()`, after
  31.5 s on mobile and 32.0 s on desktop. The fixed loop passed in both
  projects under the same injection (2.3 s and 1.8 s). After the fix, the
  owner command above passed 22 of 22.
- **Stress:** `mise run test:logged -- --name ps-stress --show-output -- bun scripts/test-under-contention.ts --burners 2 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=2 --retries=0 --repeat-each=20 --reporter=line --output output/playwright/flaky-10118-stress e2e/ProjectSearchMachines.spec.ts -g "machine filter narrows"`
  passed 40 of 40 in 14.0 min. Two attempts at a wider run did not
  finish. The default six burners starved the fixture build past the 120 s
  `webServer` wait before any test ran. The whole file at `--repeat-each=10`
  was stopped at the 30-minute background limit and reported no result.
  Other agents' eight-worker Playwright suites were running on the host
  during these runs.
