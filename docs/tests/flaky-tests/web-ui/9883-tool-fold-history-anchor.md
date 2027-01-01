# Tool folding briefly moves a released reader's history anchor

- **ID:** 9883
- **Status:** open
- **Date observed:** 2026-10-23
- **Test:** `folding below a released reader preserves their history position`
- **Owning file:** `e2e/ToolGroupFold.spec.ts:127`
- **Original command:** `ORKESTRATOR_E2E_PORT=15423 mise run test:logged -- --name component-browser -- bunx playwright test --config e2e/playwright.config.ts --workers=2`
- **Failure:** desktop Chromium observed a maximum anchor displacement of 66.75 px; the assertion permits 2 px. The suite ran alongside the non-iOS repository tests.
- **Suite result:** 505 passed, 95 skipped, four failed across 604 cases (443.2 s logged). The other failures were native branch suggestion selection in both viewports and desktop Cursor steering feedback.
- **Complete unchanged owning-file rerun:** `ORKESTRATOR_E2E_PORT=15423 mise run test:logged -- --name tool-fold-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/tool-fold-owner` passed (exit 0, 9.9 s logged).
- **Evidence:** `orkestrator-test-run.qODnC3/component-browser.log.gz` below the host temporary directory; the original failure trace is under `output/playwright/test-results/ToolGroupFold-folding-belo-cffce-rves-their-history-position-desktop-chromium/`.
- **Assessment:** the passing complete owner establishes an intermittent failure. Concurrent renderer or host scheduling is a hypothesis, not a confirmed cause. No folding implementation, assertion, timeout or skip changed.

## Triage 2026-10-25

- **Disposition:** resolved (test rewritten).
- **Evidence:** 553da7f54 (#1212, 2026-10-24) replaced `folding below a released reader preserves their history position` with `a live group growing below a released reader leaves their place where it is`. The new test waits 400 ms after `scrollend`, because the wheel animation "can restart around writes and so end more than once", and measures with a new anchor probe. 393e8f0b3 (#1227) then parametrised it as `a live group growing ${position} a released reader preserves their place with ${reducedMotion} motion` (`ToolGroupFold.spec.ts:153`). No failure of the `below` variant is recorded. The `above` variant's overscan failure is [0793](0793-live-tool-group-overscan.md). Reopen if the `below` variant fails.

## Reopened (2026-12-31): the `below` variant failed

`mise run test:browser` in the Test step of `flaky-app-tests-10c342c8be06-r1` at
`9bd176d81`, merge base `fdc1f5c3e`, on a 16-core x64 Linux machine (load average 40 to
55). `mise run flaky:recurrence -- 9883 --base fdc1f5c3e --registry-ref
origin/main` reported a real recurrence.

- **Failure:** desktop-chromium, `a live group growing below a released reader
  preserves their place with no-preference motion`
  (`e2e/ToolGroupFold.spec.ts:366`), both attempts: the reader's row moved 58 px,
  then 56 px, where 2 px is allowed (line 435). No sample lost the row, and the
  head line and the body folded in step.
- **Suite:** 2,660 passed, 197 skipped, this case failed. The mobile case and
  the `reduce` variant passed in the same run, and the whole file passed in the
  suite's runs at `a93b8bee9` and `01c704c19`.
- **Branch:** it changes no transcript, tool-group or scroll code, nor this spec.
- **Reruns:** the complete owning file has not been rerun alone.
- **Older code:** the run predates #3137 (`107ccdf9e`, merged 2026-12-31), which
  keeps a reader's place for as long as a tool group folds and rewrote how this
  test samples. That change settled
  [10774](10774-fold-above-reader-hold-ends-early.md), where the `above` variant
  moved the reader 69.5 px. The two are related, but nothing shows that it fixes
  the `below` variant. The line numbers above are those of the run; the test now
  starts at line 408 and the 2 px check is at line 487.
- **Still open until** the `below` variant is repeated under load on desktop
  Chromium with #3137.
- **Assessment:** cause unknown. The size is close to the first observation
  (66.75 px) and to the 57 px of
  [1012](1012-live-tool-fold-threshold-gap.md). No assertion, timeout or skip
  changed.
