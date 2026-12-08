# Multi Review flow phase pipeline case fails in the parallel browser suite

- **ID:** 0251
- **Status:** resolved
- **Date observed:** 2026-10-16
- **Test:** `[mobile-chromium] renders every phase as a pipeline without overlapping nodes`
- **Owning file:** `e2e/MultiReviewFlow.spec.ts:45`
- **Original command:** `mise run test:browser` on
  `overnight-opencode-skew-guard-854f012a1bb0` (browser fixture-server ownership
  guard; no Multi Review code changed).
- **Failure:** the case failed; the assertion text was not kept.
- **Suite counts:** 254 passed, 61 skipped and 3 failed across 318 cases
  (2.8 m); the other two failures were case 0173.
- **Isolated owning-file rerun:** `bunx playwright test --config
  e2e/playwright.config.ts e2e/DiffViewerMobile.spec.ts e2e/MultiReviewFlow.spec.ts
  --workers=1` passed (21 passed, 5 skipped). A repeat of the full browser suite
  also passed (257 passed, 61 skipped).
- **Hypothesis:** the case visits each phase in turn, so it runs longer than
  its neighbours and may exceed a deadline under parallel load; not established.
- **Changes:** recorded evidence only; no test, timeout, assertion or skip changed.

## Recurrence during unread-toast fixes (2026-10-16)

- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`.
- **Worker configuration:** nine Playwright workers; the non-iOS suite was also running.
- **Failure:** both mobile and desktop cases exceeded the 30 s test deadline in
  `page.goto`, waiting for `load` on the `cancelled` and `failed` phases,
  respectively. No Multi Review implementation or test changed.
- **Suite counts:** 320 total, 256 passed, 61 skipped, three failed in 2.7 m;
  the third failure was native branch suggestion selection.
- **Isolated owning-file rerun:** `mise run test:logged -- --name
  multi-review-browser-isolated -- bunx playwright test --config
  e2e/playwright.config.ts e2e/MultiReviewFlow.spec.ts` passed in 15.2 s.
- **Hypothesis:** the repeat supports a load-sensitive navigation deadline;
  the root cause remains unconfirmed. Status stays open.

## Triage note (2026-11-15)

Class A candidate. A navigation (`page.goto`/`page.reload`) or step used up Playwright's 30 s test deadline, or an assertion hit the 5 s `expect` default, while the host was loaded. The spec has no fixed sleep or ad-hoc wall-clock check of its own on the failing path. Nothing was changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`timeout` and `expect.timeout`), but every group's component specs share that config, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced, because the browser suite was not run. Stays `open`.

Later the same day `e2e/playwright.config.ts` raised its defaults to `timeout: 120_000` and `expect: { timeout: 30_000 }`, which resolved the same test's recorded deadlines in [0254](0254-multi-review-flow-goto-timeout-under-load.md). This case is not resolved with it: its first observation kept no failure text, so not every recorded failure is shown to be a default deadline. Close it as a duplicate of 0254 if the next failure of this test is a deadline, or record the new text here.

## Resolution (2026-12-08)

- **Root cause:** Playwright's default deadlines on a loaded host, as in
  [0254](0254-multi-review-flow-goto-timeout-under-load.md). The one
  observation whose text was kept (the 2026-10-16 recurrence) is the 30 s
  default test timeout in `page.goto`. The first observation ran the original
  single test, which loaded all twelve phases inside one 30 s budget; its
  failure text was not kept, so that it was the same deadline is inferred
  from the test's shape and this case's own hypothesis, not shown.
- **Fix:** two commits already on `main`. `222599b0c` (#1026, 2026-10-16, the
  change that recorded this case) split the test into one
  `renders the <phase> phase as a pipeline without overlapping nodes` test per
  phase, so each page load has its own budget. `6302f96c6` (#2306, 2026-11-16)
  raised the component browser config's defaults to `timeout: 120_000` and
  `expect: { timeout: 30_000 }`, which resolved 0254.
- **Reproduced:** no — the first failure's text is lost, and the deadline was
  not reproduced against the old config. This is the weaker evidence the
  registry describes: two fixes on the recorded cause, no recurrence recorded
  since 2026-10-16, and the stress run below.
- **Stress:** `mise run test:logged -- --name s0251 -- bun scripts/test-under-contention.ts --core 3 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/MultiReviewFlow.spec.ts -g "phase as a pipeline without overlapping" --repeat-each=4 --retries=0 --workers=2`
  (both projects, every phase) passed (exit 0, 780.4 s; the logged runner
  deleted the passing output, so no per-run count was kept) on Linux.

## Validation evidence (2026-12-08)

The contention run used base `922113751`.

A recurrence that hangs until the new budgets (120 s test, 30 s assertion) is
a real hang, not this deadline: reopen this case and record it.
