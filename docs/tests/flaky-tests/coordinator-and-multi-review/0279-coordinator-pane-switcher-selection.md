# Coordinator mobile switcher selection under parallel browser load

- **ID:** 0279
- **Status:** resolved
- **Date observed:** 2026-10-17
- **File:** `e2e/CoordinatorPaneTree.spec.ts:184`.
- **Test:** `drops in the mobile switcher land in the group on screen, not the one stacked under it` (desktop Chromium).
- **Original command:** `mise run test:logged -- --name login-browser -- mise run test:browser` (nine workers, alongside repository validation).
- **Failure:** after clicking the first split-pane switcher tab, `aria-selected` remained `false` until the five-second assertion deadline.
- **Suite result:** 339 passed, 80 skipped, one failed in 4.5 minutes.
- **Owning-file rerun:** `ORKESTRATOR_E2E_PORT=14827 mise run test:logged -- --name browser-coordinator-owner-clean -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorPaneTree.spec.ts --workers=1 --output=output/playwright/login-coordinator-owner` passed unchanged (six passed, six skipped, exit 0) in 20.4 seconds.
- **Evidence:** `orkestrator-test-run.Q1quX1/login-browser.log.gz` in the host temporary directory. An earlier owning-file attempt overlapped another browser command's default output directory and failed during trace cleanup; the successful rerun used its own output directory.
- **Assessment:** isolated pass establishes intermittence; the cause is unconfirmed. Device-login changes do not edit the coordinator panes. No assertion, timeout or skip was changed.

## Triage note (2026-11-15)

Not established. The failing step clicks the split-pane switcher tab straight after a mouse drop. Whether the drag library still swallows that click (post-drag click suppression) or the 5 s `expect` default simply ran out under load was not determined. The spec changed after the observation (d5294b2029). Nothing was changed: a longer wait would hide a lost click rather than fix it. Not reproduced, because the browser suite was not run. Stays `open`.

## Resolution (2026-12-08)

- **Root cause:** post-drag click suppression, the first of the two
  possibilities the triage note left open. Once a pointer drag activates,
  `@dnd-kit/core` 6.3.1's pointer sensor stops every click's propagation at
  the document and removes that listener 50 ms after the drop
  (`setTimeout(this.documentListeners.removeAll, 50)`). The spec clicked the
  switcher's first tab inside that window, so React never saw the click and
  the tab stayed `aria-selected=false`.
- **Fix:** `3103cbc64` (#1058), merged 2026-10-17 21:05 +0100, about four hours
  after this case was recorded (it arrived on `main` in #1060 at 16:55 the same
  day, from a run that predated the fix). The spec installs Playwright's clock
  and `dragTo` runs it for `DND_KIT_CLICK_SUPPRESSION_MS` after each drop, so
  dnd-kit's cleanup timer fires before the next step. The product keeps
  dnd-kit's stock sensor.
- **Reproduced:** yes, by the fix's author — with the clock paused across the
  drop, the click was swallowed 5 of 5 times without the step and landed 5 of
  5 times with it (commit message of `3103cbc64`). Not repeated here.
- **Stress:** `mise run test:logged -- --name s0279 -- bun scripts/test-under-contention.ts --core 5 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorPaneTree.spec.ts --project desktop-chromium -g "drops in the mobile switcher" --repeat-each=15 --retries=0 --workers=1`
  passed (exit 0 with `--retries=0`, 325.4 s; the logged runner deleted the passing output, so no per-run count was kept) on Linux.

## Validation evidence (2026-12-08)

The contention run used base `922113751`. The triage note’s
`d5294b2029` citation refers to a later, unrelated tab-strip change.
