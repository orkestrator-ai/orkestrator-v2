# Coordinator browser navigation timeouts during merge validation

- **ID:** 7150
- **Status:** open
- **Date observed:** 2026-11-06
- **Files:** `e2e/CoordinatorPaneTree.spec.ts`; `e2e/FloatingNotices.spec.ts`
- **Original command:** `NODE_ENV=development mise run test:logged -- --name merge-browser-targeted -- bunx playwright test --config e2e/playwright.config.ts e2e/FloatingNotices.spec.ts e2e/CoordinatorPaneTree.spec.ts`
- **Workers:** six; the deterministic aggregate and real-backend smoke were also running.
- **Failure:** navigation to the fixture exceeded 30,000 ms; 10 failed, 14 skipped, 12 passed in 121.7 s.
- **Evidence:** `/tmp/orkestrator-test-run.unjRZM/merge-browser-targeted.log.gz`.

Failed pane cases: mobile switcher labels restored panes and keeps hidden composers
mounted; Change agent is visible without hovering the main tab; busy close controls
keep their width and focus; drags a side agent into its own group beside the
coordinator, then back; sortable tab exposes its accessibility attributes and
pointer listener; keyboard focus routes Find and Escape between restored native
composers; drops in the mobile switcher land in the group on screen, not the one
stacked under it.

Failed notice cases: on a phone the notices are pills in the corner; 128px panes
contain long-label pills and their opened cards; hidden mobile coordinator
conversations keep their notices hidden.

The complete unchanged owners passed alone with one worker:

```sh
NODE_ENV=development mise run test:logged -- --name merge-notices-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/FloatingNotices.spec.ts --workers=1
NODE_ENV=development mise run test:logged -- --name merge-pane-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorPaneTree.spec.ts --workers=1
```

Exit 0 in 96.6 s and 97.0 s respectively. Passing logs were deleted; no passing
case counts are inferred. No test, timeout or implementation was changed between
runs. Host contention is a hypothesis; the root cause is unestablished.

## Triage note (2026-11-15)

Class A candidate. A navigation (`page.goto`/`page.reload`) or step used up Playwright's 30 s test deadline, or an assertion hit the 5 s `expect` default, while the host was loaded. The spec has no fixed sleep or ad-hoc wall-clock check of its own on the failing path. Nothing was changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`timeout` and `expect.timeout`), but every group's component specs share that config, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced, because the browser suite was not run. Stays `open`.

## Resolution (2026-11-15)

- **Root cause:** Playwright's default deadlines ran out on a loaded host while the test was waiting on a real signal. Every recorded failure is the 30 s default test timeout (`Test timeout of 30000ms exceeded`, in `page.goto`, `page.reload`, a click or a web-first assertion still in progress) or the 5 s default `expect` budget; none is a value mismatch, crash or lost interaction, and the failing calls pass no smaller timeout of their own. The specs measure no latency, so those defaults were acting as speed checks rather than hang watchdogs.
- **Fix:** the component browser config, `e2e/playwright.config.ts` (`mise run test:browser`), now sets `timeout: 120_000` (was Playwright's 30 s default) and `expect: { timeout: 30_000 }` (was 5 s). Navigations carry no timeout of their own, so they are bounded by the 120 s test timeout. No assertion changed.
- **Reproduced:** no — the recorded failure was not reproduced before the change. The evidence is weaker: a rerun of the component browser specs that had failed in a loaded run, with the new config, gave 112 passed; the one remaining failure there (`ToolGroupFold.spec.ts:127`, [1012](../web-ui/1012-live-tool-fold-threshold-gap.md)) also fails with main's config and is unrelated.
- **Stress:** none beyond that rerun.

A recurrence that hangs until near the new budget (a navigation or assertion timing out at 120 s or 30 s) is a real hang, not this deadline: reopen this case and record it.

## Focus restoration after minimizing a notice (2026-11-18)

On `replace-failure-token-cb2bfc48b3c1-r1` at `5f24ec961`, based on
`259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`, desktop Chromium timed out at
`e2e/FloatingNotices.spec.ts:150` in
`coordinator splits keep notices in their conversation pane`. After clicking
Minimize, the collapsed notice button remained inactive for the 30 s focus
assertion. Playwright passed the case on its retry.

The aggregate was
`ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=8 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 mise run test:logged -- --name browser -- mise run test:browser`.
The component suite reported 1,785 passed, 155 skipped, one failed and
one flaky in 49.0 minutes, with eight workers. The log is
`orkestrator-test-run.P4Cu8y/browser.log.gz` under the host temporary directory.

The same desktop spec passed alone with one worker and zero retries:

```sh
ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name review-browser-floating-notices -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers 1 --retries 0 --project desktop-chromium --output output/address-findings-00002/floating-notices-browser FloatingNotices.spec.ts
```

Exit 0 in 14.9 s. `mise run flaky:recurrence -- 7150 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
confirmed that the base contains the prior timeout fix. Reopened for the focus
failure. The cause is unconfirmed.

## Sweep note (2026-12-08): focus failure not reproduced, still open

On Linux (12 cores) at `922113751`, the desktop case
`coordinator splits keep notices in their conversation pane` passed every run:

- Pinned to one core with three busy-loop burners:
  `mise run test:logged -- --name c7150-contention -- bun scripts/test-under-contention.ts --core 9 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/FloatingNotices.spec.ts --project desktop-chromium -g "coordinator splits keep notices" --repeat-each=8 --retries=0 --workers=1`:
  exit 0 with `--retries=0`, 168.3 s (passing output deleted by the logged runner).
- A temporary copy of the spec (not committed) with Chromium's renderer CPU
  throttled 20 times through CDP (`Emulation.setCPUThrottlingRate`), four
  workers, `--repeat-each=8`, `--retries=0`: exit 0, 202.9 s.
- A temporary probe (not committed) that delayed every script requested
  after navigation by 4 s, to test whether a late lazy chunk (the
  conversation's `LazyAgentNativeTab`) takes focus from the pill: focus stayed
  on the pill after Minimize and through a further 5.5 s hold, in both panes.

Code reading of `apps/web/src/components/ui/floating-notice.tsx` gives one
unconfirmed lead: the pill gets focus only from the effect that runs when
`open` changes, after a Minimize click sets `moveFocus`. If the notice's
placement (`floatingNoticeLayout`, from the anchor's measured width) changed
after that, the remembered choice would no longer apply and the card or a
remounted pill would replace the focused one with nothing moving focus. No
run showed the placement changing in this scene.

Needed to make progress: the failing attempt's trace. The 2026-11-18
observation recorded only the log, not a trace; a recurrence should keep the
failing attempt's `trace.zip` from its output directory, which shows what
held focus at the deadline. The deadline part
of this case stays resolved by the 2026-11-15 config change; the focus failure
keeps the case open.

## Sweep note (2026-12-16) — focus failure still open

Base `fc552f5ce`, macOS arm64, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
All runs used Chromium without retries. The previous navigation fix remains
in place. The outstanding failure is focus after Minimize.

- `NODE_ENV=development ORKESTRATOR_E2E_PORT=26713 mise run test:logged -- --name coord-browser --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bunx playwright test --config e2e/playwright.config.ts --retries=0 e2e/AutoPipeline.spec.ts e2e/FloatingNotices.spec.ts e2e/CoordinatorPaneTree.spec.ts --workers=6 --repeat-each=3` passed 156 with 42 existing viewport skips and zero failures, including 3/3 desktop split-notice checks. The three CPU burners ran unpinned.
- `NODE_ENV=development ORKESTRATOR_E2E_PORT=26713 mise run test:logged -- --name coord-browser --show-output -- bunx playwright test --config e2e/playwright.config.ts --retries=0 e2e/FloatingNotices.spec.ts --project=desktop-chromium -g 'coordinator splits keep notices' --workers=6 --repeat-each=24` passed 24/24.
- A temporary probe delayed `importNativeAgentTab` by 1.2 s. After minimizing the first notice, it waited for both loading indicators to disappear, then checked focus after another 300 ms. `NODE_ENV=development ORKESTRATOR_E2E_PORT=26713 mise run test:logged -- --name coord-browser --show-output -- bunx playwright test --config e2e/playwright.config.ts --retries=0 e2e/FloatingNotices.spec.ts --project=desktop-chromium -g 'coordinator splits keep notices' --workers=2 --repeat-each=4` passed 4/4. Both panes were still loading when minimized. After mounting there were zero textboxes and focus stayed on the button. Removed the probe.

No focus loss in 31 attempts. There is no evidence to justify changing the
focus behavior or assertion. Keep the trace from a failing attempt and
capture focus events and the notice anchor's width around Minimize to
distinguish another control taking focus from the focused pill being replaced.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

“coordinator splits keep notices in their conversation pane”, the case that
reopened this one, passed 4 of 4 with more workers than cores and 16 of 16
with CPU throttling. `CoordinatorPaneTree.spec.ts` passed 22 of 22 in the same
way.

**Still open because** the 2026-11-18 focus failure was not reproduced and has
no proven cause. A recurrence needs a trace that shows which element had focus
after the notice was minimized.
