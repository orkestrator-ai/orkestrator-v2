# Tool group fold: restored open group's body missing after the second remount

- **ID:** 10150
- **Status:** open
- **Date observed:** 2026-12-08
- **Test:** `short and restored open groups have no mount animation with no-preference motion`
  (`e2e/ToolGroupFold.spec.ts:386` on this sweep's branch, the check after the
  second "Save and remount"). Never seen in the `reduce` variant.
- **Observed during:** the 2026-12-08 web-ui flake sweep (branch
  `flaky-web-ui-9dd57a63722b-r1`, base `922113751`), Linux x86_64 (beelink2,
  shared with other worktrees' suites, load average about 8 to 20), Bun 1.4.4.
  Every run below also had an uncommitted change to
  `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts` from
  the same sweep's work on cases 9981 and 9976 in the working tree.
- **Failure:** `expect(locator).toHaveAttribute(expected) failed` — expected
  `"open"`, `Timeout: 30000ms`, `element(s) not found` while waiting for
  `locator('[data-chat-message-key="live-fold"]').locator('.tool-group-fold-content')`.
  The group's content element did not exist for 30 s after the list was
  remounted from a saved Virtuoso state with the group opened by the reader.
- **Runs:**
  - `mise run test:logged -- --name tgf-full-final -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=5 --output output/playwright/flaky-tgf-final --reporter=list e2e/ToolGroupFold.spec.ts`
    (with the 0793 Virtuoso patch): 1 failed (desktop-chromium, 33.2 s), 204
    passed, 5 skipped.
  - `mise run test:logged -- --name tgf-restored-patched -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=40 --output output/playwright/flaky-tgf-rs1 --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`:
    4 failed (two mobile, two desktop), 156 passed.
  - The same command with the original Virtuoso files temporarily restored
    (`--name tgf-restored-unpatched`, `--output output/playwright/flaky-tgf-rs0`):
    4 failed (all desktop), 156 passed. So the 0793 patch neither causes nor
    cures it.
- **Isolated rerun:** `mise run test:logged -- --name tgf386-alone -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --repeat-each=10 --output output/playwright/flaky-tgf386-alone --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`
  passed (exit 0, 91.4 s; both variants, both projects, ten times each).
- **Review validation observation (2026-12-08, base `922113751`):**
  `mise run test:logged -- --name browser -- mise run test:browser` ran the
  component suite with eight workers. Mobile Chromium hit the same 30 s
  missing-content assertion after remount and passed on retry. The suite
  reported 2,075 passed, 166 skipped, one flaky, and two DataSavingGateway
  failures. The earlier one-worker owning-spec rerun above also passed.
- **Action-feedback review recurrence (2026-12-08, base `a539bacb15`):**
  preparation ran `mise run test:browser`. The Mobile Chromium
  `short and restored open groups have no mount animation with no-preference motion`
  case again timed out after 30 s at `e2e/ToolGroupFold.spec.ts:387` waiting
  for the remounted body. The retry passed. The component run reported
  2,101 passed, 168 skipped and one flaky. The address-findings worker's
  complete mobile owner rerun passed with one worker and no retries:
  `mise run test:logged -- --name address-2006-tool-group-owner -- mise exec -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --project=mobile-chromium --workers=1 --retries=0 --output output/playwright/address-2006-tool-group e2e/ToolGroupFold.spec.ts` (44.9 s).
- **Hypothesis:** not established. The reader's opening is written
  synchronously to the expansion store (`useMessagePartExpansion` in
  `NativeMessage.tool-group.tsx`), so it should survive the remount; the
  missing element instead suggests the restored list did not render the
  `live-fold` row, or rendered it closed. Only the animated variant fails,
  so the saved Virtuoso state being taken while the reader-open animation
  still changes the row's height (`settleFold` collects only the animations
  that exist when it runs) is the first thing to check. Not reproduced with
  one worker.
- **Needed:** a trace of a failing run (the logged runner keeps
  failure artifacts) to see whether the row is absent from the restored range
  or present and closed, then a fix in the fixture's save timing or in
  restoring sizes captured mid-animation.
