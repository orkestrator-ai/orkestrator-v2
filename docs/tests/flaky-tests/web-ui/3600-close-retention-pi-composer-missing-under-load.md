# Close-retention Pi case never shows its composer under host load

- **ID:** 3600
- **Status:** open
- **Date observed:** 2026-11-03
- **Test:** `closing a Pi tab keeps the conversation; resume restores it and the next prompt continues it` (desktop Chromium)
- **Owning file:** `e2e/CloseRetention.spec.ts:328`
- **Change under test:** to-do 2921 task 3 on branch `close-retention-cases-4142aaf8cd0b-r1`
  (based on `main` at `7b48c23fb`). It changes the Cursor fake engine
  (`bridges/cursor-bridge/src/testing/fake-engine-server.ts`), the
  close-retention host's Cursor vendor view and Cursor-only spec lines; nothing
  on the Pi path.
- **Original command:** `CI=1 ORKESTRATOR_E2E_PORT=1537 mise run test:logged -- --name close-retention-all -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts`
  (Playwright's default workers, both projects).
- **Failure:** `locator.fill: Test timeout of 120000ms exceeded`, waiting for
  `getByRole('textbox', { name: 'Message Pi' })` in the first `completeTurn`
  (spec line 338, `send` at line 189). `openEnvironment` had already returned.
- **Suite counts:** 19 passed, 20 skipped, 1 failed (3.1 min). The mobile run of
  the same case passed.
- **Isolated rerun:** `CI=1 ORKESTRATOR_E2E_PORT=1537 mise run test:logged -- --name close-retention-pi-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --project desktop-chromium --grep "closing a Pi tab keeps" --repeat-each 2`
  passed both repetitions (41.8 s).
- **Host:** Linux host A (x64, 16 cores) with about ten concurrent builds; load
  average 71.6 (1 min) just after the failing run.
- **Evidence:** `/tmp/orkestrator-test-run.s4tlvf/close-retention-all.log.gz` on
  the observing host. The isolated rerun replaced the failing case's
  `error-context.md`, so the page snapshot at the failure was not kept.
- **Hypothesis:** the Pi tab's composer depends on the Pi bridge answering its
  first snapshot, and under this load the bridge or renderer did not get there
  within the case's budget. Not confirmed; no assertion, timeout or skip
  changed. Compare [0471](0471-close-retention-fixture-startup.md), the Grok
  startup-control miss in the same file.

## Triage note (2026-11-15)

Not changed. The failure is the spec's own 120 s test budget expiring while waiting for the `Message Pi` composer at host load about 72. The wait is already a wait for the composer itself; whether the composer never mounted or mounted late is not known. Not reproduced or run. Stays `open`.

## Investigation (2026-12-08)

Checked on base `922113751`. The commits that changed the owning spec since
this case was recorded do not touch the Pi path: `6302f96c6` dropped the file's
90 s `test.setTimeout` for the suite's 120 s budget and 30 s assertion
watchdog, `8821695c8` rewrote the Claude close case, and `5e04db61d` changed
`Resume Session` to sentence case. The recorded failure already spent the
whole 120 s budget waiting for the `Message Pi` composer, so neither the
budget change nor the static fixture build (`ab25de23e`) explains it. No fix
for this symptom is on main.

- `mise run test:logged -- --name flaky-0471-3600-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0471-3600 e2e/CloseRetention.spec.ts`
  passed (exit 0, 193.2 s, all 40 cases scheduled across both projects).
- `mise run test:logged -- --name flaky-0471-3600-contention -- bun scripts/test-under-contention.ts --core 10 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0471-3600-contention e2e/CloseRetention.spec.ts --grep "closing a (Grok|Pi) tab" --repeat-each=3`
  passed (exit 0, 284.3 s, 24 cases; this case three times per project with
  the fixture host and its bridges pinned to one core shared with three
  busy-loop burners).

Not reproduced; cause not established. Stays `open`. Needed: a failing run
that keeps the page snapshot and the close-retention host's Pi bridge log, to
tell whether the Pi tab never received its first snapshot (bridge or host
start) or the renderer never mounted the composer after it did.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Desktop Pi close and resume passed 4/4 against the fixture provider.

Still open. A timeout still needs the Pi fixture’s first state response and the matching composer mount time to locate the stalled side.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

A different timeout of the same case was found and fixed. In 80 desktop runs
(six workers on three cores, host load up to 161) 76 passed and four ran out
of the 120 s test budget at the last reload: one Pi, one OpenCode and two
Grok. Their traces show no hang. Every step finished, the longest in 26 s, and
together they took too long: the journey has three page loads and two real
turns.

- **Fix:** this journey has 300 s in total. Each step keeps its own 30 s
  limit, and no assertion changed.
- **Reproduced:** yes — with every browser action delayed by 10 s (`slowMo`),
  the old limit failed 2 of 2 and the new one passed 2 of 2. The complete
  owner passed 20 of 20 afterwards.

**Still open because** the 2026-11-03 failure is another one: it spent its
time waiting for the first `Message Pi` composer. That did not happen in these
80 runs. A recurrence needs the time of the Pi fixture's first state answer
and of the composer's mount.
